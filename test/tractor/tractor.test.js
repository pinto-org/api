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
const Discord = require('../../src/utils/discord');

describe('TractorTask', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    TractorTask._unknownOrderBackfillDone = false;
    TractorTask._unknownOrderBackfillAttempts = 0;
    TractorTask._pendingBackfillPublishers = new Set();
    TractorTask._isCaughtUp = false;
    delete Discord.sendWebhookMessage;
  });

  test('Does nothing if uninitialized', async () => {
    jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({
      lastUpdate: null
    });
    const backfillSpy = jest.spyOn(TractorTask, 'backfillUnknownOrders');
    const filterLogSpy = jest.spyOn(FilterLogs, 'getBeanstalkEvents');
    const snapshotSpy = jest.spyOn(SnapshotSowService, 'nextSnapshotBlock');
    const taskRangeSpy = jest.spyOn(TaskRangeUtil, 'getUpdateInfo');

    const retval = await TractorTask.update();

    expect(retval).toBe(false);
    expect(backfillSpy).not.toHaveBeenCalled();
    expect(TractorTask._unknownOrderBackfillDone).toBe(false);
    expect(filterLogSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(taskRangeSpy).not.toHaveBeenCalled();
  });

  describe('Initialized', () => {
    let backfillSpy;
    let requisitionSpy;
    let cancelSpy;
    let tractorSpy;
    let metaSpy;

    beforeEach(() => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({
        lastUpdate: 10
      });
      backfillSpy = jest
        .spyOn(TractorTask, 'backfillUnknownOrders')
        .mockResolvedValue({ updatedOrders: 0, updatedExecutions: 0, failedOrders: 0 });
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

    test.each([
      [110, 110, true],
      [20010, 10010, false]
    ])('Bounds the Sunrise and order queries at head %i', async (head, end, caughtUp) => {
      TaskRangeUtil.getUpdateInfo.mockRestore();
      const getBlock = jest.fn().mockResolvedValue({ number: head });
      AlchemyUtil.providerForChain.mockReturnValue({ getBlock });
      SnapshotSowService.nextSnapshotBlock.mockReturnValue(Number.MAX_SAFE_INTEGER);
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});
      const logs = FilterLogs.getBeanstalkEvents.mockReset().mockResolvedValue([]);

      await TractorTask.update();

      expect(getBlock).toHaveBeenCalledTimes(1);
      expect(logs).toHaveBeenNthCalledWith(1, ['Sunrise'], { fromBlock: 11, toBlock: end });
      expect(logs).toHaveBeenNthCalledWith(2, expect.arrayContaining(['Tractor']), { fromBlock: 11, toBlock: end });
      expect(metaSpy).toHaveBeenCalledWith(end);
      expect(TractorTask.isCaughtUp()).toBe(caughtUp);
    });

    test.each([10, 9])('Skips log queries when the head %i is at or behind the cursor', async (head) => {
      TaskRangeUtil.getUpdateInfo.mockRestore();
      AlchemyUtil.providerForChain.mockReturnValue({ getBlock: jest.fn().mockResolvedValue({ number: head }) });

      expect(await TractorTask.update()).toBe(false);
      expect(FilterLogs.getBeanstalkEvents).not.toHaveBeenCalled();
      expect(SiloEvents.getSiloDepositEvents).not.toHaveBeenCalled();
      expect(metaSpy).not.toHaveBeenCalled();
    });

    test('Stops at the first snapshot and keeps the remaining blocks queued', async () => {
      TaskRangeUtil.getUpdateInfo.mockResolvedValue({ lastUpdate: 10, updateBlock: 1500, isCaughtUp: true });
      SnapshotSowService.nextSnapshotBlock.mockReturnValue(1000);
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});

      await TractorTask.update();

      expect(SnapshotSowService.nextSnapshotBlock).toHaveBeenCalledWith(10, 1000);
      expect(SnapshotSowService.takeSnapshot).toHaveBeenCalledWith(1000);
      expect(metaSpy).toHaveBeenCalledWith(1000);
      expect(TractorTask.isCaughtUp()).toBe(false);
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
      jest
        .spyOn(TractorTask, 'backfillUnknownOrders')
        .mockResolvedValue({ updatedOrders: 0, updatedExecutions: 0, failedOrders: 0 });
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

    test('Runs unknown-order backfill once on first update and skips on subsequent updates', async () => {
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});
      jest
        .spyOn(FilterLogs, 'getBeanstalkEvents')
        .mockReset()
        .mockResolvedValue([]);

      await TractorTask.update();
      await TractorTask.update();

      expect(backfillSpy).toHaveBeenCalledTimes(1);
      expect(backfillSpy).toHaveBeenCalledWith({ lastUpdate: 10 }, TractorTask._pendingBackfillPublishers, {
        skipPeriodicUpdate: true
      });
      expect(TractorTask._unknownOrderBackfillDone).toBe(true);
    });

    test('Runs unknown-order backfill even when already caught up with no new blocks and marks task caught up', async () => {
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 4000,
        updateBlock: 4000,
        isCaughtUp: true,
        meta: null
      });

      const retval = await TractorTask.update();

      expect(retval).toBe(false);
      expect(TractorTask.isCaughtUp()).toBe(true);
      expect(backfillSpy).toHaveBeenCalledTimes(1);
      expect(backfillSpy).toHaveBeenCalledWith({ lastUpdate: 10 }, TractorTask._pendingBackfillPublishers, {
        skipPeriodicUpdate: true
      });
      expect(TractorTask._unknownOrderBackfillDone).toBe(true);
    });

    test('Continues live indexing when backfill fails even if Discord alert hangs, and stops retrying after max attempts', async () => {
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});
      jest.spyOn(FilterLogs, 'getBeanstalkEvents').mockReset().mockResolvedValue([]);
      Discord.sendWebhookMessage = jest.fn(() => new Promise(() => {})); // Never settles
      backfillSpy.mockRejectedValue(new Error('persistent backfill error'));

      for (let i = 0; i < 4; i++) {
        const retval = await TractorTask.update();
        expect(retval).toBe(0);
      }

      expect(metaSpy).toHaveBeenCalledTimes(4);
      expect(backfillSpy).toHaveBeenCalledTimes(3);
      expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(3);
      expect(TractorTask._unknownOrderBackfillDone).toBe(true);
    });

    test('Retries backfill on next update when partial order failures occur and marks done once clean', async () => {
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({});
      jest.spyOn(FilterLogs, 'getBeanstalkEvents').mockReset().mockResolvedValue([]);
      backfillSpy
        .mockResolvedValueOnce({ updatedOrders: 2, updatedExecutions: 3, failedOrders: 1 })
        .mockResolvedValueOnce({ updatedOrders: 1, updatedExecutions: 1, failedOrders: 0 });

      await TractorTask.update();
      expect(TractorTask._unknownOrderBackfillDone).toBe(false);
      expect(metaSpy).toHaveBeenCalledTimes(1);

      await TractorTask.update();
      expect(TractorTask._unknownOrderBackfillDone).toBe(true);
      expect(backfillSpy).toHaveBeenCalledTimes(2);

      await TractorTask.update();
      expect(backfillSpy).toHaveBeenCalledTimes(2);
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
    const makeOrderRow = (overrides = {}) => ({
      blueprintHash: '0xhash1',
      orderType: null,
      publisher: '0xPub1',
      data: 'raw-data',
      operatorPasteInstrs: '',
      maxNonce: 10n,
      startTime: new Date(0),
      endTime: new Date(0),
      signature: '0xsig',
      publishedTimestamp: new Date(0),
      publishedBlock: 71800000,
      beanTip: null,
      cancelled: false,
      lastExecutableSeason: null,
      ...overrides
    });

    test('Backfills previously unknown orders and replays existing executions in nonce order without duplicating', async () => {
      const getMetaSpy = jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 71900005 });
      const unknownOrderRow = makeOrderRow();
      jest.spyOn(TractorOrderRepository, 'findAllWithOptions').mockResolvedValue({ orders: [unknownOrderRow], total: 1 });
      const lockSpy = jest.spyOn(TractorOrderRepository, 'findByBlueprintHash').mockResolvedValue(unknownOrderRow);
      const updateOrdersSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([unknownOrderRow]);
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
        decodeBlueprintData: jest.fn().mockReturnValue({ version: 'V0', target: '0x1', calldata: {} }),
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

      const result = await TractorTask.backfillUnknownOrders({ lastUpdate: 71900000 });

      expect(getMetaSpy).toHaveBeenCalledTimes(1);
      expect(lockSpy).toHaveBeenCalledWith('0xhash1', { lock: true, skipLocked: true });
      expect(result).toEqual({ updatedOrders: 1, updatedExecutions: 2, failedOrders: 0 });
      expect(replayNonces).toEqual([0, 1]);
      expect(updateOrdersSpy).toHaveBeenCalledWith([
        expect.objectContaining({ blueprintHash: '0xhash1', orderType: 'SOW', beanTip: 6000000n })
      ]);
      expect(updateExecSpy).toHaveBeenCalledTimes(2);
      // Uses fresh post-lock meta height (71900005) rather than potentially stale pre-backfill height (71900000)
      expect(mockBlueprint.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        71900005,
        new Set(['0xpub1']),
        false
      );
    });

    test('Isolates decode and replay failures, skips locked or already-backfilled orders, and rebuilds state on replay', async () => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 71900000 });
      const malformedOrder = makeOrderRow({ blueprintHash: '0xmalformed', data: 'throws-on-decode' });
      const badOrder = makeOrderRow({ blueprintHash: '0xbad', publisher: '0xBadPub' });
      const lockedOrder = makeOrderRow({ blueprintHash: '0xlocked', publisher: '0xLockedPub' });
      const racedOrder = makeOrderRow({ blueprintHash: '0xraced', publisher: '0xRacedPub' });
      const goodCancelledOrder = makeOrderRow({
        blueprintHash: '0xgood',
        publisher: '0xGoodPub',
        cancelled: true
      });
      const customOrder = makeOrderRow({ blueprintHash: '0xcustom', data: 'unmatched' });

      jest.spyOn(TractorOrderRepository, 'findAllWithOptions').mockResolvedValue({
        orders: [malformedOrder, badOrder, lockedOrder, racedOrder, goodCancelledOrder, customOrder],
        total: 6
      });
      jest.spyOn(TractorOrderRepository, 'findByBlueprintHash').mockImplementation(async (hash) => {
        if (hash === '0xlocked') {
          return null; // Simulates FOR UPDATE SKIP LOCKED skipping a row locked by another process
        }
        if (hash === '0xraced') {
          return { ...racedOrder, orderType: 'SOW' };
        }
        return [badOrder, goodCancelledOrder].find((o) => o.blueprintHash === hash) ?? null;
      });
      jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([]);
      jest.spyOn(TractorService, 'updateExecutions').mockResolvedValue([]);
      jest.spyOn(TractorExecutionRepository, 'findAllWithOptions').mockImplementation(async ({ criteriaList }) => {
        const hash = criteriaList[0].blueprintHash;
        if (hash === '0xbad') {
          return { executions: [{ id: 1, blueprintHash: '0xbad', nonce: 0n, executedTxn: '0xbadtx' }], total: 1 };
        }
        if (hash === '0xgood') {
          return { executions: [{ id: 2, blueprintHash: '0xgood', nonce: 0n, executedTxn: '0xgoodtx' }], total: 1 };
        }
        return { executions: [], total: 0 };
      });
      const receiptSpy = jest.fn().mockImplementation(async (tx) => tx);
      jest.spyOn(AlchemyUtil, 'providerForChain').mockReturnValue({
        getTransactionReceipt: receiptSpy
      });
      jest.spyOn(TractorTask, '_getTractorTransactionEvents').mockImplementation(async (tx) => {
        if (tx === '0xgoodtx') {
          return [
            { name: 'TractorExecutionBegan', args: { blueprintHash: '0xgood', nonce: 0 }, rawLog: { index: 1 } },
            { name: 'Sow', rawLog: { index: 2 } },
            { name: 'Tractor', args: { blueprintHash: '0xgood', nonce: 0 }, rawLog: { index: 3 } }
          ];
        }
        return []; // Missing bounds for 0xbad
      });

      const goodBlueprintOrder = { blueprintHash: '0xgood', pintoSownCounter: 0n, orderComplete: false };
      const mockBlueprint = {
        orderType: 'SOW',
        decodeBlueprintData: jest.fn((data) => {
          if (data === 'throws-on-decode') {
            throw new Error('malformed ABI');
          }
          return data === 'unmatched' ? { version: 'UNKNOWN', target: null, calldata: null } : { calldata: {} };
        }),
        tryAddRequisition: jest.fn().mockResolvedValue(1000000n),
        getOrder: jest.fn().mockImplementation(async (hash) =>
          hash === '0xgood' ? goodBlueprintOrder : { blueprintHash: hash }
        ),
        orderExecuted: jest.fn().mockImplementation(async (bo) => {
          bo.pintoSownCounter += 100n;
          bo.orderComplete = true;
          return 0.25;
        }),
        orderCancelled: jest.fn().mockResolvedValue(),
        periodicUpdate: jest.fn().mockResolvedValue()
      };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ SOW: mockBlueprint });

      const result = await TractorTask.backfillUnknownOrders({ lastUpdate: 71900000 });

      // 0xmalformed (decode error) + 0xbad (missing bounds) + 0xlocked (skipLocked) = 3 failed/retryable
      expect(result).toEqual({ updatedOrders: 1, updatedExecutions: 1, failedOrders: 3 });
      // customOrder + malformedOrder skipped before tryAddRequisition, lockedOrder + racedOrder skipped after lock check
      expect(mockBlueprint.tryAddRequisition).toHaveBeenCalledTimes(2);
      expect(goodBlueprintOrder).toEqual({ blueprintHash: '0xgood', pintoSownCounter: 100n, orderComplete: true });
      expect(mockBlueprint.orderCancelled).toHaveBeenCalledTimes(1);
      expect(mockBlueprint.orderCancelled).toHaveBeenCalledWith(
        expect.objectContaining({ blueprintHash: '0xgood', cancelled: true })
      );
      expect(mockBlueprint.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        71900000,
        new Set(['0xgoodpub']),
        false
      );
    });

    test('Refreshes pending backfill publishers on caught-up startup and retains them if advisory lock is contended', async () => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 71900005 });
      jest.spyOn(SnapshotSowService, 'nextSnapshotBlock').mockReturnValue(71901000);
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 71900005,
        updateBlock: 71900005,
        isCaughtUp: true,
        meta: null
      });
      jest.spyOn(FilterLogs, 'getBeanstalkEvents').mockResolvedValue([]);
      jest.spyOn(TractorTask, 'backfillUnknownOrders').mockImplementationOnce(async (_meta, pending) => {
        pending.add('0xpub1');
        return { updatedOrders: 1, updatedExecutions: 0, failedOrders: 0 };
      });
      jest
        .spyOn(TractorTask, '_acquireTractorAdvisoryLock')
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      const mockBlueprint = {
        periodicUpdate: jest.fn().mockResolvedValue()
      };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ SOW: mockBlueprint });

      // First caught-up update: backfill succeeds, advisory lock contended -> defers refresh without clearing pending
      await TractorTask.update();
      expect(TractorTask._unknownOrderBackfillDone).toBe(true);
      expect(TractorTask._pendingBackfillPublishers).toEqual(new Set(['0xpub1']));
      expect(mockBlueprint.periodicUpdate).not.toHaveBeenCalled();

      // Second caught-up update: advisory lock succeeds -> refreshes at fresh locked height and clears pending
      await TractorTask.update();
      expect(TractorTask._pendingBackfillPublishers.size).toBe(0);
      expect(mockBlueprint.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        71900005,
        new Set(['0xpub1']),
        false
      );
    });

    test('TractorService.cancelOrder acquires a row lock before reading and updating the order', async () => {
      const orderRow = makeOrderRow({ blueprintHash: '0xcancel', orderType: 'SOW' });
      const lockSpy = jest.spyOn(TractorOrderRepository, 'findByBlueprintHash').mockResolvedValue(orderRow);
      const updateSpy = jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([]);
      const cancelSpy = jest.fn().mockResolvedValue();
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ SOW: { orderCancelled: cancelSpy } });

      const dto = await TractorService.cancelOrder('0xcancel');

      expect(lockSpy).toHaveBeenCalledWith('0xcancel', { lock: true });
      expect(updateSpy).toHaveBeenCalledWith([expect.objectContaining({ blueprintHash: '0xcancel', cancelled: true })]);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(dto.cancelled).toBe(true);
    });

    test('handleTractor locks the order row before reading orderType', async () => {
      const lockSpy = jest.spyOn(TractorOrderRepository, 'findByBlueprintHash').mockResolvedValue(undefined);
      jest.spyOn(AlchemyUtil, 'providerForChain').mockReturnValue({
        getTransactionReceipt: jest.fn().mockResolvedValue('receipt')
      });
      jest.spyOn(PriceService, 'getTokenPrice').mockResolvedValue({ usdPrice: 1500 });
      jest.spyOn(TractorService, 'getOrders').mockResolvedValue({ orders: [] });

      await TractorTask.handleTractor({
        name: 'Tractor',
        args: { blueprintHash: '0xlockhash', nonce: 0, gasleft: 100 },
        rawLog: { transactionHash: '0xtx', blockNumber: 1000, index: 5 }
      });

      expect(lockSpy).toHaveBeenCalledWith('0xlockhash', { lock: true });
    });

    test('Folds pending backfill publishers into live update periodicUpdate before snapshotting even on final retry attempt', async () => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 10 });
      jest.spyOn(SnapshotSowService, 'nextSnapshotBlock').mockReturnValue(4000);
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 2000,
        updateBlock: 4000,
        isCaughtUp: true,
        meta: null
      });
      jest.spyOn(FilterLogs, 'getBeanstalkEvents').mockResolvedValue([]);
      jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue([]);
      jest.spyOn(AppMetaService, 'setLastTractorUpdate').mockResolvedValue();

      const callOrder = [];
      const blueprintSpy = {
        periodicUpdate: jest.fn().mockImplementation(async () => {
          callOrder.push('periodicUpdate');
        })
      };
      jest.spyOn(SnapshotSowService, 'takeSnapshot').mockImplementation(async () => {
        callOrder.push('takeSnapshot');
      });
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ SOW: blueprintSpy });
      TractorTask._unknownOrderBackfillAttempts = 2; // Final attempt (3/3)
      jest.spyOn(TractorTask, 'backfillUnknownOrders').mockImplementation(async (_meta, pending) => {
        pending.add('0xpendingpub');
        throw new Error('backfill error on final attempt');
      });

      await TractorTask.update();

      expect(TractorTask._unknownOrderBackfillDone).toBe(true);
      expect(callOrder).toEqual(['periodicUpdate', 'takeSnapshot']);
      expect(blueprintSpy.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        4000,
        new Set(['0xpendingpub']),
        false
      );
      expect(TractorTask._pendingBackfillPublishers.size).toBe(0);
    });

    test('Skips live update when meta advanced concurrently before advisory lock acquisition', async () => {
      jest
        .spyOn(AppMetaService, 'getTractorMeta')
        .mockResolvedValueOnce({ lastUpdate: 10 })
        .mockResolvedValueOnce({ lastUpdate: 20 });
      jest.spyOn(TractorTask, 'backfillUnknownOrders').mockResolvedValue({
        updatedOrders: 0,
        updatedExecutions: 0,
        failedOrders: 0
      });
      jest.spyOn(SnapshotSowService, 'nextSnapshotBlock').mockReturnValue(4000);
      jest.spyOn(TaskRangeUtil, 'getUpdateInfo').mockResolvedValue({
        isInitialized: true,
        lastUpdate: 10,
        updateBlock: 4000,
        isCaughtUp: true,
        meta: null
      });
      jest.spyOn(FilterLogs, 'getBeanstalkEvents').mockResolvedValue([]);
      jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue([]);
      const setMetaSpy = jest.spyOn(AppMetaService, 'setLastTractorUpdate').mockResolvedValue();

      const retval = await TractorTask.update();

      expect(retval).toBe(false);
      expect(setMetaSpy).not.toHaveBeenCalled();
    });

    test('Skips post-backfill periodicUpdate when advisory lock is contended and supports forceRefresh recovery', async () => {
      jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 71900009 });
      const orderRow = makeOrderRow({ blueprintHash: '0xhash1', publisher: '0xPub1' });
      jest
        .spyOn(TractorOrderRepository, 'findAllWithOptions')
        .mockResolvedValueOnce({ orders: [orderRow], total: 1 })
        .mockResolvedValueOnce({ orders: [], total: 0 });
      jest.spyOn(TractorOrderRepository, 'findByBlueprintHash').mockResolvedValueOnce(orderRow);
      jest.spyOn(TractorService, 'updateOrders').mockResolvedValue([orderRow]);
      jest.spyOn(TractorExecutionRepository, 'findAllWithOptions').mockResolvedValue({ executions: [], total: 0 });
      const lockSpy = jest
        .spyOn(TractorTask, '_acquireTractorAdvisoryLock')
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      const mockBlueprint = {
        orderType: 'SOW',
        decodeBlueprintData: jest.fn().mockReturnValue({ calldata: {} }),
        tryAddRequisition: jest.fn().mockResolvedValue(1000000n),
        getOrder: jest.fn().mockResolvedValue({ blueprintHash: '0xhash1' }),
        orderCancelled: jest.fn(),
        periodicUpdate: jest.fn().mockResolvedValue()
      };
      jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({ SOW: mockBlueprint });

      const pending = new Set();
      const firstResult = await TractorTask.backfillUnknownOrders({ lastUpdate: 71900000 }, pending);
      expect(firstResult).toEqual({ updatedOrders: 1, updatedExecutions: 0, failedOrders: 0 });
      expect(pending).toEqual(new Set(['0xpub1']));
      expect(mockBlueprint.periodicUpdate).not.toHaveBeenCalled();

      const cliRecovery = await TractorTask.backfillUnknownOrders({ lastUpdate: 71900000 }, null, {
        forceRefresh: true
      });
      expect(cliRecovery).toEqual({ updatedOrders: 0, updatedExecutions: 0, failedOrders: 0 });
      expect(lockSpy).toHaveBeenCalledTimes(2);
      expect(mockBlueprint.periodicUpdate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        71900009,
        new Set(),
        true
      );
    });
  });
});
