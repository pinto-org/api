const { Interface } = require('ethers');
const api = require('../../src/service/tractor/blueprints/retired-routes');
const Sow = require('../../src/service/tractor/blueprints/sow');
const Convert = require('../../src/service/tractor/blueprints/convert-up');
const Contracts = require('../../src/datasources/contracts/contracts');
const { sequelize } = require('../../src/repository/postgres/models');
const iface = new Interface([
  'function advancedFarm((bytes,bytes)[])',
  'function farm(bytes[])',
  'function pipe((address,bytes))',
  'function advancedPipe((address,bytes,bytes)[],uint256)',
  'function multiPipe((address,bytes)[])',
  'function etherPipe((address,bytes),uint256)'
]);
const target = '0x5167ae1ff37be08d9cc9188c7e64db228b6f06ca';
const selector = '0x0fd2f3ed';
const encode = (method, ...args) => iface.encodeFunctionData(method, args);
const pipe = encode('pipe', [target, selector]);
const data = encode('advancedFarm', [
  ['0xabcd', '0x'],
  [encode('advancedPipe', [[target, selector, '0x']], 0), '0x']
]);
const block = 75996939;
afterEach(() => jest.restoreAllMocks());

test.each([
  data,
  pipe,
  encode('farm', ['0x', pipe]),
  encode('multiPipe', [[target, selector]]),
  encode('etherPipe', [target, selector], 0)
])('decodes signed Farm/Pipe calls %#', (input) => {
  expect(api.isRetired(input, block)).toBe(true);
  expect(api.isRetired(input, block - 1)).toBe(false);
});
test('preserves unknown calls, different pairs, pre-cutoff and non-Base', () => {
  expect(api.isRetired('0x12345678' + pipe.slice(2), block)).toBe(false);
  expect(api.isRetired(encode('pipe', [target, '0xd3936ead']), block)).toBe(false);
  expect(api.isRetired(encode('pipe', ['0x' + '12'.repeat(20), selector]), block)).toBe(false);
  expect(api.isRetired(data.slice(0, 80), block)).toBe(false);
  expect(api.isRetired(data, block, 'eth')).toBe(false);
});
test.each([Sow, Convert])('does not advance retired orders or consume a withdrawal plan %#', async (Service) => {
  const order = {
    data,
    publisher: '0xAb',
    lastExecutableSeason: 18409,
    blueprintData: { amountFunded: 200546269n, canExecuteThisSeason: jest.fn() }
  };
  const update = jest.fn();
  const rpc = jest.spyOn(Contracts, 'getBeanstalk');
  await Service.periodicUpdate(async () => ({ orders: [order] }), update, block, new Set(), true);
  expect(rpc).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(order.lastExecutableSeason).toBe(18409);
  expect(order.blueprintData.amountFunded).toBe(200546269n);
});
test('a sibling immediately receives the full allocation even without a Silo event', async () => {
  const old = { publisher: '0xAB', data, blueprintData: { amountFunded: 200546269n } };
  const live = {
    publisher: '0xAB',
    data: '0x',
    blueprintData: { totalAmountToSow: 100n, pintoSownCounter: 0n, canExecuteThisSeason: () => true }
  };
  jest
    .spyOn(Contracts, 'getBeanstalk')
    .mockReturnValue({ season: () => 18410, maxTemperature: () => 100, totalUnharvestable: () => 0 });
  jest.spyOn(Sow, 'decodeBlueprintData').mockReturnValue({});
  const plan = jest.spyOn(Sow, '_getWithdrawalPlan').mockResolvedValue({ totalAvailableBeans: 100n });
  const write = jest.spyOn(Sow, 'updateOrders').mockResolvedValue();
  const update = jest.fn();
  await Sow.periodicUpdate(async () => ({ orders: [old, live] }), update, block, new Set(), false);
  expect(update).toHaveBeenCalledWith([live]);
  expect(write).toHaveBeenCalledWith([live.blueprintData]);
  expect(plan).toHaveBeenCalledTimes(1);
  expect(live.blueprintData.cascadeAmountFunded).toBe(100n);
});

test('order listing keeps all balances and lifecycle fields, annotating only pending retired routes', async () => {
  const service = require('../../src/service/tractor/tractor-service');
  jest.spyOn(require('../../src/utils/async/context'), 'sequelizeTransaction').mockImplementation((fn) => fn());
  jest.spyOn(require('../../src/service/meta-service'), 'getTractorMeta').mockResolvedValue({ lastUpdate: block });
  jest
    .spyOn(require('../../src/repository/postgres/queries/tractor-execution-repository'), 'getOrdersStats')
    .mockResolvedValue({});
  const orders = ['open', 'done', 'cancelled'].map((blueprintHash) => ({
    blueprintHash,
    data,
    orderType: 'SOW',
    operatorPasteInstrs: '',
    cancelled: blueprintHash === 'cancelled',
    lastExecutableSeason: 18409
  }));
  jest
    .spyOn(require('../../src/repository/postgres/queries/tractor-order-repository'), 'findAllWithOptions')
    .mockResolvedValue({ orders, total: 3 });
  jest.spyOn(Sow, 'getOrders').mockResolvedValue(
    orders.map(({ blueprintHash }) => ({
      blueprintHash,
      amountFunded: 200546269n,
      orderComplete: blueprintHash === 'done'
    }))
  );
  const result = await service.getOrders({});
  expect(result.totalRecords).toBe(3);
  expect(result.orders.map((o) => o.retiredAtBlock)).toEqual([block, undefined, undefined]);
  expect(result.orders[0].blueprintData.amountFunded).toBe(200546269n);
  expect(result.orders[0].lastExecutableSeason).toBe(18409);
  expect(result.orders[1].blueprintData.orderComplete).toBe(true);
  expect(result.orders[2].cancelled).toBe(true);
});

test.each([
  ['sow', 4],
  ['convert-up', 3]
])('only live %s aggregates exclude decoded hashes', async (name, count) => {
  const service = require('../../src/service/tractor/snapshots/snapshot-' + name + '-service');
  require('../../src/datasources/alchemy').providerForChain.mockReturnValue({
    getBlock: async () => ({ timestamp: 1 })
  });
  jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({ season: () => 18410, maxTemperature: () => 100 });
  sequelize.models.TractorOrder.findAll = jest.fn().mockResolvedValue([
    { blueprintHash: 'old', data },
    { blueprintHash: 'other', data: '0x' }
  ]);
  const stop = new Error('stop before any persistence');
  sequelize.query = jest.fn().mockRejectedValue(stop);
  await expect(service.takeSnapshot(block - 1)).rejects.toBe(stop);
  expect(sequelize.models.TractorOrder.findAll).not.toHaveBeenCalled();
  expect(sequelize.query.mock.calls[0][0]).not.toContain(':retiredHashes');
  await expect(service.takeSnapshot(block)).rejects.toBe(stop);
  const [sql, options] = sequelize.query.mock.calls[1];
  expect(options.replacements).toEqual({ retiredHashes: ['old'] });
  const exclusions = sql.split('\n').filter((line) => line.includes('NOT IN (:retiredHashes)'));
  expect(exclusions).toHaveLength(count);
  for (const line of exclusions) expect(line).toMatch(/ AS (sum_cascade_|max_bean_tip|max_sow_this_season)/);
});
