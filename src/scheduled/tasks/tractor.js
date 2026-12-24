const { C } = require('../../constants/runtime-constants');
const TractorConstants = require('../../constants/tractor');
const Contracts = require('../../datasources/contracts/contracts');
const SiloEvents = require('../../datasources/events/silo-events');
const FilterLogs = require('../../datasources/events/filter-logs');
const { logIndex } = require('../../datasources/rpc-discrepancies');
const TractorExecutionDto = require('../../repository/dto/tractor/TractorExecutionDto');
const TractorOrderDto = require('../../repository/dto/tractor/TractorOrderDto');
const TractorExecutionAssembler = require('../../repository/postgres/models/assemblers/tractor/tractor-execution-assembler');
const TractorOrderAssembler = require('../../repository/postgres/models/assemblers/tractor/tractor-order-assembler');
const TractorExecutionRepository = require('../../repository/postgres/queries/tractor-execution-repository');
const TractorOrderRepository = require('../../repository/postgres/queries/tractor-order-repository');
const { sequelize } = require('../../repository/postgres/models');
const AppMetaService = require('../../service/meta-service');
const PriceService = require('../../service/price-service');
const SnapshotConvertUpService = require('../../service/tractor/snapshots/snapshot-convert-up-service');
const SnapshotSowService = require('../../service/tractor/snapshots/snapshot-sow-service');
const TractorService = require('../../service/tractor/tractor-service');
const Blueprint = require('../../service/tractor/blueprints/blueprint');
const Concurrent = require('../../utils/async/concurrent');
const AsyncContext = require('../../utils/async/context');
const Discord = require('../../utils/discord');
const EnvUtil = require('../../utils/env');
const Log = require('../../utils/logging');
const TaskRangeUtil = require('../util/task-range');
const IndexingTask = require('./IndexingTask');

// Maximum number of blocks to process in one invocation
const MAX_BLOCKS = 10000;
const MAX_UNKNOWN_ORDER_BACKFILL_ATTEMPTS = 3;
const TRACTOR_ADVISORY_LOCK_KEY = 8453001;

const SNAPSHOT_SERVICES = [SnapshotSowService, SnapshotConvertUpService];

const getOrSet = async (map, key, valueFn) => {
  if (!map.has(key)) {
    map.set(
      key,
      Promise.resolve()
        .then(valueFn)
        .catch((e) => {
          map.delete(key);
          throw e;
        })
    );
  }
  return await map.get(key);
};

class TractorTask extends IndexingTask {
  static _unknownOrderBackfillDone = false;
  static _unknownOrderBackfillAttempts = 0;
  static _pendingBackfillPublishers = new Set();

  static async handleLiveEvent(event) {
    if (['Sunrise', 'PublishRequisition', 'CancelBlueprint', 'Tractor'].includes(event.name)) {
      await this.queueExecution({ blockNumber: event.rawLog.blockNumber });
    }
    // Silo events could trigger a periodicUpdate, ignoring currently
  }

  static async update() {
    const meta = await AppMetaService.getTractorMeta();
    if (!meta.lastUpdate) {
      Log.info(`Skipping task; has not been initialized yet.`);
      return false;
    }

    if (!this._unknownOrderBackfillDone) {
      await this._runStartupUnknownOrderBackfill(meta);
    }

    // Use the same head for the Sunrise lookup and the event scan. Some RPCs reject future blocks.
    let { lastUpdate, updateBlock, isCaughtUp } = await TaskRangeUtil.getUpdateInfo(meta, MAX_BLOCKS, {
      // Orders can be published or cancelled even while the protocol is paused.
      skipPausedRange: false
    });
    const sunrise =
      updateBlock > lastUpdate
        ? await FilterLogs.getBeanstalkEvents(['Sunrise'], { fromBlock: lastUpdate + 1, toBlock: updateBlock })
        : [];
    sunrise.sort((a, b) => a.rawLog.blockNumber - b.rawLog.blockNumber);
    const nextSunriseBlock = sunrise[0]?.rawLog.blockNumber;
    const snapshotPlan = {};
    for (const service of SNAPSHOT_SERVICES) {
      const block = service.nextSnapshotBlock(lastUpdate, nextSunriseBlock);
      (snapshotPlan[block] ??= []).push(service);
      if (block < updateBlock) {
        updateBlock = block;
        isCaughtUp = false;
      }
    }

    if (EnvUtil.getDevTractor().useRecentBlock && EnvUtil.isLocalRpc(C().CHAIN)) {
      const latestBlock = (await C().RPC.getBlock()).number;
      lastUpdate = Math.max(lastUpdate, latestBlock - 50); // Small buffer is preferred to not collide with any actual activity
      updateBlock = latestBlock;
    }

    if (lastUpdate >= updateBlock) {
      Log.info(`Skipping task because there are no newer blocks to index.`);
      if (this._pendingBackfillPublishers.size > 0) {
        await this._refreshPendingBackfillPublishers();
      }
      this._isCaughtUp = isCaughtUp;
      return false;
    }
    Log.info(`Updating tractor for block range [${lastUpdate}, ${updateBlock}]`);

    // Find all PublishRequisition and Tractor events
    const events = await FilterLogs.getBeanstalkEvents(['PublishRequisition', 'CancelBlueprint', 'Tractor'], {
      fromBlock: lastUpdate + 1,
      toBlock: updateBlock
    });

    // Identify accounts that moved silo funds since the last update. This can narrow which accounts need a periodicUpdate.
    const depositEvents = await SiloEvents.getSiloDepositEvents(lastUpdate + 1, updateBlock);
    const siloUpdateAccounts = new Set(depositEvents.map((e) => e.account));
    const includedPendingPublishers = [...this._pendingBackfillPublishers];
    for (const publisher of includedPendingPublishers) {
      siloUpdateAccounts.add(publisher);
    }

    // Event processing can occur in parallel, but ensure all requisitions are created first
    const appliedUpdate = await AsyncContext.sequelizeTransaction(async () => {
      await this._acquireTractorAdvisoryLock();
      const lockedMeta = await AppMetaService.getTractorMeta();
      if (lockedMeta.lastUpdate !== meta.lastUpdate) {
        Log.info(
          `Skipping tractor update for [${lastUpdate}, ${updateBlock}]; meta advanced concurrently to ${lockedMeta.lastUpdate}.`
        );
        return false;
      }
      await this.processEventsConcurrently(events, 'PublishRequisition', async (event) => {
        await this.handlePublishRequsition(event);
        const publisher = event.args?.requisition?.blueprint?.publisher;
        if (publisher) {
          siloUpdateAccounts.add(publisher.toLowerCase());
        }
      });
      await this.processEventsConcurrently(events, 'CancelBlueprint', async (event) => {
        const cancelledOrder = await this.handleCancelBlueprint(event);
        if (cancelledOrder?.publisher) {
          siloUpdateAccounts.add(cancelledOrder.publisher.toLowerCase());
        }
      });
      await this.processEventsConcurrently(events, 'Tractor', this.handleTractor.bind(this));
      for (const event of events) {
        if (event.name === 'Tractor' && event.args?.publisher) {
          siloUpdateAccounts.add(event.args.publisher.toLowerCase());
        }
      }

      // Run periodicUpdate on specialized blueprint modules
      await Promise.all(
        Object.values(TractorConstants.knownBlueprints()).map((b) => {
          // Pass in the method to avoid circular dependency
          return b.periodicUpdate(
            TractorService.getOrders.bind(TractorService),
            TractorService.updateOrders.bind(TractorService),
            updateBlock,
            siloUpdateAccounts,
            this.shouldForceUpdateAll(updateBlock, sunrise[0])
          );
        })
      );

      // Take the snaphshots scheduled for this block
      for (const snapshotService of snapshotPlan[updateBlock] ?? []) {
        await snapshotService.takeSnapshot(updateBlock);
      }

      await AppMetaService.setLastTractorUpdate(updateBlock);
      return true;
    });

    if (!appliedUpdate) {
      return false;
    }

    for (const publisher of includedPendingPublishers) {
      this._pendingBackfillPublishers.delete(publisher);
    }

    this._isCaughtUp = isCaughtUp;
    return events.length + sunrise.length;
  }

  static async handlePublishRequsition(event) {
    const existingOrder =
      event.args?.requisition?.blueprintHash && typeof TractorOrderRepository.findByBlueprintHash === 'function'
        ? await TractorOrderRepository.findByBlueprintHash(event.args.requisition.blueprintHash, { lock: true })
        : null;
    if (existingOrder?.orderType) {
      return;
    }

    const dto = await TractorOrderDto.fromRequisitionEvt(event);
    const [inserted] = await TractorService.updateOrders([dto]);

    // Additional processing if this requisition corresponds to a known blueprint
    for (const blueprintTask of Object.values(TractorConstants.knownBlueprints())) {
      const tipAmount = await blueprintTask.tryAddRequisition(inserted, event.args.requisition.blueprint.data);
      if (tipAmount !== undefined && tipAmount !== null) {
        inserted.orderType = blueprintTask.orderType;
        inserted.beanTip = tipAmount;
        await TractorService.updateOrders([inserted]);
        break;
      }
    }
  }

  static async handleCancelBlueprint(event) {
    return await TractorService.cancelOrder(event.args.blueprintHash);
  }

  static shouldForceUpdateAll(updateBlock, nextSunriseEvent) {
    if (updateBlock !== nextSunriseEvent?.rawLog.blockNumber) {
      return false;
    }

    const season = Number(nextSunriseEvent.args?.season ?? nextSunriseEvent.args?.[0]);
    if (!Number.isFinite(season)) {
      Log.info(`Skipping Tractor forceUpdateAll; Sunrise event did not include a season number.`);
      return false;
    }

    return season % 24 === 0;
  }

  static _tractorEventContracts() {
    const c = C();
    const addresses = [
      c.SOW_V0,
      c.SOW_V0_TRACTOR_HELPERS,
      c.SOW_REFERRAL,
      c.CONVERT_UP_V0,
      c.CONVERT_UP_V0_TRACTOR_HELPERS,
      c.SOW_V1,
      c.SOW_REDEMPTION,
      c.SOW_REFERRAL_V1,
      c.CONVERT_UP_V1,
      c.TRACTOR_HELPERS,
      c.SOW_V2,
      c.SOW_REFERRAL_V2,
      c.SOW_REDEMPTION_V2,
      c.SOW_TIMESTAMP,
      c.SOW_REDEMPTION_TIMESTAMP,
      c.CONVERT_UP_V2,
      c.MOW_PLANT_HARVEST
    ].filter(Boolean);
    return [Contracts.getBeanstalk(), ...addresses.map((addr) => Contracts.get(addr))];
  }

  static async _getTractorTransactionEvents(receipt) {
    return await FilterLogs.getTransactionEvents(this._tractorEventContracts(), receipt);
  }

  static async _mowRewardUsd(innerEvents) {
    const rewards = innerEvents.filter(
      (e) => e.name === 'OperatorReward' && e.rawLog.address.toLowerCase() === C().MOW_PLANT_HARVEST
    );
    return Blueprint.operatorRewardUsd(rewards);
  }

  static async handleTractor(event, context = {}) {
    const [receipt, order, ethPriceUsd] = await Promise.all([
      context.receipt ?? C().RPC.getTransactionReceipt(event.rawLog.transactionHash),
      (async () => {
        await TractorOrderRepository.findByBlueprintHash(event.args.blueprintHash, { lock: true });
        return (await TractorService.getOrders({ blueprintHash: event.args.blueprintHash })).orders[0];
      })(),
      context.ethPriceUsd === undefined
        ? PriceService.getTokenPrice(C().WETH, { blockNumber: event.rawLog.blockNumber })
        : { usdPrice: context.ethPriceUsd }
    ]);
    if (!order) {
      // Tractor event received for unpublished blueprint hash. Skip it
      return;
    }
    // This should be refactored to not use the deprecated method; however in practice it is acceptable currently
    // because though the Convert event signature changed, it was not during the lifetime of any existing Convert blueprint.
    const txnEvents = context.txnEvents ?? (await this._getTractorTransactionEvents(receipt));

    // Find events between TractorExecutionBegan and Tractor event indexes
    const began = txnEvents.find(
      (e) =>
        e.name === 'TractorExecutionBegan' &&
        e.args.blueprintHash === event.args.blueprintHash &&
        Number(e.args.nonce) === Number(event.args.nonce)
    );
    if (!began) {
      throw new Error('Could not find TractorExecutionBegan for this Tractor event');
    }
    // There is ~120k of gas overhead in calling the tractor function.
    // Split this cost among however many Tractor executions are in this transaction.
    const overheadGas = 120000 / txnEvents.filter((e) => e.name === 'Tractor').length;
    const gasUsed = overheadGas + Number(began.args.gasleft - event.args.gasleft);
    const dto = await TractorExecutionDto.fromTractorEvtContext({
      tractorEvent: event,
      receipt,
      gasUsed,
      ethPriceUsd: ethPriceUsd.usdPrice
    });
    const existingExec = await TractorExecutionRepository.findByBlueprintHashAndNonce(
      event.args.blueprintHash,
      Number(event.args.nonce)
    );
    if (existingExec) {
      dto.id = existingExec.id;
      if (existingExec.tipUsd !== undefined && existingExec.tipUsd !== null) {
        dto.tipUsd = existingExec.tipUsd;
      }
    }
    // Mow / Plant / Harvest stays in the generic tables. Its payment depends on the
    // actions actually performed, so read the reward from this execution only.
    if (
      !order.orderType &&
      dto.tipUsd == null &&
      Blueprint.decodeBlueprintData(order.data, 'MOW_PLANT_HARVEST').calldata
    ) {
      const innerEvents = txnEvents.filter(
        (e) => logIndex(e.rawLog) > logIndex(began.rawLog) && logIndex(e.rawLog) < logIndex(event.rawLog)
      );
      dto.tipUsd = (await this._mowRewardUsd(innerEvents)) ?? null;
    }
    const [inserted] = await TractorService.updateExecutions([dto]);

    // Additional processing if this execution corresponds to a known blueprint
    if (order.orderType) {
      const blueprintTask = TractorConstants.knownBlueprints()[order.orderType];
      const alreadyIndexed =
        existingExec &&
        inserted.id !== undefined &&
        (await blueprintTask.getExecutions({ id: inserted.id })).length > 0;
      if (alreadyIndexed) {
        return;
      }
      const innerEvents = txnEvents.filter(
        (e) => logIndex(e.rawLog) > logIndex(began.rawLog) && logIndex(e.rawLog) < logIndex(event.rawLog)
      );
      const tipUsd = await blueprintTask.orderExecuted(order.blueprintData, inserted, innerEvents);
      if (tipUsd !== undefined && tipUsd !== null) {
        inserted.tipUsd = tipUsd;
        await TractorService.updateExecutions([inserted]);
      }
    }
  }

  static async _acquireTractorAdvisoryLock({ tryOnly = false } = {}) {
    const transaction = AsyncContext.getOrUndef('transaction');
    if (!transaction || typeof sequelize.query !== 'function') {
      return true;
    }
    if (tryOnly) {
      const [[row]] = await sequelize.query('SELECT pg_try_advisory_xact_lock(:key) AS locked', {
        replacements: { key: TRACTOR_ADVISORY_LOCK_KEY },
        transaction
      });
      return Boolean(row?.locked);
    }
    await sequelize.query('SELECT pg_advisory_xact_lock(:key)', {
      replacements: { key: TRACTOR_ADVISORY_LOCK_KEY },
      transaction
    });
    return true;
  }

  static _sendBackfillAlert(message) {
    if (typeof Discord.sendWebhookMessage !== 'function') {
      return;
    }
    Promise.resolve()
      .then(() => Discord.sendWebhookMessage(message))
      .catch((webhookErr) => Log.info('Failed to send tractor backfill webhook', webhookErr));
  }

  static async _refreshPendingBackfillPublishers() {
    const publishersToRefresh = [...this._pendingBackfillPublishers];
    if (publishersToRefresh.length === 0) {
      return;
    }
    try {
      const refreshed = await AsyncContext.sequelizeTransaction(async () => {
        const locked = await this._acquireTractorAdvisoryLock({ tryOnly: true });
        if (!locked) {
          return false;
        }
        const lockedMeta = await AppMetaService.getTractorMeta();
        if (!lockedMeta.lastUpdate) {
          return false;
        }
        await Promise.all(
          Object.values(TractorConstants.knownBlueprints()).map((b) =>
            b.periodicUpdate(
              TractorService.getOrders.bind(TractorService),
              TractorService.updateOrders.bind(TractorService),
              lockedMeta.lastUpdate,
              new Set(publishersToRefresh),
              false
            )
          )
        );
        return true;
      });
      if (refreshed) {
        for (const publisher of publishersToRefresh) {
          this._pendingBackfillPublishers.delete(publisher);
        }
      } else {
        Log.info('Deferred post-backfill periodicUpdate due to active indexer lock; will refresh on next update.');
      }
    } catch (e) {
      Log.info('Post-backfill periodicUpdate failed; will retry on next update:', e);
      this._sendBackfillAlert(`Post-backfill periodicUpdate failed; will retry on next update: ${e.message}`);
    }
  }

  static async _runStartupUnknownOrderBackfill(meta) {
    this._unknownOrderBackfillAttempts += 1;
    try {
      const {
        updatedOrders,
        updatedExecutions,
        failedOrders = 0
      } = await this.backfillUnknownOrders(meta, this._pendingBackfillPublishers, { skipPeriodicUpdate: true });
      Log.info(
        `Unknown tractor order backfill complete: updatedOrders=${updatedOrders}, updatedExecutions=${updatedExecutions}, failedOrders=${failedOrders}.`
      );
      if (failedOrders === 0 || this._unknownOrderBackfillAttempts >= MAX_UNKNOWN_ORDER_BACKFILL_ATTEMPTS) {
        this._unknownOrderBackfillDone = true;
      }
      if (failedOrders > 0) {
        this._sendBackfillAlert(
          `Unknown tractor order backfill had ${failedOrders} failed order(s) (attempt ${this._unknownOrderBackfillAttempts}/${MAX_UNKNOWN_ORDER_BACKFILL_ATTEMPTS}); live indexing will continue.`
        );
      }
    } catch (e) {
      Log.info(
        `Unknown tractor order backfill failed (attempt ${this._unknownOrderBackfillAttempts}/${MAX_UNKNOWN_ORDER_BACKFILL_ATTEMPTS}):`,
        e
      );
      if (this._unknownOrderBackfillAttempts >= MAX_UNKNOWN_ORDER_BACKFILL_ATTEMPTS) {
        this._unknownOrderBackfillDone = true;
      }
      this._sendBackfillAlert(
        `Unknown tractor order backfill failed (attempt ${this._unknownOrderBackfillAttempts}/${MAX_UNKNOWN_ORDER_BACKFILL_ATTEMPTS}): ${e.message}`
      );
    }
  }

  /**
   * Backfills previously indexed orders whose orderType is null but now match a known blueprint,
   * replaying their existing executions in nonce order without duplicating tractor_execution rows.
   * Each matching order is processed in its own transaction with FOR UPDATE SKIP LOCKED so one bad
   * order cannot roll back others and overlapping instances cannot block or overwrite each other.
   */
  static async backfillUnknownOrders(
    meta = null,
    pendingPublishers = null,
    { forceRefresh = false, skipPeriodicUpdate = false } = {}
  ) {
    const tractorMeta = meta ?? (await AppMetaService.getTractorMeta());
    if (!tractorMeta.lastUpdate) {
      return { updatedOrders: 0, updatedExecutions: 0, failedOrders: 0 };
    }

    const orderPageSize = 500;
    const unknownOrders = [];
    let orderSkip = 0;
    while (true) {
      const { orders } = await TractorOrderRepository.findAllWithOptions({
        criteriaList: [{ orderType: null }],
        limit: orderPageSize,
        skip: orderSkip
      });
      unknownOrders.push(...orders.map((m) => TractorOrderAssembler.fromModel(m)));
      if (orders.length < orderPageSize) {
        break;
      }
      orderSkip += orderPageSize;
    }

    const knownBlueprints = Object.values(TractorConstants.knownBlueprints());

    let updatedOrders = 0;
    let updatedExecutions = 0;
    let failedOrders = 0;
    const touchedPublishers = new Set(pendingPublishers ?? []);

    for (const order of unknownOrders) {
      try {
        const mightMatch = knownBlueprints.some(
          (blueprintTask) =>
            typeof blueprintTask.decodeBlueprintData !== 'function' ||
            Boolean(blueprintTask.decodeBlueprintData(order.data)?.calldata)
        );
        const mow = !mightMatch && Boolean(Blueprint.decodeBlueprintData(order.data, 'MOW_PLANT_HARVEST').calldata);
        if (!mightMatch && !mow) {
          continue;
        }

        const result = await AsyncContext.sequelizeTransaction(async () => {
          const freshOrderModel = await TractorOrderRepository.findByBlueprintHash(order.blueprintHash, {
            lock: true,
            skipLocked: true
          });
          if (freshOrderModel === null) {
            return { skippedLocked: true };
          }
          if (freshOrderModel?.orderType) {
            return null;
          }
          const targetOrder = freshOrderModel ? TractorOrderAssembler.fromModel(freshOrderModel) : order;

          let matchedBlueprint = null;
          for (const blueprintTask of knownBlueprints) {
            const tipAmount = await blueprintTask.tryAddRequisition(targetOrder, targetOrder.data);
            if (tipAmount !== undefined && tipAmount !== null) {
              targetOrder.orderType = blueprintTask.orderType;
              targetOrder.beanTip = tipAmount;
              await TractorService.updateOrders([targetOrder]);
              matchedBlueprint = blueprintTask;
              break;
            }
          }
          if (!matchedBlueprint && !mow) {
            return null;
          }

          const blueprintOrder = await matchedBlueprint?.getOrder(targetOrder.blueprintHash);
          const execPageSize = 500;
          const executions = [];
          let execSkip = 0;
          while (true) {
            const { executions: rawExecs } = await TractorExecutionRepository.findAllWithOptions({
              criteriaList: [{ blueprintHash: targetOrder.blueprintHash }],
              limit: execPageSize,
              skip: execSkip
            });
            executions.push(...rawExecs.map((m) => TractorExecutionAssembler.fromModel(m)));
            if (rawExecs.length < execPageSize) {
              break;
            }
            execSkip += execPageSize;
          }
          executions.sort((a, b) => Number(a.nonce) - Number(b.nonce));

          let orderUpdatedExecutions = 0;
          const txnEventsCache = new Map();
          for (const exec of executions) {
            if (mow && exec.tipUsd != null) continue;
            const txnEvents = await getOrSet(txnEventsCache, exec.executedTxn, async () => {
              const receipt = await C().RPC.getTransactionReceipt(exec.executedTxn);
              return await this._getTractorTransactionEvents(receipt);
            });
            const began = txnEvents.find(
              (e) =>
                e.name === 'TractorExecutionBegan' &&
                e.args.blueprintHash === targetOrder.blueprintHash &&
                Number(e.args.nonce) === Number(exec.nonce)
            );
            const end = txnEvents.find(
              (e) =>
                e.name === 'Tractor' &&
                e.args.blueprintHash === targetOrder.blueprintHash &&
                Number(e.args.nonce) === Number(exec.nonce)
            );
            if (!began || !end) {
              throw new Error(
                `Could not find Tractor execution bounds for ${targetOrder.blueprintHash} nonce ${exec.nonce}`
              );
            }
            const innerEvents = txnEvents.filter(
              (e) => logIndex(e.rawLog) > logIndex(began.rawLog) && logIndex(e.rawLog) < logIndex(end.rawLog)
            );
            const tipUsd = mow
              ? await this._mowRewardUsd(innerEvents)
              : await matchedBlueprint.orderExecuted(blueprintOrder, exec, innerEvents);
            if (mow && tipUsd == null) continue;
            if (tipUsd !== undefined && tipUsd !== null) {
              exec.tipUsd = tipUsd;
              await TractorService.updateExecutions([exec]);
            }
            orderUpdatedExecutions += 1;
          }

          // No order table or funding snapshots for Mow / Plant / Harvest.
          if (mow) return orderUpdatedExecutions ? { updatedExecutions: orderUpdatedExecutions } : null;
          if (targetOrder.cancelled) {
            await matchedBlueprint.orderCancelled(targetOrder);
          }

          return {
            updatedExecutions: orderUpdatedExecutions,
            publisher: targetOrder.publisher?.toLowerCase() ?? null
          };
        });

        if (result?.skippedLocked) {
          failedOrders += 1;
          Log.info(`Skipped locked unknown tractor order ${order.blueprintHash}; will retry.`);
        } else if (result) {
          updatedOrders += 1;
          updatedExecutions += result.updatedExecutions;
          if (result.publisher) {
            touchedPublishers.add(result.publisher);
            pendingPublishers?.add(result.publisher);
          }
        }
      } catch (e) {
        failedOrders += 1;
        Log.info(`Failed to backfill unknown tractor order ${order.blueprintHash}:`, e);
      }
    }

    if (!skipPeriodicUpdate && (touchedPublishers.size > 0 || forceRefresh)) {
      const refreshed = await AsyncContext.sequelizeTransaction(async () => {
        const locked = await this._acquireTractorAdvisoryLock({ tryOnly: true });
        if (!locked) {
          return false;
        }
        const lockedMeta = await AppMetaService.getTractorMeta();
        const refreshBlock = lockedMeta.lastUpdate ?? tractorMeta.lastUpdate;
        await Promise.all(
          knownBlueprints.map((b) =>
            b.periodicUpdate(
              TractorService.getOrders.bind(TractorService),
              TractorService.updateOrders.bind(TractorService),
              refreshBlock,
              touchedPublishers,
              forceRefresh
            )
          )
        );
        return true;
      });
      if (!refreshed) {
        if (!pendingPublishers) {
          throw new Error('Could not acquire Tractor advisory lock for periodicUpdate; another indexer is active.');
        }
        Log.info('Deferred post-backfill periodicUpdate due to active indexer lock; will refresh on next update.');
      } else {
        pendingPublishers?.clear();
      }
    }

    return { updatedOrders, updatedExecutions, failedOrders };
  }

  static async processEventsConcurrently(allEvents, eventName, handler) {
    const events = allEvents.filter((e) => e.name === eventName);
    if (eventName === 'Tractor') {
      await this.processTractorEventsConcurrently(events);
      return;
    }

    const TAG = Concurrent.tag(eventName);
    for (const event of events) {
      await Concurrent.run(TAG, 50, async () => {
        await handler(event);
      });
    }
    await Concurrent.allResolved(TAG);
  }

  static async processTractorEventsConcurrently(events) {
    if (events.length === 0) {
      return;
    }

    if (events.some((e) => !e.rawLog?.transactionHash)) {
      const TAG = Concurrent.tag('Tractor');
      for (const event of events) {
        await Concurrent.run(TAG, 50, async () => {
          await this.handleTractor(event);
        });
      }
      await Concurrent.allResolved(TAG);
      return;
    }

    const ethPriceByBlock = new Map();
    const eventsByTxn = events.reduce((acc, event) => {
      (acc[event.rawLog.transactionHash] ??= []).push(event);
      return acc;
    }, {});

    const TAG = Concurrent.tag('Tractor');
    for (const [txnHash, txnEvents] of Object.entries(eventsByTxn)) {
      await Concurrent.run(TAG, 50, async () => {
        const blockNumber = txnEvents[0].rawLog.blockNumber;
        const [receipt, ethPriceUsd] = await Promise.all([
          C().RPC.getTransactionReceipt(txnHash),
          getOrSet(ethPriceByBlock, blockNumber, async () => {
            const price = await PriceService.getTokenPrice(C().WETH, { blockNumber });
            return price.usdPrice;
          })
        ]);
        const parsedTxnEvents = await this._getTractorTransactionEvents(receipt);

        for (const event of txnEvents) {
          await this.handleTractor(event, {
            receipt,
            txnEvents: parsedTxnEvents,
            ethPriceUsd
          });
        }
      });
    }
    await Concurrent.allResolved(TAG);
  }
}
module.exports = TractorTask;
