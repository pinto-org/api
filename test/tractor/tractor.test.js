const { C } = require('../../src/constants/runtime-constants');
const TractorConstants = require('../../src/constants/tractor');
const AlchemyUtil = require('../../src/datasources/alchemy');
const Contracts = require('../../src/datasources/contracts/contracts');
const Interfaces = require('../../src/datasources/contracts/interfaces');
const SiloEvents = require('../../src/datasources/events/silo-events');
const FilterLogs = require('../../src/datasources/events/filter-logs');
const TractorExecutionDto = require('../../src/repository/dto/tractor/TractorExecutionDto');
const TractorOrderDto = require('../../src/repository/dto/tractor/TractorOrderDto');
const TractorExecutionRepository = require('../../src/repository/postgres/queries/tractor-execution-repository');
const TractorOrderRepository = require('../../src/repository/postgres/queries/tractor-order-repository');
const TractorTask = require('../../src/scheduled/tasks/tractor');
const TaskRangeUtil = require('../../src/scheduled/util/task-range');
const AppMetaService = require('../../src/service/meta-service');
const PriceService = require('../../src/service/price-service');
const TractorSowService = require('../../src/service/tractor/blueprints/sow');
const SnapshotSowService = require('../../src/service/tractor/snapshots/snapshot-sow-service');
const TractorService = require('../../src/service/tractor/tractor-service');

describe('TractorTask', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('Does nothing if uninitialized', async () => {
    jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({
      lastUpdate: null
    });
    const filterLogSpy = jest.spyOn(FilterLogs, 'getBeanstalkEvents');
    const snapshotSpy = jest.spyOn(SnapshotSowService, 'nextSnapshotBlock');
    const taskRangeSpy = jest.spyOn(TaskRangeUtil, 'getUpdateInfo');

    const retval = await TractorTask.update();

    expect(retval).toBe(false);
    expect(filterLogSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(taskRangeSpy).not.toHaveBeenCalled();
  });

  describe('Initialized', () => {
    let requisitionSpy;
    let cancelSpy;
    let tractorSpy;
    let metaSpy;

    beforeEach(() => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({
        lastUpdate: 10
      });
      jest.spyOn(SnapshotSowService, 'nextSnapshotBlock').mockReturnValue(4000);
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 2000,
        updateBlock: 4000,
        isCaughtUp: false,
        meta: null
      });
      jest
        .spyOn(FilterLogs, 'getBeanstalkEvents')
        .mockResolvedValueOnce([{ name: 'Sunrise', args: { season: 24 }, rawLog: { blockNumber: 1000 } }])
        .mockResolvedValueOnce([
          { name: 'PublishRequisition', value: 1 },
          { name: 'CancelBlueprint', value: 2 },
          { name: 'Tractor', value: 3 },
          { name: 'Tractor', value: 4 }
        ]);
      jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue([{ account: '0xabcd' }]);
      jest.spyOn(SnapshotSowService, 'takeSnapshot').mockImplementation(() => {});
      requisitionSpy = jest.spyOn(TractorTask, 'handlePublishRequsition').mockImplementation(() => {});
      cancelSpy = jest.spyOn(TractorTask, 'handleCancelBlueprint').mockImplementation(() => {});
      tractorSpy = jest.spyOn(TractorTask, 'handleTractor').mockImplementation(() => {});
      metaSpy = jest.spyOn(AppMetaService, 'setLastTractorUpdate').mockImplementation(() => {});
    });

    test('Passes events to correct handlers', async () => {
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});

      const retval = await TractorTask.update();

      expect(retval).toBe(5);
      expect(requisitionSpy).toHaveBeenCalledWith(expect.objectContaining({ value: 1 }));
      expect(cancelSpy).toHaveBeenCalledWith(expect.objectContaining({ value: 2 }));
      expect(tractorSpy).toHaveBeenCalledWith(expect.objectContaining({ value: 3 }));
      expect(tractorSpy).toHaveBeenCalledWith(expect.objectContaining({ value: 4 }));
      expect(metaSpy).toHaveBeenCalledWith(4000);
    });

    test('Invokes periodic update on each blueprint', async () => {
      const blueprintSpy = {
        periodicUpdate: jest.fn().mockImplementation(() => {})
      };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ a: blueprintSpy });

      await TractorTask.update();

      expect(TractorTask.isCaughtUp()).toBe(false);
      expect(blueprintSpy.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        4000,
        new Set(['0xabcd']),
        false
      );
    });

    test('Periodic update is forceful when coincides with the sunrise block', async () => {
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 500,
        updateBlock: 1000,
        isCaughtUp: false,
        meta: null
      });
      jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue([{ account: '0xabcd' }]);
      const blueprintSpy = {
        periodicUpdate: jest.fn().mockImplementation(() => {})
      };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ a: blueprintSpy });

      await TractorTask.update();

      expect(blueprintSpy.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        1000,
        new Set(['0xabcd']),
        true
      );
    });

    test('Task can catch up', async () => {
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 500,
        updateBlock: 1000,
        isCaughtUp: true,
        meta: null
      });
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});

      await TractorTask.update();

      expect(TractorTask.isCaughtUp()).toBe(true);
    });

    test('Includes newly published and cancelled order publishers in periodicUpdate siloUpdateAccounts', async () => {
      jest.restoreAllMocks();
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 10 });
      jest.spyOn(SnapshotSowService, 'nextSnapshotBlock').mockReturnValue(4000);
      jest.spyOn(SnapshotSowService, 'takeSnapshot').mockImplementation(() => {});
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 2000,
        updateBlock: 4000,
        isCaughtUp: true,
        meta: null
      });
      jest
        .spyOn(FilterLogs, 'getBeanstalkEvents')
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            name: 'PublishRequisition',
            args: { requisition: { blueprint: { publisher: '0xAAAA' } } }
          },
          {
            name: 'CancelBlueprint',
            args: { blueprintHash: '0x99' }
          }
        ]);
      jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue([]);
      jest.spyOn(TractorTask, 'handlePublishRequsition').mockResolvedValue();
      jest.spyOn(TractorTask, 'handleCancelBlueprint').mockResolvedValue({ publisher: '0xBBBB' });
      jest.spyOn(AppMetaService, 'setLastTractorUpdate').mockResolvedValue();
      const blueprintSpy = { periodicUpdate: jest.fn().mockResolvedValue() };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ a: blueprintSpy });

      await TractorTask.update();

      expect(blueprintSpy.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        4000,
        new Set(['0xaaaa', '0xbbbb']),
        false
      );
    });
  });

  describe('PublishRequisition', () => {
    test('Unknown blueprint requisition', async () => {
      const event = {
        args: { requisition: { blueprint: { data: 123 } } }
      };
      jest.spyOn(TractorOrderDto, 'fromRequisitionEvt').mockResolvedValue('dto');
      const upsertSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue(['model']);
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});

      await TractorTask.handlePublishRequsition(event);

      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpy).toHaveBeenCalledWith(['dto']);
    });

    test('Known blueprint requisition', async () => {
      const event = {
        args: { requisition: { blueprint: { data: 'blueprintData' } } }
      };
      let capturedArgs;
      const blueprintSpy = {
        orderType: 'testOrder',
        tryAddRequisition: jest.fn().mockImplementation((...args) => {
          capturedArgs = JSON.parse(JSON.stringify(args));
          return 5n;
        })
      };
      jest.spyOn(TractorOrderDto, 'fromRequisitionEvt').mockResolvedValue('dto');
      const upsertSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([{ model: true }]);
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ a: blueprintSpy });

      await TractorTask.handlePublishRequsition(event);

      expect(capturedArgs).toEqual([{ model: true }, 'blueprintData']);
      expect(upsertSpy).toHaveBeenCalledTimes(2);
      expect(upsertSpy).toHaveBeenCalledWith(['dto']);
      expect(upsertSpy).toHaveBeenCalledWith([{ model: true, orderType: 'testOrder', beanTip: 5n }]);
    });

    test('Known blueprint requisition with zero tip still records orderType', async () => {
      const event = {
        args: { requisition: { blueprint: { data: 'blueprintData' } } }
      };
      const blueprintSpy = {
        orderType: 'SOW',
        tryAddRequisition: jest.fn().mockResolvedValue(0n)
      };
      jest.spyOn(TractorOrderDto, 'fromRequisitionEvt').mockResolvedValue('dto');
      const upsertSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([{ model: true }]);
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ a: blueprintSpy });

      await TractorTask.handlePublishRequsition(event);

      expect(upsertSpy).toHaveBeenCalledTimes(2);
      expect(upsertSpy).toHaveBeenCalledWith([{ model: true, orderType: 'SOW', beanTip: 0n }]);
    });

    test('Skips overwriting already-indexed known order on replay', async () => {
      const event = {
        args: { requisition: { blueprintHash: '0xexisting', blueprint: { data: 'blueprintData' } } }
      };
      jest.spyOn(TractorOrderRepository, 'findByBlueprintHash').mockResolvedValue({
        blueprintHash: '0xexisting',
        orderType: 'SOW'
      });
      const upsertSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([]);
      const tryAddSpy = jest.fn();
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ a: { tryAddRequisition: tryAddSpy } });

      await TractorTask.handlePublishRequsition(event);

      expect(upsertSpy).not.toHaveBeenCalled();
      expect(tryAddSpy).not.toHaveBeenCalled();
    });
  });

  describe('_tractorEventContracts', () => {
    test('Parses OperatorReward from new TractorHelpers and order-complete events from new blueprints', async () => {
      jest.spyOn(Contracts, 'get').mockImplementation((addr) => ({
        address: addr,
        interface: Interfaces.get(addr)
      }));
      jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({
        address: C().BEANSTALK,
        interface: Interfaces.getBeanstalk()
      });

      const iHelpers = Interfaces.get(C().TRACTOR_HELPERS);
      const rewardLog = iHelpers.encodeEventLog(iHelpers.getEvent('OperatorReward'), [
        0,
        '0x9c695f16975b57f730727F30f399d110cFc71f10',
        '0x59DfEc49b7291c64C8bDa09635666fd2628cD7D4',
        C().BEAN,
        10000000n
      ]);
      const iSow = Interfaces.get(C().SOW_V1);
      const sowCompleteLog = iSow.encodeEventLog(iSow.getEvent('SowOrderComplete'), [
        '0x' + '11'.repeat(32),
        '0x9c695f16975b57f730727F30f399d110cFc71f10',
        1000000n,
        5000000n
      ]);
      const iConvert = Interfaces.get(C().CONVERT_UP_V1);
      const convertCompleteLog = iConvert.encodeEventLog(iConvert.getEvent('ConvertUpOrderComplete'), [
        '0x' + '22'.repeat(32),
        '0x9c695f16975b57f730727F30f399d110cFc71f10',
        2000000n,
        0n
      ]);

      const receipt = {
        logs: [
          { address: C().TRACTOR_HELPERS, topics: rewardLog.topics, data: rewardLog.data, index: 1 },
          { address: C().SOW_V1, topics: sowCompleteLog.topics, data: sowCompleteLog.data, index: 2 },
          { address: C().SOW_REDEMPTION, topics: sowCompleteLog.topics, data: sowCompleteLog.data, index: 3 },
          { address: C().SOW_REFERRAL_V1, topics: sowCompleteLog.topics, data: sowCompleteLog.data, index: 4 },
          { address: C().CONVERT_UP_V1, topics: convertCompleteLog.topics, data: convertCompleteLog.data, index: 5 }
        ]
      };

      const parsed = await TractorTask._getTractorTransactionEvents(receipt);
      expect(parsed.map((e) => e.name)).toEqual([
        'OperatorReward',
        'SowOrderComplete',
        'SowOrderComplete',
        'SowOrderComplete',
        'ConvertUpOrderComplete'
      ]);
      expect(BigInt(parsed[0].args.amount)).toBe(10000000n);
    });
  });

  describe('Tractor', () => {
    const events = [
      { name: 'TractorExecutionBegan', args: { gasleft: 5000, blueprintHash: 123, nonce: 5 }, rawLog: { index: 0 } },
      { name: 'Sow', rawLog: { index: 5 } },
      { name: 'Tractor', args: { gasleft: 4750, blueprintHash: 123, nonce: 5 }, rawLog: { index: 100 } }
    ];
    let executionDtoSpy;
    let executionDbSpy;
    let constSpy;

    beforeEach(() => {
      jest.spyOn(AlchemyUtil, 'providerForChain').mockReturnValue({
        getTransactionReceipt: jest.fn().mockResolvedValue('receipt')
      });
      jest.spyOn(Contracts, 'get').mockImplementation(() => {});
      jest.spyOn(FilterLogs, 'getTransactionEvents').mockResolvedValue(events);
      jest.spyOn(PriceService, 'getTokenPrice').mockResolvedValue({ usdPrice: 1500 });

      executionDtoSpy = jest.spyOn(TractorExecutionDto, 'fromTractorEvtContext').mockResolvedValue('dto');
      constSpy = jest.spyOn(TractorConstants, 'knownBlueprints');
    });

    test('Unknown blueprint', async () => {
      jest.spyOn(TractorService, 'getOrders').mockResolvedValue({ orders: [{ orderType: null }] });
      executionDbSpy = jest.spyOn(TractorService, 'updateExecutions').mockResolvedValueOnce(['inserted']);

      await TractorTask.handleTractor(events[2]);

      expect(executionDtoSpy).toHaveBeenCalledWith({
        tractorEvent: events[2],
        receipt: 'receipt',
        gasUsed: 120250,
        ethPriceUsd: 1500
      });
      expect(executionDbSpy).toHaveBeenCalledWith(['dto']);
      expect(constSpy).not.toHaveBeenCalled();
    });

    test('Known blueprint', async () => {
      jest
        .spyOn(TractorService, 'getOrders')
        .mockResolvedValue({ orders: [{ orderType: 'SOW', blueprintData: 'blueprintData' }] });
      const sowExeSpy = jest.spyOn(TractorSowService, 'orderExecuted').mockResolvedValue(1.25);
      const insertedDto = {};
      executionDbSpy = jest
        .spyOn(TractorService, 'updateExecutions')
        .mockResolvedValueOnce([insertedDto])
        .mockResolvedValueOnce(['updated']);

      await TractorTask.handleTractor(events[2]);

      expect(executionDtoSpy).toHaveBeenCalledWith({
        tractorEvent: events[2],
        receipt: 'receipt',
        gasUsed: 120250,
        ethPriceUsd: 1500
      });
      expect(executionDbSpy).toHaveBeenCalledWith(['dto']);
      expect(constSpy).toHaveBeenCalled();
      expect(sowExeSpy).toHaveBeenCalledWith(expect.anything(), insertedDto, [events[1]]);
      expect(executionDbSpy).toHaveBeenNthCalledWith(2, [insertedDto]);
      expect(insertedDto.tipUsd).toBe(1.25);
    });

    test('Reuses existing execution id and preserves tipUsd on replay without duplicating blueprint execution update', async () => {
      jest
        .spyOn(TractorService, 'getOrders')
        .mockResolvedValue({ orders: [{ orderType: 'SOW', blueprintData: 'blueprintData' }] });
      jest
        .spyOn(TractorExecutionRepository, 'findByBlueprintHashAndNonce')
        .mockResolvedValue({ id: 77, tipUsd: 2.5 });
      const dto = { blueprintHash: 123, nonce: 5n, tipUsd: null };
      executionDtoSpy.mockResolvedValue(dto);
      executionDbSpy = jest.spyOn(TractorService, 'updateExecutions').mockResolvedValue([{ id: 77, tipUsd: 2.5 }]);
      jest.spyOn(TractorSowService, 'getExecutions').mockResolvedValue([{ id: 77 }]);
      const sowExeSpy = jest.spyOn(TractorSowService, 'orderExecuted').mockResolvedValue(1.25);

      await TractorTask.handleTractor(events[2]);

      expect(dto.id).toBe(77);
      expect(dto.tipUsd).toBe(2.5);
      expect(executionDbSpy).toHaveBeenCalledTimes(1);
      expect(sowExeSpy).not.toHaveBeenCalled();
    });

    test('Groups same-transaction events for shared receipt and WETH price', async () => {
      const receiptSpy = jest.fn().mockResolvedValue('receipt');
      jest.spyOn(AlchemyUtil, 'providerForChain').mockReturnValue({
        getTransactionReceipt: receiptSpy
      });
      const priceSpy = jest.spyOn(PriceService, 'getTokenPrice').mockResolvedValue({ usdPrice: 1500 });
      const parsedEvents = [
        {
          name: 'TractorExecutionBegan',
          args: { gasleft: 5000, blueprintHash: 123, nonce: 5 },
          rawLog: { index: 0 }
        },
        { name: 'Tractor', args: { gasleft: 4750, blueprintHash: 123, nonce: 5 }, rawLog: { index: 100 } },
        {
          name: 'TractorExecutionBegan',
          args: { gasleft: 7000, blueprintHash: 456, nonce: 6 },
          rawLog: { index: 101 }
        },
        { name: 'Tractor', args: { gasleft: 6500, blueprintHash: 456, nonce: 6 }, rawLog: { index: 200 } }
      ];
      const parseSpy = jest.spyOn(TractorTask, '_getTractorTransactionEvents').mockResolvedValue(parsedEvents);
      const handleSpy = jest.spyOn(TractorTask, 'handleTractor').mockResolvedValue();
      const groupedEvents = [
        {
          name: 'Tractor',
          args: { gasleft: 4750, blueprintHash: 123, nonce: 5 },
          rawLog: { transactionHash: '0xtx', blockNumber: 1000, index: 100 }
        },
        {
          name: 'Tractor',
          args: { gasleft: 6500, blueprintHash: 456, nonce: 6 },
          rawLog: { transactionHash: '0xtx', blockNumber: 1000, index: 200 }
        }
      ];

      await TractorTask.processTractorEventsConcurrently(groupedEvents);

      expect(receiptSpy).toHaveBeenCalledTimes(1);
      expect(receiptSpy).toHaveBeenCalledWith('0xtx');
      expect(priceSpy).toHaveBeenCalledTimes(1);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(handleSpy).toHaveBeenCalledTimes(2);
      expect(handleSpy).toHaveBeenNthCalledWith(1, groupedEvents[0], {
        receipt: 'receipt',
        txnEvents: parsedEvents,
        ethPriceUsd: 1500
      });
      expect(handleSpy).toHaveBeenNthCalledWith(2, groupedEvents[1], {
        receipt: 'receipt',
        txnEvents: parsedEvents,
        ethPriceUsd: 1500
      });
    });
  });

  describe('backfillUnknownOrders', () => {
    test('Backfills previously unknown orders and replays existing executions in nonce order without duplicating', async () => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 71900000 });
      const unknownOrder = {
        blueprintHash: '0xhash1',
        orderType: null,
        publisher: '0xPub1',
        data: 'raw-data',
        cancelled: false
      };
      jest.spyOn(TractorService, 'getOrders').mockResolvedValue({ orders: [unknownOrder] });
      const updateOrdersSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([unknownOrder]);
      const exec1 = { id: 10, blueprintHash: '0xhash1', nonce: 1n, executedTxn: '0xtx1' };
      const exec0 = { id: 9, blueprintHash: '0xhash1', nonce: 0n, executedTxn: '0xtx0' };
      jest
        .spyOn(TractorExecutionRepository, 'findAllWithOptions')
        .mockResolvedValue({ executions: [exec1, exec0], total: 2 });
      const updateExecSpy = jest.spyOn(TractorService, 'updateExecutions').mockResolvedValue([]);
      jest.spyOn(AlchemyUtil, 'providerForChain').mockReturnValue({
        getTransactionReceipt: jest.fn().mockResolvedValue('receipt')
      });
      jest.spyOn(TractorTask, '_getTractorTransactionEvents').mockImplementation(async () => [
        { name: 'TractorExecutionBegan', args: { blueprintHash: '0xhash1', nonce: 0 }, rawLog: { index: 1 } },
        { name: 'Sow', rawLog: { index: 2 } },
        { name: 'Tractor', args: { blueprintHash: '0xhash1', nonce: 0 }, rawLog: { index: 3 } },
        { name: 'TractorExecutionBegan', args: { blueprintHash: '0xhash1', nonce: 1 }, rawLog: { index: 4 } },
        { name: 'Sow', rawLog: { index: 5 } },
        { name: 'Tractor', args: { blueprintHash: '0xhash1', nonce: 1 }, rawLog: { index: 6 } }
      ]);

      const replayNonces = [];
      const mockBlueprint = {
        orderType: 'SOW',
        tryAddRequisition: jest.fn().mockResolvedValue(6000000n),
        getOrder: jest.fn().mockResolvedValue({ blueprintHash: '0xhash1' }),
        getExecutions: jest.fn().mockResolvedValue([]),
        orderExecuted: jest.fn().mockImplementation(async (_bo, ex) => {
          replayNonces.push(Number(ex.nonce));
          return 0.5;
        }),
        orderCancelled: jest.fn(),
        periodicUpdate: jest.fn().mockResolvedValue()
      };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ SOW: mockBlueprint });

      const result = await TractorTask.backfillUnknownOrders();

      expect(result).toEqual({ updatedOrders: 1, updatedExecutions: 2 });
      expect(replayNonces).toEqual([0, 1]);
      expect(updateOrdersSpy).toHaveBeenCalledWith([
        expect.objectContaining({ blueprintHash: '0xhash1', orderType: 'SOW', beanTip: 6000000n })
      ]);
      expect(updateExecSpy).toHaveBeenCalledTimes(2);
      expect(mockBlueprint.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        71900000,
        new Set(['0xpub1']),
        false
      );
    });
  });
});
