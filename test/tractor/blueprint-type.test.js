const { C } = require('../../src/constants/runtime-constants');
const Interfaces = require('../../src/datasources/contracts/interfaces');
const TractorExecutionRepository = require('../../src/repository/postgres/queries/tractor-execution-repository');
const TractorOrderRepository = require('../../src/repository/postgres/queries/tractor-order-repository');
const AppMetaService = require('../../src/service/meta-service');
const TractorService = require('../../src/service/tractor/tractor-service');
const AsyncContext = require('../../src/utils/async/context');

const target = '0x35ac5018678a4b385c7789dfbe1fdfbda300d293';
const farm = Interfaces.getBeanstalk();
const operator = '0x1234567890123456789012345678901234567890';
const parameters = [
  [1n, 2n, 3n, [[0, 10]], [0], 10n, 0n],
  [[[], operator, 2500000n], 1n, 2n, 3n]
];
const callData = Interfaces.get(target).encodeFunctionData('mowPlantHarvestBlueprint', [parameters]);
const pipe = { target, callData, clipboard: '0x0000' };
const inner = (calls, value = 0n) => farm.encodeFunctionData('advancedPipe', [calls, value]);
const outer = (calls) => farm.encodeFunctionData('advancedFarm', [calls]);
const wrap = (...calls) => outer([{ callData: inner(calls), clipboard: '0x' }]);
const data = wrap(pipe);
const row = (data) => ({ orderType: null, blueprintHash: '0x01', publisher: operator, operatorPasteInstrs: '', data });

beforeEach(() => {
  jest.spyOn(AsyncContext, 'sequelizeTransaction').mockImplementation((fn) => fn());
  jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 10 });
  jest.spyOn(TractorExecutionRepository, 'getOrdersStats').mockResolvedValue({});
});

afterEach(() => jest.restoreAllMocks());

test('published selectors and a display-only label on orders and their executions, including cancelled orders', async () => {
  expect(C().MOW_PLANT_HARVEST).toBe(target);
  expect(data.slice(0, 10)).toBe('0x36bfafbd');
  expect(inner([pipe]).slice(0, 10)).toBe('0xb452c7ae');
  expect(callData.slice(0, 10)).toBe('0xa58acd60');
  const order = { ...row(data), cancelled: true };
  const other = { ...row('0x'), blueprintHash: '0x02' };
  const orders = [other, order];
  const executions = orders.map((TractorOrder, id) => ({ id, TractorOrder, tipUsd: id }));
  const orderQuery = jest.spyOn(TractorOrderRepository, 'findAllWithOptions').mockResolvedValue({ orders, total: 12 });
  const executionQuery = jest
    .spyOn(TractorExecutionRepository, 'findAllWithOptions')
    .mockResolvedValue({ executions, total: 12 });
  const list = await TractorService.getOrders({ orderType: 'UNKNOWN' });
  const history = await TractorService.getExecutions({ orderType: 'UNKNOWN' });
  expect(orderQuery.mock.calls[0][0].criteriaList).toEqual([{ orderType: null }]);
  expect(executionQuery.mock.calls[0][0].criteriaList).toEqual([{ '$TractorOrder.orderType$': null }]);
  expect(list.totalRecords).toBe(12);
  expect(history.totalRecords).toBe(12);
  expect(list.orders[0]).not.toHaveProperty('blueprintType');
  expect(history.executions[0].orderInfo).not.toHaveProperty('blueprintType');
  const label = { blueprintType: 'MOW_PLANT_HARVEST', orderType: null, publisher: operator };
  expect(list.orders[1]).toMatchObject({ ...label, cancelled: true, data, blueprintData: null });
  expect(history.executions[1].orderInfo).toEqual(label);
  expect(history.executions[1].tipUsd).toBe(1);
  expect(history.executions[1]).not.toHaveProperty('data');
  expect(order).not.toHaveProperty('blueprintType');
});

test('accepts the static clipboard encodings used by the interface and the existing release fixtures', async () => {
  const orders = ['0x', '0x00', '0x0000', '0x' + '00'.repeat(32)].map((clipboard) =>
    row(outer([{ callData: inner([{ ...pipe, clipboard }]), clipboard }]))
  );
  jest.spyOn(TractorOrderRepository, 'findAllWithOptions').mockResolvedValue({ orders, total: orders.length });
  const result = await TractorService.getOrders({});
  expect(result.orders.map((order) => order.blueprintType)).toEqual(orders.map(() => 'MOW_PLANT_HARVEST'));
});

test('unknown, mixed, mutable and non-canonical calls stay unlabelled without dropping rows', async () => {
  const wrapped = { callData: inner([pipe]), clipboard: '0x' };
  const orders = [
    row(wrap({ ...pipe, target: C().SOW_TIMESTAMP })),
    row(wrap({ ...pipe, callData: '0x271ecf12' + callData.slice(10) })),
    row(wrap({ ...pipe, callData: callData.slice(0, 10) })),
    row(wrap({ ...pipe, callData: callData + '00' })),
    row(wrap({ ...pipe, clipboard: '0x0100' })),
    row(outer([{ ...wrapped, clipboard: '0x0001' }])),
    row(outer([{ ...wrapped, callData: inner([pipe], 1n) }])),
    row(outer([{ ...wrapped, callData: wrapped.callData + '00' }])),
    row(outer([wrapped, { ...wrapped, callData: '0x' }])),
    row(wrap(pipe, { ...pipe, target: C().CONVERT_UP_V2 })),
    row(wrap(pipe, pipe)),
    row(inner([pipe])),
    row(callData),
    row(data + '00'),
    row(data.slice(0, -16)),
    row('not calldata'),
    { ...row(data), operatorPasteInstrs: '0x' + '01'.repeat(32) }
  ];
  jest.spyOn(TractorOrderRepository, 'findAllWithOptions').mockResolvedValue({ orders, total: orders.length });
  const result = await TractorService.getOrders({});
  expect(result.orders).toHaveLength(orders.length);
  for (const order of result.orders) expect(order).not.toHaveProperty('blueprintType');
});
