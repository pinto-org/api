const { C } = require('../../src/constants/runtime-constants');
const AlchemyUtil = require('../../src/datasources/alchemy');
const Contracts = require('../../src/datasources/contracts/contracts');
const BeanstalkPrice = require('../../src/datasources/contracts/upgradeable/beanstalk-price');
const ConvertUpOrderDto = require('../../src/repository/dto/tractor/ConvertUpOrderDto');
const TractorConvertUpService = require('../../src/service/tractor/blueprints/convert-up');

describe('TractorConvertUpService', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('Creates additional order data for matching requisition', async () => {
    jest
      .spyOn(TractorConvertUpService, 'decodeBlueprintData')
      .mockReturnValue({ version: 'V0', calldata: { args: { params: { opParams: { operatorTipAmount: 456n } } } } });
    jest.spyOn(ConvertUpOrderDto, 'fromBlueprintCalldata').mockReturnValue('dto');
    const upsertSpy = jest.spyOn(TractorConvertUpService, 'updateOrders').mockImplementation(() => {});

    const result = await TractorConvertUpService.tryAddRequisition({ blueprintHash: 123 }, 'data');

    expect(result).toBe(456n);
    expect(upsertSpy).toHaveBeenCalledWith(['dto']);
  });

  test('Clamps beansLeftToConvert to zero and respects ConvertUpOrderComplete beansUnfulfilled', async () => {
    jest.spyOn(AlchemyUtil, 'providerForChain').mockReturnValue({
      getBlock: jest.fn().mockResolvedValue({ timestamp: 1700000000 })
    });

    const dto = new ConvertUpOrderDto('db', {
      blueprintHash: '0x1',
      lastExecutedTimestamp: 0,
      beansLeftToConvert: 100n,
      orderComplete: false,
      amountFunded: 100n,
      cascadeAmountFunded: 100n,
      sourceTokenIndices: '2',
      totalBeanAmountToConvert: 100n,
      minBeansConvertPerExecution: 10n,
      maxBeansConvertPerExecution: 100n,
      capAmountToBonusCapacity: false,
      minTimeBetweenConverts: 0n,
      minConvertBonusCapacity: 0n,
      maxGrownStalkPerBdv: 100n,
      grownStalkPerBdvBonusBid: 0n,
      maxPriceToConvertUp: 1000000n,
      minPriceToConvertUp: 0n,
      seedDifference: 0n,
      maxGrownStalkPerBdvPenalty: 0n,
      slippageRatio: 0n,
      lowStalkDeposits: 'USE'
    });

    await dto.updateFieldsUponExecution([
      { name: 'Convert', args: { toAmount: 101n }, rawLog: { blockNumber: 500 } }
    ]);
    expect(dto.beansLeftToConvert).toBe(0n);

    dto.beansLeftToConvert = 100n;
    await dto.updateFieldsUponExecution([
      { name: 'Convert', args: { toAmount: 95n }, rawLog: { blockNumber: 501 } },
      { name: 'ConvertUpOrderComplete', args: { beansUnfulfilled: 5n }, rawLog: { blockNumber: 501 } }
    ]);
    expect(dto.beansLeftToConvert).toBe(5n);
    expect(dto.orderComplete).toBe(true);
    expect(dto.amountFunded).toBe(0n);
  });

  test('Routes periodicUpdate to new SILO_HELPERS for CONVERT_UP_V1', async () => {
    const pub = '0x9c695f16975b57f730727F30f399d110cFc71f10';
    jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({
      season: jest.fn().mockResolvedValue(100),
      getConvertStalkPerBdvBonusAndMaximumCapacity: jest.fn().mockResolvedValue([10n, 1000n])
    });
    jest.spyOn(BeanstalkPrice, 'make').mockReturnValue({
      priceReservesCurrent: jest.fn().mockResolvedValue({ price: 950000n })
    });

    const newSiloPlan = jest.fn().mockResolvedValue({ totalAvailableBeans: 210n });
    jest.spyOn(Contracts, 'get').mockImplementation((addr) => {
      if (addr === C().SILO_HELPERS) return { getWithdrawalPlanExcludingPlan: newSiloPlan };
      if (addr === C().TRACTOR_HELPERS) return { combineWithdrawalPlans: jest.fn() };
      throw new Error(`Unexpected helper: ${addr}`);
    });
    jest.spyOn(TractorConvertUpService, 'decodeBlueprintData').mockReturnValue({
      version: 'V0',
      target: C().CONVERT_UP_V1,
      calldata: null
    });

    const order = {
      blueprintHash: '0xcu1',
      publisher: pub,
      data: 'cu-v1',
      beanTip: 10n,
      lastExecutableSeason: 100,
      blueprintData: {
        sourceTokenIndices: [2],
        beansLeftToConvert: 200n,
        maxGrownStalkPerBdv: 100n,
        lowStalkDeposits: 'USE',
        seedDifference: 0n,
        canExecuteThisSeason: () => true
      }
    };
    jest.spyOn(TractorConvertUpService, 'updateOrders').mockImplementation(() => {});

    await TractorConvertUpService.periodicUpdate(
      async () => ({ orders: [order] }),
      async () => {},
      71900000,
      new Set([pub.toLowerCase()]),
      false
    );

    expect(newSiloPlan).toHaveBeenCalledTimes(1);
    expect(order.blueprintData.amountFunded).toBe(200n);
    expect(order.blueprintData.cascadeAmountFunded).toBe(200n);
  });
});
