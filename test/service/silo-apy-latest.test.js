const InputError = require('../../src/error/input-error');
const BeanstalkSubgraphRepository = require('../../src/repository/subgraph/beanstalk-subgraph');
const SiloApyService = require('../../src/service/silo-apy');

const MINUTE = 60 * 1000;

describe('Yields of the latest season', () => {
  let season;
  let latestSeason;
  let findOrCalc;

  beforeEach(() => {
    jest.useFakeTimers({ now: 1_800_000_000_000 });
    SiloApyService.clearLatest();
    season = 100;
    latestSeason = jest
      .spyOn(BeanstalkSubgraphRepository, 'getLatestSeason')
      .mockImplementation(async () => ({ season }));
    findOrCalc = jest
      .spyOn(SiloApyService, 'findOrCalcApy')
      .mockImplementation(async (request) => ({ season: request.season, emaWindows: request.emaWindows }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const refuse = () => latestSeason.mockRejectedValue(new Error('high traffic'));

  it('calculates once per season and checks for a new season at most every 30 seconds', async () => {
    const request = { emaWindows: [2160] };
    const first = await SiloApyService.getApy(request);
    expect(first).toEqual({ season: 100, emaWindows: [2160] });
    for (let i = 0; i < 5; ++i) {
      expect(await SiloApyService.getApy(request)).toBe(first);
    }
    expect(latestSeason).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(MINUTE);
    expect(await SiloApyService.getApy(request)).toBe(first);
    expect(latestSeason).toHaveBeenCalledTimes(2);
    expect(findOrCalc).toHaveBeenCalledTimes(1);

    season = 101;
    jest.advanceTimersByTime(MINUTE);
    expect((await SiloApyService.getApy(request)).season).toBe(101);
    expect(findOrCalc).toHaveBeenCalledTimes(2);
  });

  it('shares one lookup between simultaneous requests', async () => {
    const results = await Promise.all([1, 2, 3].map(() => SiloApyService.getApy({ emaWindows: [2160] })));
    expect(new Set(results).size).toBe(1);
    expect(latestSeason).toHaveBeenCalledTimes(1);
    expect(findOrCalc).toHaveBeenCalledTimes(1);
  });

  it('keeps different requests apart', async () => {
    await SiloApyService.getApy({ emaWindows: [24] });
    await SiloApyService.getApy({ emaWindows: [2160] });
    await SiloApyService.getApy({ emaWindows: [24], tokens: ['0xabc'] });
    await SiloApyService.getApy({ emaWindows: [24], options: { initType: 'NEW' } });
    expect(findOrCalc).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['the season lookup', () => refuse()],
    [
      'the calculation for a new season',
      () => ((season = 101), findOrCalc.mockRejectedValue(new Error('high traffic')))
    ]
  ])('returns the last answer when %s fails, and recovers', async (_, fail) => {
    const first = await SiloApyService.getApy({});
    jest.advanceTimersByTime(MINUTE);
    fail();
    expect(await SiloApyService.getApy({})).toBe(first);
    const lookups = latestSeason.mock.calls.length;
    expect(await SiloApyService.getApy({})).toBe(first);
    expect(latestSeason).toHaveBeenCalledTimes(lookups);

    season = 101;
    latestSeason.mockImplementation(async () => ({ season }));
    findOrCalc.mockImplementation(async (request) => ({ season: request.season }));
    jest.advanceTimersByTime(MINUTE);
    expect((await SiloApyService.getApy({})).season).toBe(101);
  });

  it('fails without an earlier answer, and once the last one is over 6 hours old', async () => {
    refuse();
    await expect(SiloApyService.getApy({})).rejects.toThrow('high traffic');

    latestSeason.mockImplementation(async () => ({ season }));
    const first = await SiloApyService.getApy({});
    refuse();
    jest.advanceTimersByTime(6 * 60 * MINUTE);
    expect(await SiloApyService.getApy({})).toBe(first);
    jest.advanceTimersByTime(MINUTE);
    await expect(SiloApyService.getApy({})).rejects.toThrow('high traffic');
  });

  it('still reports invalid input', async () => {
    await SiloApyService.getApy({ tokens: ['0xabc'] });
    season = 101;
    jest.advanceTimersByTime(MINUTE);
    findOrCalc.mockRejectedValue(new InputError('Token 0xabc is not available for season 101'));
    await expect(SiloApyService.getApy({ tokens: ['0xabc'] })).rejects.toThrow(InputError);
  });

  it.each([[{ season: 50 }], [{ emaWindows: [24], options: { ema: [{ beansPerSeason: 1n }] } }]])(
    'does not keep answers to specific requests',
    async (request) => {
      await SiloApyService.getApy(request);
      await SiloApyService.getApy(request);
      expect(findOrCalc).toHaveBeenCalledTimes(2);
      expect(findOrCalc).toHaveBeenCalledWith(request);
      expect(latestSeason).not.toHaveBeenCalled();
    }
  );

  it('holds a limited number of answers', async () => {
    for (let i = 1; i <= 101; ++i) {
      await SiloApyService.getApy({ emaWindows: [i] });
    }
    await SiloApyService.getApy({ emaWindows: [101] });
    expect(findOrCalc).toHaveBeenCalledTimes(101);
    await SiloApyService.getApy({ emaWindows: [1] });
    expect(findOrCalc).toHaveBeenCalledTimes(102);

    const long = { tokens: Array(30).fill('0x3e111115a82df6190e36adf0d552880663a4dbf1') };
    await SiloApyService.getApy(long);
    await SiloApyService.getApy(long);
    expect(findOrCalc).toHaveBeenCalledTimes(104);
  });
});
