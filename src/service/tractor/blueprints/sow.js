const { activeRoutes } = require('./retired-routes');
const { Op, col } = require('sequelize');
const { C } = require('../../../constants/runtime-constants');
const Contracts = require('../../../datasources/contracts/contracts');
const InputError = require('../../../error/input-error');
const SowExecutionDto = require('../../../repository/dto/tractor/SowExecutionDto');
const SowOrderDto = require('../../../repository/dto/tractor/SowOrderDto');
const { sequelize, Sequelize } = require('../../../repository/postgres/models');
const SowExecutionAssembler = require('../../../repository/postgres/models/assemblers/tractor/tractor-execution-sow-assembler');
const SowOrderAssembler = require('../../../repository/postgres/models/assemblers/tractor/tractor-order-sow-assembler');
const { TractorOrderType } = require('../../../repository/postgres/models/types/types');
const Concurrent = require('../../../utils/async/concurrent');
const BlockUtil = require('../../../utils/block');
const Log = require('../../../utils/logging');
const Blueprint = require('./blueprint');
const BlueprintConstants = require('./blueprint-constants');

class TractorSowService extends Blueprint {
  static orderType = TractorOrderType.SOW;
  static allowedBlueprintFunctions = {
    V0: ['sowBlueprintv0', 'sowBlueprint', 'sowBlueprintTimestamp'],
    REFERRAL: ['sowBlueprintReferral', 'sowBlueprintTimestampReferral']
  };
  static orderModel = sequelize.models.TractorOrderSow;
  static orderAssembler = SowOrderAssembler;
  static executionModel = sequelize.models.TractorExecutionSow;
  static executionAssembler = SowExecutionAssembler;
  static executionDto = SowExecutionDto;

  /**
   * Determine how many pinto can be sown into each order, accounting for cascading order execution.
   * One publisher may have multiple orders that could be executed during the same season
   */
  static async periodicUpdate(
    TractorService_getOrders,
    TractorService_updateOrders,
    blockNumber,
    siloUpdateAccounts,
    forceUpdateAll
  ) {
    let orders = (
      await TractorService_getOrders({
        orderType: TractorOrderType.SOW,
        cancelled: false,
        blueprintParams: {
          orderComplete: false
        },
        // Skip/publisher sort isnt necessary unless there are many open orders.
        limit: 25000
      })
    ).orders;

    ({ orders, siloUpdateAccounts } = activeRoutes(orders, blockNumber, siloUpdateAccounts));
    if (orders.length === 0) {
      // Nothing to update
      return;
    }

    const blockTag = BlockUtil.pauseGuard(blockNumber);
    const [season, maxTemperature, podlineLength] = await Promise.all([
      (async () => Number(await Contracts.getBeanstalk().season({ blockTag })))(),
      (async () => BigInt(await Contracts.getBeanstalk().maxTemperature({ blockTag })))(),
      (async () => BigInt(await Contracts.getBeanstalk().totalUnharvestable(0, { blockTag })))()
    ]);

    // Evaluate whether the order can be executed
    const ordersToUpdate = [];
    for (const o of orders) {
      if (
        o.lastExecutableSeason !== season &&
        o.blueprintData.canExecuteThisSeason({ maxTemperature, podlineLength })
      ) {
        o.lastExecutableSeason = season;
        ordersToUpdate.push(o);
      }
    }
    await TractorService_updateOrders(ordersToUpdate);

    const totalOrders = orders.length;
    let skippedPublishers = [];
    if (!forceUpdateAll) {
      // Only update orders with recent silo activity
      skippedPublishers = orders
        .filter((o) => !siloUpdateAccounts.has(o.publisher.toLowerCase()))
        .map((o) => o.publisher.toLowerCase());
      orders = orders.filter((o) => siloUpdateAccounts.has(o.publisher.toLowerCase()));
    }
    Log.info(`Tractor ${this.orderType} periodicUpdate`, {
      blockNumber,
      forceUpdateAll,
      evaluatedOrders: orders.length,
      skippedOrders: totalOrders - orders.length,
      skippedPublishers: [...new Set(skippedPublishers)]
    });

    // Sort orders that can be executed first
    orders.sort((a, b) => {
      const aVal = a.lastExecutableSeason || 0;
      const bVal = b.lastExecutableSeason || 0;
      return (
        bVal - aVal ||
        Number(a.blueprintData.minTemp - b.blueprintData.minTemp) ||
        a.blueprintHash.localeCompare(b.blueprintHash)
      );
    });

    // Can process in parallel by publisher
    const sowOrdersByPublisher = orders.reduce((acc, next) => {
      const target = this.decodeBlueprintData(next.data).target;
      (acc[next.publisher] ??= []).push({
        order: next.blueprintData,
        target,
        beanTip: next.beanTip
      });
      return acc;
    }, {});

    const emptyPlan = {
      sourceTokens: [],
      stems: [],
      amounts: [],
      availableBeans: [],
      totalAvailableBeans: 0n
    };

    const TAG = Concurrent.tag(`periodicUpdate-${this.orderType}`);
    for (const publisher in sowOrdersByPublisher) {
      const existingPlans = [];
      const publisherHasMultiple = sowOrdersByPublisher[publisher].length > 1;
      await Concurrent.run(TAG, 20, async () => {
        for (const { order, target, beanTip } of sowOrdersByPublisher[publisher]) {
          const remainingSow =
            order.totalAmountToSow > order.pintoSownCounter ? order.totalAmountToSow - order.pintoSownCounter : 0n;
          const positiveTip = beanTip && BigInt(beanTip) > 0n ? BigInt(beanTip) : 0n;
          const targetBeans = remainingSow > 0n ? remainingSow + positiveTip : 0n;

          // Gets withdraw plans for this order. Onchain call throws if the amount is zero
          try {
            const { totalAvailableBeans } = await this._getWithdrawalPlan({
              target,
              publisher,
              order,
              targetBeans,
              excludingPlan: emptyPlan,
              blockTag
            });
            const sowable = totalAvailableBeans > positiveTip ? totalAvailableBeans - positiveTip : 0n;
            order.amountFunded = sowable > remainingSow ? remainingSow : sowable;
          } catch (e) {
            order.amountFunded = 0n;
          }

          if (!publisherHasMultiple) {
            // If this publisher has a single order, there is nothing to cascade; the amount is the same
            order.cascadeAmountFunded = order.amountFunded;
          } else {
            // Combine any existing plans from previously processed orders
            let combinedExistingPlan = null;
            if (existingPlans.length > 0) {
              try {
                const combineHelpers = this._combineHelpersForTarget(target);
                combinedExistingPlan = await combineHelpers.combineWithdrawalPlans(
                  { target: 'SuperContract', skipTransform: true },
                  existingPlans,
                  { blockTag }
                );
              } catch (e) {}
            }
            try {
              const { plan: cascadePlan, totalAvailableBeans } = await this._getWithdrawalPlan({
                target,
                publisher,
                order,
                targetBeans,
                excludingPlan: combinedExistingPlan ?? emptyPlan,
                blockTag
              });
              const sowable = totalAvailableBeans > positiveTip ? totalAvailableBeans - positiveTip : 0n;
              order.cascadeAmountFunded = sowable > remainingSow ? remainingSow : sowable;
              if (cascadePlan && order.cascadeAmountFunded > 0n) {
                existingPlans.push(cascadePlan);
              }
            } catch (e) {
              order.cascadeAmountFunded = 0n;
            }
          }
        }
      });
    }
    await Concurrent.allSettled(TAG);

    // Update sowing order data
    await this.updateOrders(orders.map((o) => o.blueprintData));
  }

  static _defaultSowFilterParams(maxGrownStalkPerBdv) {
    return [
      maxGrownStalkPerBdv, // maxGrownStalkPerBdv
      -(2n ** 95n), // minStem: type(int96).min
      false, // excludeGerminatingDeposits
      false, // excludeBean
      0, // lowStalkDeposits: Mode.USE
      0n, // lowGrownStalkPerBdv
      2n ** 95n - 1n, // maxStem: type(int96).max
      0n // seedDifference
    ];
  }

  static _usesNewHelpers(target) {
    const c = C();
    return (
      !!target &&
      [c.SOW_V2, c.SOW_REFERRAL_V2, c.SOW_REDEMPTION_V2, c.SOW_TIMESTAMP, c.SOW_REDEMPTION_TIMESTAMP].includes(target)
    );
  }

  // The existing delay column stores the raw argument. The signed selector determines its unit.
  static restoreDelayUnit(order, data) {
    if (!order || order.runBlocksAfterSunrise === undefined || typeof data !== 'string') return;
    // Avoid decoding large historical batches unless a timestamp target is present.
    const raw = data.toLowerCase();
    if (![C().SOW_TIMESTAMP, C().SOW_REDEMPTION_TIMESTAMP].some((addr) => addr && raw.includes(addr.slice(2)))) return;
    const { target } = this.decodeBlueprintData(data);
    if (target && (target === C().SOW_TIMESTAMP || target === C().SOW_REDEMPTION_TIMESTAMP)) {
      order.runSecondsAfterSunrise = order.runBlocksAfterSunrise;
      delete order.runBlocksAfterSunrise;
    }
  }

  static _combineHelpersForTarget(target) {
    const c = C();
    if (this._usesNewHelpers(target)) return Contracts.get(c.TRACTOR_HELPERS_V2);
    if (target === c.SOW_V1 || target === c.SOW_REFERRAL_V1 || target === c.SOW_REDEMPTION) {
      return Contracts.get(c.TRACTOR_HELPERS);
    }
    if (target === c.SOW_REFERRAL) {
      return Contracts.get(c.SOW_REFERRAL_TRACTOR_HELPERS);
    }
    return Contracts.get(c.SOW_V0_TRACTOR_HELPERS);
  }

  static _buildIncrementalRedemptionPlan(plan, excludingPlan, targetBeans) {
    const claimedAmtByTokenStem = new Map();
    if (excludingPlan && excludingPlan.sourceTokens?.length) {
      for (let i = 0; i < excludingPlan.sourceTokens.length; i++) {
        const token = excludingPlan.sourceTokens[i].toLowerCase();
        const stems = excludingPlan.stems?.[i] ?? [];
        const amounts = excludingPlan.amounts?.[i] ?? [];
        for (let j = 0; j < stems.length; j++) {
          const key = `${token}:${BigInt(stems[j]).toString()}`;
          claimedAmtByTokenStem.set(key, (claimedAmtByTokenStem.get(key) ?? 0n) + BigInt(amounts[j]));
        }
      }
    }

    const sourceTokens = [];
    const stems = [];
    const amounts = [];
    const availableBeans = [];
    let totalAvailableBeans = 0n;

    for (let i = 0; i < plan.sourceTokens.length && totalAvailableBeans < targetBeans; i++) {
      const token = plan.sourceTokens[i];
      const tokenLower = token.toLowerCase();
      const rawAvail = BigInt(plan.availableBeans[i]);
      const planStems = plan.stems?.[i] ?? [];
      const planAmounts = plan.amounts?.[i] ?? [];

      let rawStemSum = 0n;
      let remStemSum = 0n;
      const remStems = [];
      const remAmounts = [];
      for (let j = 0; j < planStems.length; j++) {
        const stem = BigInt(planStems[j]);
        const rawAmt = BigInt(planAmounts[j]);
        rawStemSum += rawAmt;
        const key = `${tokenLower}:${stem.toString()}`;
        const claimedAmt = claimedAmtByTokenStem.get(key) ?? 0n;
        if (rawAmt > claimedAmt) {
          const remAmt = rawAmt - claimedAmt;
          remStems.push(stem);
          remAmounts.push(remAmt);
          remStemSum += remAmt;
        }
      }

      if (rawStemSum === 0n || remStemSum === 0n) {
        continue;
      }

      const remainingTokenBeans = (rawAvail * remStemSum) / rawStemSum;
      if (remainingTokenBeans === 0n) {
        continue;
      }

      const needed = targetBeans - totalAvailableBeans;
      const usedBeans = remainingTokenBeans > needed ? needed : remainingTokenBeans;

      let deltaStems = remStems;
      let deltaAmounts = remAmounts;
      if (usedBeans < remainingTokenBeans) {
        let amtBudget = (remStemSum * usedBeans + remainingTokenBeans - 1n) / remainingTokenBeans;
        deltaStems = [];
        deltaAmounts = [];
        // SiloRedemptionHelpers selects youngest stems first and returns stems in ascending order.
        for (let j = remStems.length - 1; j >= 0 && amtBudget > 0n; j--) {
          const take = remAmounts[j] > amtBudget ? amtBudget : remAmounts[j];
          deltaStems.push(remStems[j]);
          deltaAmounts.push(take);
          amtBudget -= take;
        }
        deltaStems.reverse();
        deltaAmounts.reverse();
      }

      sourceTokens.push(token);
      stems.push(deltaStems);
      amounts.push(deltaAmounts);
      availableBeans.push(usedBeans);
      totalAvailableBeans += usedBeans;
    }

    return {
      plan: {
        sourceTokens,
        stems,
        amounts,
        availableBeans,
        totalAvailableBeans
      },
      totalAvailableBeans
    };
  }

  static async _getWithdrawalPlan({ target, publisher, order, targetBeans, excludingPlan, blockTag }) {
    if (targetBeans <= 0n) {
      return { plan: null, totalAvailableBeans: 0n };
    }
    const c = C();
    const newHelpers = this._usesNewHelpers(target);
    if (target === c.SOW_REDEMPTION || target === c.SOW_REDEMPTION_V2 || target === c.SOW_REDEMPTION_TIMESTAMP) {
      const redemptionHelpers = Contracts.get(newHelpers ? c.SILO_REDEMPTION_HELPERS_V2 : c.SILO_REDEMPTION_HELPERS);
      const excludedTotal = excludingPlan?.totalAvailableBeans ? BigInt(excludingPlan.totalAvailableBeans) : 0n;
      const plan = await redemptionHelpers.getWithdrawalPlan(
        {
          target: 'SuperContract',
          skipTransform: true,
          skipRetry: (e) => e.reason === 'Redemption: no eligible inventory'
        },
        publisher,
        order.sourceTokenIndices,
        targetBeans + excludedTotal,
        order.maxGrownStalkPerBdv,
        { blockTag }
      );
      return this._buildIncrementalRedemptionPlan(plan, excludingPlan, targetBeans);
    }

    if (newHelpers || target === c.SOW_V1 || target === c.SOW_REFERRAL_V1 || target === c.SOW_REFERRAL) {
      const siloHelpers = Contracts.get(
        newHelpers ? c.SILO_HELPERS_V2 : target === c.SOW_REFERRAL ? c.SOW_REFERRAL_SILO_HELPERS : c.SILO_HELPERS
      );
      const plan = await siloHelpers.getWithdrawalPlanExcludingPlan(
        { target: 'SuperContract', skipTransform: true, skipRetry: (e) => e.reason === 'No beans available' },
        publisher,
        order.sourceTokenIndices,
        targetBeans,
        this._defaultSowFilterParams(order.maxGrownStalkPerBdv),
        excludingPlan,
        { blockTag }
      );
      return { plan, totalAvailableBeans: BigInt(plan.totalAvailableBeans) };
    }

    const tractorHelpers = Contracts.get(c.SOW_V0_TRACTOR_HELPERS);
    const plan = await tractorHelpers.getWithdrawalPlanExcludingPlan(
      { target: 'SuperContract', skipTransform: true, skipRetry: (e) => e.reason === 'No beans available' },
      publisher,
      order.sourceTokenIndices,
      targetBeans,
      order.maxGrownStalkPerBdv,
      excludingPlan,
      { blockTag }
    );
    return { plan, totalAvailableBeans: BigInt(plan.totalAvailableBeans) };
  }

  static async tryAddRequisition(orderDto, blueprintData) {
    // Decode data
    const { version, calldata } = this.decodeBlueprintData(blueprintData);
    if (!calldata) {
      return;
    }

    const dto = SowOrderDto.fromBlueprintCalldata({
      blueprintHash: orderDto.blueprintHash,
      blueprintVersion: version,
      callArgs: calldata.args
    });

    // Insert entity
    await this.updateOrders([dto]);

    // Return amount of tip offered
    return version === 'V0'
      ? calldata.args.params.opParams.operatorTipAmount
      : calldata.args.params.params.opParams.operatorTipAmount;
  }

  static async orderCancelled(orderDto) {
    // Reset funding amounts
    const sowOrder = await this.getOrder(orderDto.blueprintHash);
    sowOrder.amountFunded = 0n;
    sowOrder.cascadeAmountFunded = 0n;
    await this.updateOrders([sowOrder]);
  }

  static validateOrderParams(blueprintParams) {
    if (blueprintParams.orderComplete !== undefined && typeof blueprintParams.orderComplete !== 'boolean') {
      throw new InputError('orderComplete must be a boolean');
    }
  }

  static orderRequestParams(blueprintParams) {
    if (blueprintParams?.orderComplete === undefined) return {};
    // Mirror SowOrderDto.refreshCompletion for already-indexed records.
    const total = col('totalAmountToSow');
    if (blueprintParams.orderComplete) {
      return {
        [Op.or]: [{ orderComplete: true }, { totalAmountToSow: { [Op.gt]: 0 }, pintoSownCounter: { [Op.gte]: total } }]
      };
    }
    return {
      orderComplete: false,
      [Op.or]: [{ totalAmountToSow: { [Op.lte]: 0 } }, { pintoSownCounter: { [Op.lt]: total } }]
    };
  }

  static validateExecutionParams(blueprintParams) {
    if (
      blueprintParams.usedToken !== undefined &&
      BlueprintConstants.tokenIndexMap()[blueprintParams.usedToken.toLowerCase()] === undefined
    ) {
      throw new InputError('usedToken must correspond to a valid silo token address');
    }
  }

  static executionRequestParams(blueprintParams) {
    const where = {};
    if (blueprintParams) {
      if (blueprintParams.usedToken !== undefined) {
        where.usedTokenIndices = {
          [Sequelize.Op.like]: `%${BlueprintConstants.tokenIndexMap()[blueprintParams.usedToken.toLowerCase()]}%`
        };
      }
    }
    return where;
  }
}
module.exports = TractorSowService;
