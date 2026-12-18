const { C } = require('../../src/constants/runtime-constants');
const Contracts = require('../../src/datasources/contracts/contracts');
const SowExecutionDto = require('../../src/repository/dto/tractor/SowExecutionDto');
const SowOrderDto = require('../../src/repository/dto/tractor/SowOrderDto');
const PriceService = require('../../src/service/price-service');
const TractorSowService = require('../../src/service/tractor/blueprints/sow');

describe('TractorSowService', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('Creates additional order data for matching requisition', async () => {
    jest
      .spyOn(TractorSowService, 'decodeBlueprintData')
      .mockReturnValue({ version: 'V0', calldata: { args: { params: { opParams: { operatorTipAmount: 456n } } } } });
    jest.spyOn(SowOrderDto, 'fromBlueprintCalldata').mockReturnValue('dto');
    const upsertSpy = jest.spyOn(TractorSowService, 'updateOrders').mockImplementation(() => {});

    const result = await TractorSowService.tryAddRequisition({ blueprintHash: 123 }, 'data');

    expect(result).toBe(456n);
    expect(upsertSpy).toHaveBeenCalledWith(['dto']);
  });

  it('Creates matching execution data for order executed', async () => {
    const mockInnerEvents = [
      {
        name: 'OperatorReward',
        args: {
          token: C().BEAN,
          amount: '1100000'
        },
        rawLog: { blockNumber: 123456 }
      }
    ];
    const mockSowOrder = {
      updateFieldsUponExecution: jest.fn()
    };
    const updateOrderSpy = jest.spyOn(TractorSowService, 'updateOrders').mockImplementation(() => {});
    jest.spyOn(SowExecutionDto, 'fromExecutionContext').mockImplementation(() => {});
    const updateExecutionSpy = jest.spyOn(TractorSowService, 'updateExecutions').mockImplementation(() => {});
    const priceSpy = jest.spyOn(PriceService, 'getBeanPrice').mockResolvedValue({ usdPrice: 1.5 });

    const result = await TractorSowService.orderExecuted(mockSowOrder, null, mockInnerEvents);

    expect(mockSowOrder.updateFieldsUponExecution).toHaveBeenCalledWith(mockInnerEvents);
    expect(updateOrderSpy).toHaveBeenCalledWith([mockSowOrder]);
    expect(updateExecutionSpy).toHaveBeenCalled();
    expect(priceSpy).toHaveBeenCalledWith({ blockNumber: 123456 });
    expect(result).toBeCloseTo(1.65, 5);
  });

  it('Handles execution without OperatorReward event', async () => {
    const mockSowOrder = {
      updateFieldsUponExecution: jest.fn()
    };
    jest.spyOn(TractorSowService, 'updateOrders').mockImplementation(() => {});
    jest.spyOn(SowExecutionDto, 'fromExecutionContext').mockImplementation(() => {});
    jest.spyOn(TractorSowService, 'updateExecutions').mockImplementation(() => {});

    const result = await TractorSowService.orderExecuted(mockSowOrder, null, []);

    expect(result).toBeUndefined();
  });

  it('Selects primary Sow event when referral zero-bean Sow precedes it', () => {
    const zeroSow = {
      name: 'Sow',
      args: { fieldId: 0n, index: 100n, beans: 0n, pods: 50n },
      rawLog: { blockNumber: 123 }
    };
    const primarySow = {
      name: 'Sow',
      args: { fieldId: 0n, index: 200n, beans: 280519174n, pods: 15188710676n },
      rawLog: { blockNumber: 123 }
    };

    const execDto = new SowExecutionDto('data', {
      baseExecutionDto: { id: 1, blueprintHash: '0xabc' },
      innerEvents: [zeroSow, primarySow]
    });
    expect(execDto.beans).toBe(280519174n);
    expect(execDto.pods).toBe(15188710676n);
  });

  it('Leaves referral placeInLine null when referral pod allocation is zero', async () => {
    jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({
      harvestableIndex: jest.fn().mockResolvedValue(5000n),
      stemTipForToken: jest.fn().mockResolvedValue(100n)
    });
    const innerEvents = [
      {
        name: 'Sow',
        args: { fieldId: 0n, index: 6000n, beans: 1000000n, pods: 2000000n },
        rawLog: { blockNumber: 123 }
      },
      {
        name: 'SowReferral',
        args: {
          referrer: '0x1111111111111111111111111111111111111111',
          referrerIndex: 0n,
          referrerPods: 0n,
          refereeIndex: 6500n,
          refereePods: 100000n
        },
        rawLog: { blockNumber: 123 }
      }
    ];

    const execDto = await SowExecutionDto.fromExecutionContext({
      baseExecutionDto: { id: 1, blueprintHash: '0xabc' },
      innerEvents
    });
    expect(execDto.placeInLine).toBe(1000n);
    expect(execDto.referrerPlaceInLine).toBeNull();
    expect(execDto.refereePlaceInLine).toBe(1500n);

    // Sequelize bigintNumericColumn getter returns undefined for SQL NULL; db DTO must normalize to null
    const dbDto = new SowExecutionDto('db', {
      id: 1,
      blueprintHash: '0xabc',
      index: 6000n,
      beans: 1000000n,
      pods: 2000000n,
      placeInLine: 1000n,
      usedTokenIndices: '0',
      usedGrownStalkPerBdv: 0,
      referrer: '0x1111111111111111111111111111111111111111',
      referrerPods: 0n,
      referrerPlaceInLine: undefined,
      refereePods: 0n,
      refereePlaceInLine: undefined
    });
    expect(dbDto.referrerPlaceInLine).toBeNull();
    expect(dbDto.refereePlaceInLine).toBeNull();
  });

  it('Cascades 3 redemption orders without double-counting and skips unaffordable-tip reservations', async () => {
    const pub = '0x9c695f16975b57f730727F30f399d110cFc71f10';
    jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({
      season: jest.fn().mockResolvedValue(100),
      maxTemperature: jest.fn().mockResolvedValue(50000000n),
      totalUnharvestable: jest.fn().mockResolvedValue(1000n)
    });

    // Simulate 300 PINTO available in redemption inventory
    const redemptionGetPlan = jest.fn().mockImplementation(async (_opts, _pub, _idx, target) => {
      const amt = target > 300n ? 300n : target;
      return {
        sourceTokens: [C().BEAN],
        stems: [[1n]],
        amounts: [[amt]],
        availableBeans: [amt],
        totalAvailableBeans: amt
      };
    });
    // Combine plans additively (as onchain TractorHelpers.combineWithdrawalPlans does)
    const combinePlans = jest.fn().mockImplementation(async (_opts, plans) => {
      const total = plans.reduce((acc, p) => acc + BigInt(p.totalAvailableBeans), 0n);
      return {
        sourceTokens: [C().BEAN],
        stems: [[1n]],
        amounts: [[total]],
        availableBeans: [total],
        totalAvailableBeans: total
      };
    });
    jest.spyOn(Contracts, 'get').mockImplementation((addr) => {
      if (addr === C().SILO_REDEMPTION_HELPERS) return { getWithdrawalPlan: redemptionGetPlan };
      if (addr === C().TRACTOR_HELPERS) return { combineWithdrawalPlans: combinePlans };
      throw new Error(`Unexpected helper: ${addr}`);
    });
    jest.spyOn(TractorSowService, 'decodeBlueprintData').mockReturnValue({
      version: 'V0',
      target: C().SOW_REDEMPTION,
      calldata: null
    });

    const makeOrder = (hash, minTemp, total, tip = 0n) => ({
      blueprintHash: hash,
      publisher: pub,
      data: 'redem',
      beanTip: tip,
      lastExecutableSeason: 100,
      blueprintData: {
        minTemp,
        sourceTokenIndices: [0],
        totalAmountToSow: total,
        pintoSownCounter: 0n,
        maxGrownStalkPerBdv: 100n,
        canExecuteThisSeason: () => true
      }
    });

    // Order 0 has unaffordable tip (400 > 300 available) -> 0 funded, must NOT starve orders 1..3
    const o0 = makeOrder('0x0', 100n, 100n, 400n);
    const o1 = makeOrder('0x1', 200n, 100n, 0n);
    const o2 = makeOrder('0x2', 300n, 100n, 0n);
    const o3 = makeOrder('0x3', 400n, 100n, 0n);

    jest.spyOn(TractorSowService, 'updateOrders').mockImplementation(() => {});

    await TractorSowService.periodicUpdate(
      async () => ({ orders: [o0, o1, o2, o3] }),
      async () => {},
      71900000,
      new Set([pub.toLowerCase()]),
      false
    );

    expect(o0.blueprintData.cascadeAmountFunded).toBe(0n);
    expect(o1.blueprintData.cascadeAmountFunded).toBe(100n);
    expect(o2.blueprintData.cascadeAmountFunded).toBe(100n);
    expect(o3.blueprintData.cascadeAmountFunded).toBe(100n);

    // Disjoint stems on the same token are not subtracted, and capping usedBeans trims deltaAmounts
    const disjoint = TractorSowService._buildIncrementalRedemptionPlan(
      {
        sourceTokens: [C().BEAN],
        stems: [[2n]],
        amounts: [[200n]],
        availableBeans: [200n],
        totalAvailableBeans: 200n
      },
      {
        sourceTokens: [C().BEAN],
        stems: [[1n]],
        amounts: [[200n]],
        availableBeans: [200n],
        totalAvailableBeans: 200n
      },
      100n
    );
    expect(disjoint.totalAvailableBeans).toBe(100n);
    expect(disjoint.plan.amounts).toEqual([[100n]]);

    // Trimming reserves youngest stems first (highest stem) while keeping ascending stem order
    const youngestFirst = TractorSowService._buildIncrementalRedemptionPlan(
      {
        sourceTokens: [C().PINTOCBETH],
        stems: [[1n, 2n]],
        amounts: [[100n, 100n]],
        availableBeans: [200n],
        totalAvailableBeans: 200n
      },
      { sourceTokens: [], stems: [], amounts: [], availableBeans: [], totalAvailableBeans: 0n },
      100n
    );
    expect(youngestFirst.plan.stems).toEqual([[2n]]);
    expect(youngestFirst.plan.amounts).toEqual([[100n]]);
  });

  it('Routes periodicUpdate to SILO_HELPERS for SOW_V1 and SILO_REDEMPTION_HELPERS for SOW_REDEMPTION with tip accounting', async () => {
    const pub = '0x9c695f16975b57f730727F30f399d110cFc71f10';
    jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({
      season: jest.fn().mockResolvedValue(100),
      maxTemperature: jest.fn().mockResolvedValue(50000000n),
      totalUnharvestable: jest.fn().mockResolvedValue(1000n)
    });

    const siloGetPlan = jest.fn().mockResolvedValue({
      sourceTokens: [C().BEAN],
      stems: [[1n]],
      amounts: [[510n]],
      availableBeans: [510n],
      totalAvailableBeans: 510n
    });
    const redemptionGetPlan = jest.fn().mockResolvedValue({
      sourceTokens: [C().BEAN],
      stems: [[1n]],
      amounts: [[710n]],
      availableBeans: [710n],
      totalAvailableBeans: 710n
    });
    const combinePlans = jest.fn().mockResolvedValue({
      sourceTokens: [C().BEAN],
      stems: [[1n]],
      amounts: [[510n]],
      availableBeans: [510n],
      totalAvailableBeans: 510n
    });

    jest.spyOn(Contracts, 'get').mockImplementation((addr) => {
      if (addr === C().SILO_HELPERS) return { getWithdrawalPlanExcludingPlan: siloGetPlan };
      if (addr === C().SILO_REDEMPTION_HELPERS) return { getWithdrawalPlan: redemptionGetPlan };
      if (addr === C().TRACTOR_HELPERS) return { combineWithdrawalPlans: combinePlans };
      throw new Error(`Unexpected helper contract: ${addr}`);
    });

    jest.spyOn(TractorSowService, 'decodeBlueprintData').mockImplementation((data) => ({
      version: 'V0',
      target: data === 'v1' ? C().SOW_V1 : C().SOW_REDEMPTION,
      calldata: null
    }));

    const v1Order = {
      blueprintHash: '0x1',
      publisher: pub,
      data: 'v1',
      beanTip: 10n,
      lastExecutableSeason: 100,
      blueprintData: {
        minTemp: 1000n,
        sourceTokenIndices: [0],
        totalAmountToSow: 500n,
        pintoSownCounter: 0n,
        maxGrownStalkPerBdv: 100n,
        canExecuteThisSeason: () => true
      }
    };
    const redemOrder = {
      blueprintHash: '0x2',
      publisher: pub,
      data: 'redem',
      beanTip: 10n,
      lastExecutableSeason: 100,
      blueprintData: {
        minTemp: 2000n,
        sourceTokenIndices: [0],
        totalAmountToSow: 300n,
        pintoSownCounter: 0n,
        maxGrownStalkPerBdv: 100n,
        canExecuteThisSeason: () => true
      }
    };

    const updated = [];
    jest.spyOn(TractorSowService, 'updateOrders').mockImplementation((dtos) => updated.push(...dtos));

    await TractorSowService.periodicUpdate(
      async () => ({ orders: [v1Order, redemOrder] }),
      async () => {},
      71900000,
      new Set([pub.toLowerCase()]),
      false
    );

    expect(siloGetPlan).toHaveBeenCalled();
    expect(redemptionGetPlan).toHaveBeenCalled();
    expect(combinePlans).toHaveBeenCalled();
    expect(v1Order.blueprintData.amountFunded).toBe(500n);
    expect(v1Order.blueprintData.cascadeAmountFunded).toBe(500n);
    // Redemption solo sees 710 - 10 tip = 700, capped to remaining 300
    expect(redemOrder.blueprintData.amountFunded).toBe(300n);
    // Redemption cascade: 710 total - 510 claimed by v1 = 200 available - 10 tip = 190 sowable
    expect(redemOrder.blueprintData.cascadeAmountFunded).toBe(190n);
    expect(updated.length).toBe(2);
  });
});
