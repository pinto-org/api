const { C } = require('../../src/constants/runtime-constants');
const Interfaces = require('../../src/datasources/contracts/interfaces');
const Contracts = require('../../src/datasources/contracts/contracts');
const TractorTask = require('../../src/scheduled/tasks/tractor');
const Blueprint = require('../../src/service/tractor/blueprints/blueprint');
const Sow = require('../../src/service/tractor/blueprints/sow');
const ConvertUp = require('../../src/service/tractor/blueprints/convert-up');
const TractorService = require('../../src/service/tractor/tractor-service');
const PriceService = require('../../src/service/price-service');
const SowAssembler = require('../../src/repository/postgres/models/assemblers/tractor/tractor-order-sow-assembler');

const publisher = '0x1234567890123456789012345678901234567890';
const operator = '0x1234567890123456789012345678901234567891';
const op = [[], operator, 2500000n];
const sow = [[[0, 1], [1000n, 1n, 1000n], 2n, 3n, 4n, 17n, 5n], op];
const convert = [[[1], 1000n, 1n, 1000n, true, 1n, 2n, 3n, 4n, 5n, 1n, -1n, 7n, 8n, 0], op];
const mow = [
  [1n, 2n, 3n, [[0, 10]], [0], 10n, 0n],
  [op, 1n, 2n, 3n]
];
const sowCalls = [
  ['SOW_V2', 'sowBlueprint', '0x271ecf12'],
  ['SOW_REFERRAL_V2', 'sowBlueprintReferral', '0xd3936ead'],
  ['SOW_REDEMPTION_V2', 'sowBlueprint', '0x271ecf12'],
  ['SOW_TIMESTAMP', 'sowBlueprintTimestamp', '0x47a59671'],
  ['SOW_TIMESTAMP', 'sowBlueprintTimestampReferral', '0x298d92f9'],
  ['SOW_REDEMPTION_TIMESTAMP', 'sowBlueprintTimestamp', '0x47a59671'],
  ['SOW_REDEMPTION_TIMESTAMP', 'sowBlueprintTimestampReferral', '0x298d92f9']
];

function pipe(key, name, params, selector) {
  const target = C()[key];
  const callData = Interfaces.get(target).encodeFunctionData(name, [params]);
  expect(callData.slice(0, 10)).toEqual(selector);
  return { target, callData, clipboard: '0x00' };
}

function wrap(...pipes) {
  const farm = Interfaces.getBeanstalk();
  const callData = farm.encodeFunctionData('advancedPipe', [pipes, 0]);
  return farm.encodeFunctionData('advancedFarm', [[{ callData, clipboard: '0x00' }]]);
}

afterEach(() => jest.restoreAllMocks());

test.each(sowCalls)('%s %s preserves referral, time unit and helper routing', async (key, name, selector) => {
  const referral = name.endsWith('Referral');
  const timestamp = name.includes('Timestamp');
  const data = wrap(pipe(key, name, referral ? [sow, publisher] : sow, selector));
  const save = jest.spyOn(Sow, 'updateOrders').mockResolvedValue([]);
  expect(await Sow.tryAddRequisition({ blueprintHash: '0x01' }, data)).toBe(2500000n);
  const dto = save.mock.calls[0][0][0];
  expect(dto.blueprintVersion).toBe(referral ? 'REFERRAL' : 'V0');
  expect(dto.referralAddress).toBe(referral ? publisher : undefined);
  const row = SowAssembler.toModel(dto);
  const read = SowAssembler.fromModel(row);
  Sow.restoreDelayUnit(read, data);
  expect(read.runSecondsAfterSunrise).toBe(timestamp ? 17n : undefined);
  expect(read.runBlocksAfterSunrise).toBe(timestamp ? undefined : 17n);
  expect(SowAssembler.toModel(read)).toEqual(row);
  expect(ConvertUp.decodeBlueprintData(data).target).toBeNull();
  const get = jest.spyOn(Contracts, 'get').mockImplementation((addr) => ({
    addr,
    getWithdrawalPlan: async () => ({ sourceTokens: [], totalAvailableBeans: 0n }),
    getWithdrawalPlanExcludingPlan: async () => ({ totalAvailableBeans: 0n })
  }));
  const target = C()[key];
  expect(Sow._combineHelpersForTarget(target).addr).toBe(C().TRACTOR_HELPERS_V2);
  await Sow._getWithdrawalPlan({ target, publisher, order: read, targetBeans: 1n, blockTag: 74696501 });
  expect(get).toHaveBeenLastCalledWith(
    key.includes('REDEMPTION') ? C().SILO_REDEMPTION_HELPERS_V2 : C().SILO_HELPERS_V2
  );
});

test('Convert Up uses its new helpers and rejects mixed requisitions', async () => {
  const c = pipe('CONVERT_UP_V2', 'convertUpBlueprint', convert, '0x0fd2f3ed');
  const save = jest.spyOn(ConvertUp, 'updateOrders').mockResolvedValue([]);
  expect(await ConvertUp.tryAddRequisition({ blueprintHash: '0x02' }, wrap(c))).toBe(2500000n);
  expect(save.mock.calls[0][0][0].totalBeanAmountToConvert).toBe(1000n);
  const mixed = wrap(c, pipe('SOW_TIMESTAMP', 'sowBlueprintTimestamp', sow, '0x47a59671'));
  expect(ConvertUp.decodeBlueprintData(mixed).target).toBeNull();
  expect(Sow.decodeBlueprintData(mixed).target).toBeNull();
  jest.spyOn(Contracts, 'get').mockImplementation((addr) => addr);
  expect(ConvertUp._helpersForTarget(c.target)).toEqual({
    tractorHelpers: C().TRACTOR_HELPERS_V2,
    siloHelpers: C().SILO_HELPERS_V2
  });
});

test('Mow Plant Harvest has variable execution tips and never creates a Sow or Convert order', async () => {
  const p = pipe('MOW_PLANT_HARVEST', 'mowPlantHarvestBlueprint', mow, '0xa58acd60');
  const data = wrap(p);
  expect(Blueprint.decodeBlueprintData(data, 'MOW_PLANT_HARVEST').target).toBe(p.target);
  expect(Sow.decodeBlueprintData(data).target).toBeNull();
  expect(ConvertUp.decodeBlueprintData(data).target).toBeNull();
  const mixed = wrap(p, pipe('SOW_V2', 'sowBlueprint', sow, '0x271ecf12'));
  expect(Sow.decodeBlueprintData(mixed).target).toBeNull();
  expect(Blueprint.decodeBlueprintData(mixed, 'MOW_PLANT_HARVEST').target).toBeNull();
});

test('all seven blueprint emitters and legacy helpers are parsed, unrelated emitters are ignored', async () => {
  jest.spyOn(Contracts, 'get').mockImplementation((address) => ({ address, interface: Interfaces.get(address) }));
  const addresses = [
    ...new Set(sowCalls.map(([key]) => C()[key])),
    C().CONVERT_UP_V2,
    C().MOW_PLANT_HARVEST,
    C().TRACTOR_HELPERS
  ];
  expect(new Set(addresses).size).toBe(8);
  const abi = Interfaces.get(C().TRACTOR_HELPERS);
  const logs = [...addresses, operator].map((address, index) => ({
    address,
    index,
    blockNumber: 74696502,
    ...abi.encodeEventLog(abi.getEvent('OperatorReward'), [0, publisher, operator, C().BEAN, 2500000n])
  }));
  const events = await TractorTask._getTractorTransactionEvents({ logs });
  expect(events.map((e) => e.rawLog.address)).toEqual(addresses);
  expect(events.map((e) => e.name)).toEqual(addresses.map(() => 'OperatorReward'));
  jest.spyOn(PriceService, 'getBeanPrice').mockResolvedValue({ usdPrice: 0.5 });
  expect(await Blueprint.operatorRewardUsd([events[6]])).toBe(1.25);
});

test('Mow/Plant/Harvest prices only its own reward within this nonce on the shared receipt', async () => {
  const data = wrap(pipe('MOW_PLANT_HARVEST', 'mowPlantHarvestBlueprint', mow, '0xa58acd60'));
  const Execution = require('../../src/repository/dto/tractor/TractorExecutionDto');
  jest.spyOn(Execution, 'fromTractorEvtContext').mockResolvedValue({ tipUsd: null });
  jest.spyOn(TractorService, 'getOrders').mockResolvedValue({ orders: [{ orderType: null, data }] });
  const save = jest.spyOn(TractorService, 'updateExecutions').mockImplementation(async (rows) => rows);
  const price = jest.spyOn(PriceService, 'getBeanPrice').mockResolvedValue({ usdPrice: 0.5 });
  const args = { blueprintHash: '0x1234', nonce: 3, gasleft: 250n };
  const begin = { name: 'TractorExecutionBegan', args: { ...args, gasleft: 500n }, rawLog: { index: 2 } };
  const end = { name: 'Tractor', args, rawLog: { index: 8 } };
  function reward(index, address, amount) {
    return {
      name: 'OperatorReward',
      args: { token: C().BEAN, amount },
      rawLog: { index, address, blockNumber: 74696502 }
    };
  }
  const mph = C().MOW_PLANT_HARVEST;
  const txnEvents = [
    reward(1, mph, 9000000n),
    begin,
    reward(3, C().SOW_TIMESTAMP, 7000000n),
    reward(4, mph, 2500000n),
    end,
    reward(9, mph, 11000000n)
  ];
  await TractorTask.handleTractor(end, { txnEvents, receipt: {}, ethPriceUsd: 3000 });
  expect(price).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith([{ tipUsd: 1.25 }]);
});

test('startup backfills a Mow reward and leaves priced executions and order type alone', async () => {
  const data = wrap(pipe('MOW_PLANT_HARVEST', 'mowPlantHarvestBlueprint', mow, '0xa58acd60'));
  const orders = require('../../src/repository/postgres/queries/tractor-order-repository');
  const executions = require('../../src/repository/postgres/queries/tractor-execution-repository');
  const alchemy = require('../../src/datasources/alchemy');
  const blueprintHash = '0xabc';
  const row = { orderType: null, blueprintHash, data, operatorPasteInstrs: '', publisher };
  jest.spyOn(orders, 'findAllWithOptions').mockResolvedValue({ orders: [row] });
  jest.spyOn(orders, 'findByBlueprintHash').mockResolvedValue(row);
  jest.spyOn(executions, 'findAllWithOptions').mockResolvedValue({
    executions: [
      { id: 1, blueprintHash, nonce: 1n, tipUsd: 1, executedTxn: '0xold' },
      { id: 2, blueprintHash, nonce: 2n, tipUsd: null, executedTxn: '0xnew' }
    ]
  });
  const getTransactionReceipt = jest.fn().mockResolvedValue({});
  jest.spyOn(alchemy, 'providerForChain').mockReturnValue({ getTransactionReceipt });
  jest.spyOn(TractorTask, '_getTractorTransactionEvents').mockResolvedValue([
    { name: 'TractorExecutionBegan', args: { blueprintHash, nonce: 2n }, rawLog: { index: 1 } },
    {
      name: 'OperatorReward',
      args: { token: C().BEAN, amount: 2500000n },
      rawLog: { address: C().MOW_PLANT_HARVEST, index: 2, blockNumber: 74696509 }
    },
    { name: 'Tractor', args: { blueprintHash, nonce: 2n }, rawLog: { index: 3 } }
  ]);
  jest.spyOn(PriceService, 'getBeanPrice').mockResolvedValue({ usdPrice: 0.5 });
  const orderSave = jest.spyOn(TractorService, 'updateOrders');
  const save = jest.spyOn(TractorService, 'updateExecutions').mockResolvedValue([]);
  expect(await TractorTask.backfillUnknownOrders({ lastUpdate: 74697000 })).toEqual({
    updatedOrders: 1,
    updatedExecutions: 1,
    failedOrders: 0
  });
  expect(orderSave).not.toHaveBeenCalled();
  expect(getTransactionReceipt).toHaveBeenCalledTimes(1);
  expect(getTransactionReceipt).toHaveBeenCalledWith('0xnew');
  expect(save).toHaveBeenCalledWith([expect.objectContaining({ id: 2, tipUsd: 1.25 })]);
});
