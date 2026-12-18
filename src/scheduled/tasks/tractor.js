const { C } = require('../../constants/runtime-constants');
const TractorConstants = require('../../constants/tractor');
const Contracts = require('../../datasources/contracts/contracts');
const SiloEvents = require('../../datasources/events/silo-events');
const FilterLogs = require('../../datasources/events/filter-logs');
const { logIndex } = require('../../datasources/rpc-discrepancies');
const TractorExecutionDto = require('../../repository/dto/tractor/TractorExecutionDto');
const TractorOrderDto = require('../../repository/dto/tractor/TractorOrderDto');
const TractorExecutionAssembler = require('../../repository/postgres/models/assemblers/tractor/tractor-execution-assembler');
const TractorExecutionRepository = require('../../repository/postgres/queries/tractor-execution-repository');
const TractorOrderRepository = require('../../repository/postgres/queries/tractor-order-repository');
const AppMetaService = require('../../service/meta-service');
const PriceService = require('../../service/price-service');
const SnapshotConvertUpService = require('../../service/tractor/snapshots/snapshot-convert-up-service');
const SnapshotSowService = require('../../service/tractor/snapshots/snapshot-sow-service');
const TractorService = require('../../service/tractor/tractor-service');
const Concurrent = require('../../utils/async/concurrent');
const AsyncContext = require('../../utils/async/context');
const EnvUtil = require('../../utils/env');
const Log = require('../../utils/logging');
const TaskRangeUtil = require('../util/task-range');
const IndexingTask = require('./IndexingTask');

// Maximum number of blocks to process in one invocation
const MAX_BLOCKS = 10000;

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

    // Determine which blocks to take any snapshots at
    const sunrise = await FilterLogs.getBeanstalkEvents(['Sunrise'], {
      fromBlock: meta.lastUpdate + 1,
      toBlock: meta.lastUpdate + MAX_BLOCKS
    });
    sunrise.sort((a, b) => a.rawLog.blockNumber - b.rawLog.blockNumber);
    const nextSunriseBlock = sunrise[0]?.rawLog.blockNumber;
    const snapshotPlan = {};
    for (const service of SNAPSHOT_SERVICES) {
      const block = service.nextSnapshotBlock(meta.lastUpdate, nextSunriseBlock);
      (snapshotPlan[block] ??= []).push(service);
    }

    let { lastUpdate, updateBlock, isCaughtUp } = await TaskRangeUtil.getUpdateInfo(meta, MAX_BLOCKS, {
      maxReturnBlock: Math.min(...Object.keys(snapshotPlan).map(Number)),
      // In the case of a pause, need to continue processing PublishRequisition/CancelBlueprint, which don't depend on any diamond
      // onchain function. Tractor would never emit.
      // The snapshot will however avoid calling view functions with blocks during the pause.
      skipPausedRange: false
    });

    if (EnvUtil.getDevTractor().useRecentBlock && EnvUtil.isLocalRpc(C().CHAIN)) {
      const latestBlock = (await C().RPC.getBlock()).number;
      lastUpdate = Math.max(lastUpdate, latestBlock - 50); // Small buffer is preferred to not collide with any actual activity
      updateBlock = latestBlock;
    }

    if (lastUpdate === updateBlock) {
      Log.info(`Skipping task; last update is the same as the suggested update block.`);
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

    // Event processing can occur in parallel, but ensure all requisitions are created first
    await AsyncContext.sequelizeTransaction(async () => {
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
    });

    this._isCaughtUp = isCaughtUp;
    return events.length + sunrise.length;
  }

  static async handlePublishRequsition(event) {
    const existingOrder =
      event.args?.requisition?.blueprintHash && typeof TractorOrderRepository.findByBlueprintHash === 'function'
        ? await TractorOrderRepository.findByBlueprintHash(event.args.requisition.blueprintHash)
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
      c.TRACTOR_HELPERS
    ].filter(Boolean);
    return [Contracts.getBeanstalk(), ...addresses.map((addr) => Contracts.get(addr))];
  }

  static async _getTractorTransactionEvents(receipt) {
    return await FilterLogs.getTransactionEvents(this._tractorEventContracts(), receipt);
  }

  static async handleTractor(event, context = {}) {
    const [receipt, order, ethPriceUsd] = await Promise.all([
      context.receipt ?? C().RPC.getTransactionReceipt(event.rawLog.transactionHash),
      (async () => (await TractorService.getOrders({ blueprintHash: event.args.blueprintHash })).orders[0])(),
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

  /**
   * Backfills previously indexed orders whose orderType is null but now match a known blueprint,
   * replaying their existing executions in nonce order without duplicating tractor_execution rows.
   */
  static async backfillUnknownOrders() {
    const meta = await AppMetaService.getTractorMeta();
    if (!meta.lastUpdate) {
      return { updatedOrders: 0, updatedExecutions: 0 };
    }

    let updatedOrders = 0;
    let updatedExecutions = 0;

    await AsyncContext.sequelizeTransaction(async () => {
      const orderPageSize = 500;
      const unknownOrders = [];
      let orderSkip = 0;
      while (true) {
        const { orders } = await TractorService.getOrders({
          orderType: 'UNKNOWN',
          limit: orderPageSize,
          skip: orderSkip
        });
        unknownOrders.push(...orders);
        if (orders.length < orderPageSize) {
          break;
        }
        orderSkip += orderPageSize;
      }

      const touchedPublishers = new Set();

      for (const order of unknownOrders) {
        let matchedBlueprint = null;
        for (const blueprintTask of Object.values(TractorConstants.knownBlueprints())) {
          const tipAmount = await blueprintTask.tryAddRequisition(order, order.data);
          if (tipAmount !== undefined && tipAmount !== null) {
            order.orderType = blueprintTask.orderType;
            order.beanTip = tipAmount;
            await TractorService.updateOrders([order]);
            matchedBlueprint = blueprintTask;
            updatedOrders += 1;
            if (order.publisher) {
              touchedPublishers.add(order.publisher.toLowerCase());
            }
            break;
          }
        }
        if (!matchedBlueprint) {
          continue;
        }

        const blueprintOrder = await matchedBlueprint.getOrder(order.blueprintHash);
        const execPageSize = 500;
        const executions = [];
        let execSkip = 0;
        while (true) {
          const { executions: rawExecs } = await TractorExecutionRepository.findAllWithOptions({
            criteriaList: [{ blueprintHash: order.blueprintHash }],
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

        for (const exec of executions) {
          const existingBlueprintExecs = await matchedBlueprint.getExecutions({ id: exec.id });
          if (existingBlueprintExecs.length > 0) {
            continue;
          }
          const receipt = await C().RPC.getTransactionReceipt(exec.executedTxn);
          const txnEvents = await this._getTractorTransactionEvents(receipt);
          const began = txnEvents.find(
            (e) =>
              e.name === 'TractorExecutionBegan' &&
              e.args.blueprintHash === order.blueprintHash &&
              Number(e.args.nonce) === Number(exec.nonce)
          );
          const end = txnEvents.find(
            (e) =>
              e.name === 'Tractor' &&
              e.args.blueprintHash === order.blueprintHash &&
              Number(e.args.nonce) === Number(exec.nonce)
          );
          if (!began || !end) {
            throw new Error(
              `Could not find Tractor execution bounds for ${order.blueprintHash} nonce ${exec.nonce}`
            );
          }
          const innerEvents = txnEvents.filter(
            (e) => logIndex(e.rawLog) > logIndex(began.rawLog) && logIndex(e.rawLog) < logIndex(end.rawLog)
          );
          const tipUsd = await matchedBlueprint.orderExecuted(blueprintOrder, exec, innerEvents);
          if (tipUsd !== undefined && tipUsd !== null) {
            exec.tipUsd = tipUsd;
            await TractorService.updateExecutions([exec]);
          }
          updatedExecutions += 1;
        }

        if (order.cancelled) {
          await matchedBlueprint.orderCancelled(order);
        }
      }

      if (touchedPublishers.size > 0) {
        await Promise.all(
          Object.values(TractorConstants.knownBlueprints()).map((b) =>
            b.periodicUpdate(
              TractorService.getOrders.bind(TractorService),
              TractorService.updateOrders.bind(TractorService),
              meta.lastUpdate,
              touchedPublishers,
              false
            )
          )
        );
      }
    });

    return { updatedOrders, updatedExecutions };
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
