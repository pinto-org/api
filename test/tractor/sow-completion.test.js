const { Sequelize } = require('sequelize');
const Contracts = require('../../src/datasources/contracts/contracts');
const SowOrderDto = require('../../src/repository/dto/tractor/SowOrderDto');
const Sow = require('../../src/service/tractor/blueprints/sow');

const model = (counter, total = 50000000n, complete = false) => ({
  blueprintVersion: 'REFERRAL',
  sourceTokenIndices: '0',
  totalAmountToSow: total,
  pintoSownCounter: counter,
  orderComplete: complete,
  amountFunded: 10n,
  cascadeAmountFunded: 5n
});

describe('Sow completion when a legacy receipt did not set the completion flag', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([50000000n, 100000000n, 9007199254740993n])('a full fill of %s is complete on read', (total) => {
    const stored = model(total, total);
    expect(SowOrderDto.fromModel(stored)).toMatchObject({
      orderComplete: true,
      amountFunded: 0n,
      cascadeAmountFunded: 0n
    });
    expect(stored.orderComplete).toBe(false);
  });

  test('preserves an early completion event and leaves an unfilled or partial order open', () => {
    expect(SowOrderDto.fromModel(model(49n, 50n, true)).orderComplete).toBe(true);
    expect(SowOrderDto.fromModel(model(0n, 0n)).orderComplete).toBe(false);
    expect(SowOrderDto.fromModel(model('9', '100')).orderComplete).toBe(false);
    expect(SowOrderDto.fromModel(model(51n, 50n)).orderComplete).toBe(true);
    expect(SowOrderDto.fromModel(model(9007199254740992n, 9007199254740993n))).toMatchObject({
      orderComplete: false,
      amountFunded: 10n,
      cascadeAmountFunded: 5n
    });
  });

  test('a final Sow clears remaining funding even without a separate completion event', async () => {
    jest.spyOn(Contracts, 'getBeanstalk').mockReturnValue({ season: jest.fn().mockResolvedValue(1234n) });
    const dto = SowOrderDto.fromModel(model(49999999n));
    await dto.updateFieldsUponExecution([{ name: 'Sow', args: { beans: 1n }, rawLog: { blockNumber: 53 } }]);
    expect(dto).toMatchObject({
      orderComplete: true,
      lastExecutedSeason: 1234,
      amountFunded: 0n,
      cascadeAmountFunded: 0n
    });
  });

  test('both database filters account for filled orders without dropping explicit completions', () => {
    const db = new Sequelize({ dialect: 'postgres', logging: false });
    const sql = (orderComplete) =>
      db.getQueryInterface().queryGenerator.getWhereConditions({ ...Sow.orderRequestParams({ orderComplete }) });
    expect(sql(true)).toContain('"orderComplete" = true OR');
    expect(sql(true)).toContain('"totalAmountToSow" > 0');
    expect(sql(true)).toContain('"pintoSownCounter" >= "totalAmountToSow"');
    expect(sql(false)).toContain('"orderComplete" = false');
    expect(sql(false)).toContain('"pintoSownCounter" < "totalAmountToSow"');
    expect(sql(false)).toContain('"totalAmountToSow" <= 0');
    expect(Sow.orderRequestParams({})).toEqual({});
  });
});
