const SubgraphClients = require('../../src/datasources/subgraph-client');

const URL = 'https://graph.pinto.money/rate-limit-test';
const failure = (status) => Object.assign(new Error(`status ${status}`), { response: { status } });

describe('Subgraph requests over the rate limit', () => {
  let rawRequest;
  beforeEach(() => {
    jest.useFakeTimers();
    rawRequest = jest.spyOn(SubgraphClients._getClient(URL), 'rawRequest');
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('are repeated until they are accepted', async () => {
    rawRequest
      .mockRejectedValueOnce(failure(429))
      .mockRejectedValueOnce(failure(429))
      .mockResolvedValue({ data: { ok: true }, headers: new Map() });
    const result = SubgraphClients.fromUrl(URL)('{ok}');
    await jest.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toEqual({ ok: true });
    expect(rawRequest).toHaveBeenCalledTimes(3);
  });

  it.each([
    [429, 3],
    [500, 1]
  ])('status %s fails after %s attempts', async (status, attempts) => {
    rawRequest.mockRejectedValue(failure(status));
    const result = expect(SubgraphClients.fromUrl(URL)('{ok}')).rejects.toThrow(`status ${status}`);
    await jest.advanceTimersByTimeAsync(2000);
    await result;
    expect(rawRequest).toHaveBeenCalledTimes(attempts);
  });

  it('are not repeated after the caller gives up', async () => {
    const controller = new AbortController();
    rawRequest.mockImplementation(async () => {
      controller.abort();
      throw failure(429);
    });
    await expect(SubgraphClients.fromUrl(URL)('{ok}', { signal: controller.signal })).rejects.toThrow();
    expect(rawRequest).toHaveBeenCalledTimes(1);
  });
});
