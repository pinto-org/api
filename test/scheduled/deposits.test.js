const SiloEvents = require('../../src/datasources/events/silo-events');
const DepositsTask = require('../../src/scheduled/tasks/deposits');
const SiloService = require('../../src/service/silo-service');
const { allToBigInt } = require('../../src/utils/number');
const { mockBeanstalkConstants } = require('../util/mock-constants');

describe('Deposits Task', () => {
  beforeEach(() => {
    mockBeanstalkConstants();
  });

  test('Identifies net deposit activity over block range', async () => {
    const events = require('../mock-responses/events/getSiloDepositEvents.json');
    jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue(allToBigInt(events, ['type']));

    const netActivity = await DepositsTask.getNetChange(100, 200);

    expect(netActivity['abc|beantoken|-123456'].amount).toEqual(4500000n);
    expect(netActivity['def|beantoken|10'].amount).toEqual(-1600000n);
    expect(netActivity['ghi|urbean|-123456']).toBeUndefined();
  });

  test('Includes deposits whose bdv changed while their amount did not', async () => {
    const event = { account: 'abc', token: 'bean', amount: 50n };
    jest.spyOn(SiloEvents, 'getSiloDepositEvents').mockResolvedValue([
      { ...event, type: -1, stem: 500n, bdv: 30n },
      { ...event, type: 1, stem: 500n, bdv: 45n },
      { ...event, type: 1, stem: 600n, bdv: 30n },
      { ...event, type: -1, stem: 600n, bdv: 30n }
    ]);
    jest.spyOn(SiloService, 'getMowStems').mockResolvedValue({});

    const netActivity = await DepositsTask.getNetChange(100, 200);
    expect(netActivity).toEqual({ 'abc|bean|500': { amount: 0n, bdv: 15n } });

    const deposit = {
      account: 'abc',
      token: 'bean',
      stem: 500n,
      depositedAmount: 50n,
      depositedBdv: 30n,
      setStalkAndSeeds: jest.fn()
    };
    const { toDelete, toUpsert } = await DepositsTask.updateDtoList([deposit], netActivity, { bean: {} });
    expect(toDelete.length).toBe(0);
    expect(toUpsert).toEqual([deposit]);
    expect(deposit.depositedAmount).toBe(50n);
    expect(deposit.depositedBdv).toBe(45n);
  });

  test('Updates current values', async () => {
    const deposits = [
      {
        account: 'abc',
        token: 'bean',
        stem: 500n,
        depositedAmount: 50n,
        depositedBdv: 50n,
        setStalkAndSeeds: jest.fn()
      },
      {
        account: 'def',
        token: 'bean',
        stem: 500n,
        depositedAmount: 50n,
        depositedBdv: 50n,
        setStalkAndSeeds: jest.fn()
      }
    ];
    const activity = {
      'abc|bean|500': {
        amount: 10n,
        bdv: 10n
      },
      'def|bean|500': {
        amount: -50n,
        bdv: -50n
      },
      'def|bean|600': {
        amount: 250n,
        bdv: 250n
      }
    };
    const tokenInfos = {
      bean: { stalkIssuedPerBdv: 10000000000n, stalkEarnedPerSeason: 5000000n, stemTip: 40000000000n }
    };

    jest.spyOn(SiloService, 'getMowStems').mockResolvedValue({
      'abc|bean': 0n,
      'def|bean': 50n
    });

    const { toDelete, toUpsert } = await DepositsTask.updateDtoList(deposits, activity, tokenInfos);

    expect(toDelete.length).toBe(1);
    expect(toDelete[0].account).toBe('def');
    expect(toUpsert.length).toBe(2);
  });
});
