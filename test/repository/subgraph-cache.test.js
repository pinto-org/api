jest.mock('../../src/datasources/redis-client', () => ({
  scan: jest.fn(),
  del: jest.fn(),
  get: jest.fn(),
  set: jest.fn(),
  on: jest.fn()
}));

const { parse } = require('graphql');
const redisClient = require('../../src/datasources/redis-client');
const SubgraphClients = require('../../src/datasources/subgraph-client');
const SubgraphCache = require('../../src/repository/subgraph/subgraph-cache');
const GraphQLSchema = require('../../src/routes/graphql/schema');
const Discord = require('../../src/utils/discord');
const SubgraphQueryUtil = require('../../src/utils/subgraph-query');

function makeHttpError(status, message = `GraphQL Error (Code: ${status})`) {
  const err = new Error(message);
  err.response = { status };
  return err;
}

function extractWhereFromQuery(query) {
  const doc = parse(query);
  const field = doc.definitions[0].selectionSet.selections[0];
  const whereArg = field.arguments.find((a) => a.name.value === 'where');
  const readObj = (objNode) => {
    const keys = [];
    const map = {};
    for (const f of objNode.fields) {
      keys.push(f.name.value);
      if (f.value.kind === 'IntValue' || f.value.kind === 'FloatValue') {
        map[f.name.value] = Number(f.value.value);
      } else if (f.value.kind === 'StringValue') {
        map[f.name.value] = f.value.value;
      } else if (f.value.kind === 'ObjectValue') {
        map[f.name.value] = readObj(f.value);
      }
    }
    return { keys, map };
  };
  return readObj(whereArg.value);
}

describe('SubgraphClients.fromUrl', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('passes { query, signal } to GraphQLClient.rawRequest when signal is provided, emits onMeta on success and error headers', async () => {
    const testUrl = 'https://example.test/subgraphs/unit-test';
    const rawRequestSpy = jest
      .spyOn(SubgraphClients._getClient(testUrl), 'rawRequest')
      .mockResolvedValueOnce({
        data: { seasons: [{ id: '1' }] },
        headers: new Map([
          ['x-version', '1.0'],
          ['x-deployment', 'QmHeaderTest'],
          ['x-indexed-block', '12345']
        ])
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('GraphQL validation error'), {
          response: {
            status: 400,
            headers: new Map([['x-deployment', 'QmNewSchemaDeployment']])
          }
        })
      );

    const clientFn = SubgraphClients.fromUrl(testUrl);
    const controller = new AbortController();
    const metas = [];

    const data = await clientFn('{ seasons { id } }', {
      signal: controller.signal,
      onMeta: (m) => metas.push(m)
    });
    expect(data).toEqual({ seasons: [{ id: '1' }] });
    expect(rawRequestSpy).toHaveBeenNthCalledWith(1, { query: '{ seasons { id } }', signal: controller.signal });
    expect(metas[0]).toEqual({ version: '1.0', deployment: 'QmHeaderTest', indexedBlock: '12345' });

    // Without signal or timeoutMs, calls rawRequest(query) directly with no forced timeout
    await expect(
      clientFn('{ badField }', { onMeta: (m) => metas.push(m) })
    ).rejects.toThrow('GraphQL validation error');
    expect(rawRequestSpy).toHaveBeenNthCalledWith(2, '{ badField }');
    expect(metas[1]).toEqual({ version: null, deployment: 'QmNewSchemaDeployment', indexedBlock: null });
  });
});

describe('SubgraphQueryUtil.allPaginatedSG', () => {
  test('merges duplicate season_gte instead of looping forever across multiple pages', async () => {
    const allRows = Array.from({ length: 12 }, (_, idx) => ({
      id: `0xfield-${idx + 1}`,
      season: idx + 1,
      temperature: String(5000 + idx)
    }));

    const seenQueries = [];
    const sgClient = jest.fn(async (query) => {
      seenQueries.push(query);
      const { keys, map } = extractWhereFromQuery(query);
      expect(new Set(keys).size).toBe(keys.length);
      const filtered = allRows.filter(
        (r) =>
          (map.season_gte === undefined || r.season >= map.season_gte) &&
          (map.season_lte === undefined || r.season <= map.season_lte)
      );
      return { fieldHourlySnapshots: filtered.slice(0, 5) };
    });

    const pagination = { field: 'season', lastValue: 0, direction: 'asc' };
    const results = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ fieldHourlySnapshots { id season temperature } }',
      '',
      'season_gte: 0, season_lte: 12, field: "0xfield"',
      pagination,
      'id',
      { pageSize: 5, retryDelayMs: 0 }
    );

    expect(results).toHaveLength(12);
    expect(results[0].season).toBe(1);
    expect(results[11].season).toBe(12);
    expect(seenQueries).toHaveLength(3);
    expect(pagination.lastValue).toBe(0);
  });

  test('respects tighter caller lower bound on page 1 and advances cursor on subsequent pages', async () => {
    const cursors = [];
    const sgClient = jest.fn(async (query) => {
      const { map } = extractWhereFromQuery(query);
      cursors.push(map.season_gte);
      if (map.season_gte === 500) {
        return {
          fieldHourlySnapshots: [
            { id: 'f-500', season: 500 },
            { id: 'f-501', season: 501 }
          ]
        };
      }
      return {
        fieldHourlySnapshots: [
          { id: 'f-501', season: 501 },
          { id: 'f-502', season: 502 }
        ].filter((r) => r.season <= 502 && r.season >= map.season_gte)
      };
    });

    const results = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ fieldHourlySnapshots { id season } }',
      '',
      'season_gte: 500, season_lte: 502',
      { field: 'season', lastValue: 0, direction: 'asc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );

    expect(cursors).toEqual([500, 501, 502]);
    expect(results.map((r) => r.season)).toEqual([500, 501, 502]);
  });

  test('merges nested pagination path without duplicating parent input field', async () => {
    const queries = [];
    const sgClient = jest.fn(async (query) => {
      queries.push(query);
      const { keys, map } = extractWhereFromQuery(query);
      expect(new Set(keys).size).toBe(keys.length);
      expect(new Set(map.season_.keys).size).toBe(map.season_.keys.length);
      return {
        wellHourlySnapshots: [{ id: 'w-10', season: { season: 10 } }]
      };
    });

    const results = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ wellHourlySnapshots { id season { season } } }',
      '',
      'well: "0xwell", season_: { createdAt_gt: 100, season_gte: 5 }',
      {
        field: 'season_: {season',
        lastValue: 0,
        direction: 'asc',
        objectField: 'season',
        objectAccessor: (o) => o.season.season,
        orderBy: 'season__season'
      },
      'id',
      { pageSize: 1000, retryDelayMs: 0 }
    );

    expect(results).toHaveLength(1);
    const { map } = extractWhereFromQuery(queries[0]);
    expect(map.well).toBe('0xwell');
    expect(map.season_.map).toEqual({ season_gte: 5, createdAt_gt: 100 });
  });

  test('preserves tighter numeric bound even when caller quotes it as a string and handles desc direction', async () => {
    const ascCursors = [];
    const ascClient = jest.fn(async (query) => {
      const { map } = extractWhereFromQuery(query);
      ascCursors.push(map.season_gte);
      return { fieldHourlySnapshots: [] };
    });

    await SubgraphQueryUtil.allPaginatedSG(
      ascClient,
      '{ fieldHourlySnapshots { id season } }',
      '',
      'season_gte: "500", season_lte: 501',
      { field: 'season', lastValue: 0, direction: 'asc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );
    expect(ascCursors).toEqual([500]);

    const descCursors = [];
    const descClient = jest.fn(async (query) => {
      const { map } = extractWhereFromQuery(query);
      descCursors.push(map.season_lte);
      if (map.season_lte === 10) {
        return {
          fieldHourlySnapshots: [
            { id: 'f-10', season: 10 },
            { id: 'f-9', season: 9 }
          ]
        };
      }
      return { fieldHourlySnapshots: [{ id: 'f-9', season: 9 }] };
    });
    const descRes = await SubgraphQueryUtil.allPaginatedSG(
      descClient,
      '{ fieldHourlySnapshots { id season } }',
      '',
      'season_lte: 10',
      { field: 'season', lastValue: 999, direction: 'desc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );
    expect(descCursors).toEqual([10, 9]);
    expect(descRes.map((r) => r.season)).toEqual([10, 9]);
  });

  test('prunes boundary row that stops matching filter between consecutive pages (M4)', async () => {
    const sgClient = jest
      .fn()
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'a', season: 10 },
          { id: 'b', season: 11 }
        ]
      })
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [{ id: 'c', season: 12 }]
      });

    const res = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ fieldHourlySnapshots { id season } }',
      '',
      '',
      { field: 'season', lastValue: 0, direction: 'asc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );
    expect(res).toEqual([
      { id: 'a', season: 10 },
      { id: 'c', season: 12 }
    ]);
  });

  test('preserves exact precision when comparing large integer string cursors', async () => {
    const cursors = [];
    const sgClient = jest.fn(async (query) => {
      const { map } = extractWhereFromQuery(query);
      cursors.push(map.index_gte);
      return { plots: [] };
    });

    await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ plots { id index } }',
      '',
      'index_gte: "9007199254740993"',
      { field: 'index', lastValue: '9007199254740992', direction: 'asc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );

    expect(cursors).toEqual(['9007199254740993']);
  });

  test('preserves earlier pages when a subsequent page returns empty array', async () => {
    const sgClient = jest
      .fn()
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'f-1', season: 1 },
          { id: 'f-2', season: 2 }
        ]
      })
      .mockResolvedValueOnce({ fieldHourlySnapshots: [] });

    const results = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ fieldHourlySnapshots { id season } }',
      '',
      'field: "0xfield"',
      { field: 'season', lastValue: 0, direction: 'asc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );

    expect(results).toEqual([
      { id: 'f-1', season: 1 },
      { id: 'f-2', season: 2 }
    ]);
  });

  test('throws on malformed subgraph response (null or missing entity array) instead of returning partial results', async () => {
    const sgClient = jest
      .fn()
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'f-1', season: 1 },
          { id: 'f-2', season: 2 }
        ]
      })
      .mockResolvedValueOnce({ fieldHourlySnapshots: null });

    await expect(
      SubgraphQueryUtil.allPaginatedSG(
        sgClient,
        '{ fieldHourlySnapshots { id season } }',
        '',
        '',
        { field: 'season', lastValue: 0, direction: 'asc' },
        'id',
        { pageSize: 2, retryDelayMs: 0 }
      )
    ).rejects.toThrow(/unexpected subgraph response/i);
  });

  test('throws cleanly on stall even after partial overlap between page 1 and page 2 (no alternating-ID loop)', async () => {
    // Reproduces Finding #1: Page 1=[A, B], Page 2=[B, C] (same cursor 2), Page 3=[B, C] -> must stall & throw!
    const sgClient = jest
      .fn()
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'A', season: 1 },
          { id: 'B', season: 2 }
        ]
      })
      .mockResolvedValue({
        fieldHourlySnapshots: [
          { id: 'B', season: 2 },
          { id: 'C', season: 2 }
        ]
      });

    await expect(
      SubgraphQueryUtil.allPaginatedSG(
        sgClient,
        '{ fieldHourlySnapshots { id season } }',
        '',
        '',
        { field: 'season', lastValue: 0, direction: 'asc' },
        'id',
        { pageSize: 2, retryDelayMs: 0 }
      )
    ).rejects.toThrow(/pagination stalled/i);
    expect(sgClient).toHaveBeenCalledTimes(3);
  });

  test('retries transient 503 errors per page without losing previous pages, and fails fast on 400', async () => {
    const sgClient = jest
      .fn()
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'f-1', season: 1 },
          { id: 'f-2', season: 2 }
        ]
      })
      .mockRejectedValueOnce(makeHttpError(503, 'Subgraph has not indexed up to the latest block'))
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'f-2', season: 2 },
          { id: 'f-3', season: 3 }
        ]
      })
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [{ id: 'f-3', season: 3 }]
      });

    const results = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ fieldHourlySnapshots { id season } }',
      '',
      '',
      { field: 'season', lastValue: 0, direction: 'asc' },
      'id',
      { pageSize: 2, maxRetries: 2, retryDelayMs: 0 }
    );

    expect(results.map((r) => r.season)).toEqual([1, 2, 3]);
    expect(sgClient).toHaveBeenCalledTimes(4);

    const badReqClient = jest.fn().mockRejectedValue(makeHttpError(400, 'Bad GraphQL query'));
    await expect(
      SubgraphQueryUtil.allPaginatedSG(
        badReqClient,
        '{ fieldHourlySnapshots { id season } }',
        '',
        '',
        { field: 'season', lastValue: 0, direction: 'asc' },
        'id',
        { pageSize: 2, maxRetries: 2, retryDelayMs: 0 }
      )
    ).rejects.toThrow('Bad GraphQL query');
    expect(badReqClient).toHaveBeenCalledTimes(1);
  });

  test('reconciles overlapping boundary rows with newer page values and validates every row id & final cursor', async () => {
    const sgClient = jest
      .fn()
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'A', season: 9, temperature: '1' },
          { id: 'B', season: 10, temperature: 'prior' }
        ]
      })
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [
          { id: 'B', season: 10, temperature: 'final' },
          { id: 'C', season: 11, temperature: '3' }
        ]
      })
      .mockResolvedValueOnce({
        fieldHourlySnapshots: [{ id: 'C', season: 11, temperature: '3' }]
      });

    const res = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      '{ fieldHourlySnapshots { id season temperature } }',
      '',
      '',
      { field: 'season', lastValue: 0, direction: 'asc' },
      'id',
      { pageSize: 2, retryDelayMs: 0 }
    );
    expect(res).toEqual([
      { id: 'A', season: 9, temperature: '1' },
      { id: 'B', season: 10, temperature: 'final' },
      { id: 'C', season: 11, temperature: '3' }
    ]);

    // Missing id on a non-first row throws instead of silently succeeding
    const missingIdClient = jest.fn().mockResolvedValueOnce({
      fieldHourlySnapshots: [
        { id: 'A', season: 1 },
        { season: 2 }
      ]
    });
    await expect(
      SubgraphQueryUtil.allPaginatedSG(
        missingIdClient,
        '{ fieldHourlySnapshots { id season } }',
        '',
        '',
        { field: 'season', lastValue: 0, direction: 'asc' },
        'id',
        { pageSize: 5, retryDelayMs: 0 }
      )
    ).rejects.toThrow(/identity column/i);

    // Missing cursor field on final row of a full page throws instead of silently truncating
    const missingCursorClient = jest.fn().mockResolvedValueOnce({
      fieldHourlySnapshots: [
        { id: 'A', season: 1 },
        { id: 'B' }
      ]
    });
    await expect(
      SubgraphQueryUtil.allPaginatedSG(
        missingCursorClient,
        '{ fieldHourlySnapshots { id season } }',
        '',
        '',
        { field: 'season', lastValue: 0, direction: 'asc' },
        'id',
        { pageSize: 2, retryDelayMs: 0 }
      )
    ).rejects.toThrow(/missing cursor field/i);
  });

  test('compareDecimalStrings preserves precision for scientific notation', () => {
    expect(SubgraphQueryUtil.compareDecimalStrings('1.00000000000000001e-8', '1.00000000000000002e-8')).toBeLessThan(0);
    expect(SubgraphQueryUtil.compareDecimalStrings('1.25e+4', '12500')).toBe(0);
    expect(SubgraphQueryUtil.compareDecimalStrings('-0.0', '0')).toBe(0);
  });

  test('aborts hung upstream requests via requestTimeoutMs and overallTimeoutMs', async () => {
    const signals = [];
    const hungClient = jest.fn(
      (_query, opts) =>
        new Promise(() => {
          signals.push(opts?.signal);
        })
    );

    await expect(
      SubgraphQueryUtil.allPaginatedSG(
        hungClient,
        '{ fieldHourlySnapshots { id season } }',
        '',
        '',
        { field: 'season', lastValue: 0, direction: 'asc' },
        'id',
        { maxRetries: 0, requestTimeoutMs: 25, overallTimeoutMs: 100 }
      )
    ).rejects.toThrow(/timed out|deadline/i);
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe('SubgraphCache', () => {
  const FIELD_ADDR = '0xd1a0d188e861ed9d15773a2f3574a2e94134ba8f';
  let redisStore;

  const setupIntrospection = () => {
    SubgraphCache.initialIntrospection = {
      pintostalk: {
        cache_fieldHourlySnapshots: {
          type: 'FieldHourlySnapshot',
          fields: [
            { name: 'id', typeName: 'ID!' },
            { name: 'season', typeName: 'Int!' },
            { name: 'temperature', typeName: 'BigDecimal!' },
            { name: 'podIndex', typeName: 'BigInt!' },
            { name: 'field', typeName: 'Field!' }
          ]
        },
        cache_siloHourlySnapshots: {
          type: 'SiloHourlySnapshot',
          fields: [
            { name: 'id', typeName: 'ID!' },
            { name: 'season', typeName: 'Int!' },
            { name: 'stalk', typeName: 'BigInt!' },
            { name: 'silo', typeName: 'Silo!' }
          ]
        }
      },
      exchange: {
        cache_wellHourlySnapshots: {
          type: 'WellHourlySnapshot',
          fields: [
            { name: 'id', typeName: 'ID!' },
            { name: 'season', typeName: 'Season!' },
            { name: 'well', typeName: 'Well!' }
          ]
        }
      }
    };
    SubgraphCache.introspectionDeployment = {
      pintostalk: 'QmDeploy1',
      exchange: 'QmExchange1'
    };
  };

  let originalSendWebhookMessage;

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    originalSendWebhookMessage = Discord.sendWebhookMessage;
    delete Discord.sendWebhookMessage;
    redisStore = new Map();
    redisClient.get.mockImplementation(async (key) => redisStore.get(key) ?? null);
    redisClient.set.mockImplementation(async (key, val) => {
      redisStore.set(key, val);
    });
    redisClient.scan.mockResolvedValue({ cursor: '0', keys: [] });
    redisClient.del.mockResolvedValue(0);

    SubgraphCache._inFlight.clear();
    SubgraphCache._redisReadsInFlight.clear();
    SubgraphCache._deploymentSwitchesInFlight.clear();
    SubgraphCache._lastRefreshedAt.clear();
    SubgraphCache._retryAfter.clear();
    SubgraphCache._cacheGeneration = {};
    SubgraphCache.REFRESH_COOLDOWN_MS = 10_000;
    SubgraphCache.FUTURE_SEASON_REFRESH_COOLDOWN_MS = 2_000;
    SubgraphCache.ERROR_BACKOFF_MS = 5_000;
    SubgraphCache.REDIS_OP_TIMEOUT_MS = 3_000;
    setupIntrospection();
  });

  afterEach(() => {
    if (originalSendWebhookMessage === undefined) {
      delete Discord.sendWebhookMessage;
    } else {
      Discord.sendWebhookMessage = originalSendWebhookMessage;
    }
  });

  test('normalizes season bounds into one deployment-versioned Redis key across Week, Month, All, and Current', async () => {
    const snapshots = Array.from({ length: 10 }, (_, idx) => ({
      id: `${FIELD_ADDR}-${idx + 1}`,
      season: idx + 1,
      temperature: String(5000 + idx)
    }));
    const beanstalkClient = jest.fn(async (_query, opts) => {
      opts?.onMeta?.({ deployment: 'QmDeploy1' });
      return { fieldHourlySnapshots: snapshots };
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const allRes = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 0, season_lte: 10, field: "${FIELD_ADDR}"`,
      ctx
    );
    expect(allRes).toHaveLength(10);
    expect(beanstalkClient).toHaveBeenCalledTimes(1);

    const weekRes = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 7, season_lte: 10, field: "${FIELD_ADDR}"`,
      ctx
    );
    const currentRes = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `field: "${FIELD_ADDR}", season_gte: 10, season_lte: 10`,
      ctx
    );
    const exactRes = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season: 5, field: "${FIELD_ADDR}"`,
      ctx
    );

    expect(weekRes.map((r) => r.season)).toEqual([7, 8, 9, 10]);
    expect(currentRes.map((r) => r.season)).toEqual([10]);
    expect(exactRes.map((r) => r.season)).toEqual([5]);
    expect(beanstalkClient).toHaveBeenCalledTimes(1);
    expect(Array.from(redisStore.keys())).toEqual([
      `sg:pintostalk:QmDeploy1:cache_fieldHourlySnapshots:field: "${FIELD_ADDR}"`
    ]);
  });

  test('requires explicit exact entity predicate before lifting season bounds on per-farmer tables', () => {
    // Non-entity predicate like stalk_gt: "0" must NOT trigger cache-lifting
    const nonEntityFilter = SubgraphCache._normalizeWhere(
      'cache_siloHourlySnapshots',
      'season: 18194, stalk_gt: "0"'
    );
    expect(nonEntityFilter.rangeFilters).toBeNull();
    expect(nonEntityFilter.cacheWhere).toContain('season: 18194');
    expect(nonEntityFilter.cacheWhere).toContain('stalk_gt: "0"');

    // Empty baseWhere must NOT lift either
    const unfiltered = SubgraphCache._normalizeWhere(
      'cache_siloHourlySnapshots',
      'season_gte: 18194, season_lte: 18195'
    );
    expect(unfiltered.rangeFilters).toBeNull();

    // Exact entity filter (`silo: "0x..."`) DOES lift cleanly
    const entityFiltered = SubgraphCache._normalizeWhere(
      'cache_siloHourlySnapshots',
      `season_gte: 0, season_lte: 18195, silo: "${FIELD_ADDR}", stalk_gt: 0`
    );
    expect(entityFiltered.cacheWhere).toBe(`silo: "${FIELD_ADDR}", stalk_gt: 0`);
    expect(entityFiltered.rangeFilters).toEqual({
      field: 'season',
      bounds: { gte: 0, lte: 18195 }
    });

    // Unqualified cache_fieldHourlySnapshots (no `field:`) must NOT lift (H1)
    const unqualifiedField = SubgraphCache._normalizeWhere('cache_fieldHourlySnapshots', 'season: 18300');
    expect(unqualifiedField.rangeFilters).toBeNull();
    expect(unqualifiedField.cacheWhere).toBe('season: 18300');
  });

  test('lifts nested season_ bounds and filters end-to-end for exchange subgraph queries', async () => {
    const normalized = SubgraphCache._normalizeWhere(
      'cache_wellHourlySnapshots',
      'season_: { season_gte: 100, season_lte: 200 }, well: "0xwell"'
    );
    expect(normalized.cacheWhere).toBe('well: "0xwell"');
    expect(normalized.rangeFilters).toEqual({
      field: 'season',
      bounds: { gte: 100, lte: 200 }
    });

    const basinClient = jest.fn(async (_query, opts) => {
      opts?.onMeta?.({ deployment: 'QmExchange1' });
      return {
        wellHourlySnapshots: [
          { id: 'w-99', season: { season: 99 } },
          { id: 'w-150', season: { season: 150 } },
          { id: 'w-201', season: { season: 201 } }
        ]
      };
    });
    const res = await SubgraphCache.get(
      'cache_wellHourlySnapshots',
      'season_: { season_gte: 100, season_lte: 200 }, well: "0xwell"',
      { SG: { BASIN: basinClient } }
    );
    expect(res).toEqual([{ id: 'w-150', season: 150 }]);
  });

  test('replaces refreshed interval to deduplicate multi-row seasons and remove rows that stopped matching filter', async () => {
    const key = SubgraphCache._buildCacheKey('pintostalk', 'cache_fieldHourlySnapshots', '', 'QmDeploy1');
    redisStore.set(
      key,
      JSON.stringify([
        { id: 'fieldA-99', season: 99, temperature: '9' },
        { id: 'fieldA-100', season: 100, temperature: '10' },
        { id: 'fieldB-100', season: 100, temperature: '20' },
        { id: 'fieldA-100', season: 100, temperature: '10' } // pre-existing duplicate
      ])
    );

    // Refresh from season 100: fieldB-100 disappeared from results, fieldA-100 updated, fieldA-101 added
    const beanstalkClient = jest.fn(async (_query, opts) => {
      opts?.onMeta?.({ deployment: 'QmDeploy1' });
      return {
        fieldHourlySnapshots: [
          { id: 'fieldA-100', season: 100, temperature: '11' },
          { id: 'fieldA-101', season: 101, temperature: '12' }
        ]
      };
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const res = await SubgraphCache.get('cache_fieldHourlySnapshots', '', ctx);
    expect(res).toEqual([
      { id: 'fieldA-99', season: 99, temperature: '9' },
      { id: 'fieldA-100', season: 100, temperature: '11' },
      { id: 'fieldA-101', season: 101, temperature: '12' }
    ]);
  });

  test('coalesces concurrent warm Redis reads and upstream refreshes (1 Redis GET + 1 subgraph call across 10 callers)', async () => {
    const key = SubgraphCache._buildCacheKey(
      'pintostalk',
      'cache_fieldHourlySnapshots',
      `field: "${FIELD_ADDR}"`,
      'QmDeploy1'
    );
    redisStore.set(
      key,
      JSON.stringify([
        { id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' },
        { id: `${FIELD_ADDR}-2`, season: 2, temperature: '200' }
      ])
    );

    let resolveSubgraph;
    const beanstalkClient = jest.fn(
      (_query, opts) =>
        new Promise((resolve) => {
          resolveSubgraph = (data) => {
            opts?.onMeta?.({ deployment: 'QmDeploy1' });
            resolve(data);
          };
        })
    );
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const promises = Array.from({ length: 10 }, () =>
      SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 3, field: "${FIELD_ADDR}"`, ctx)
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    resolveSubgraph({
      fieldHourlySnapshots: [
        { id: `${FIELD_ADDR}-2`, season: 2, temperature: '200' },
        { id: `${FIELD_ADDR}-3`, season: 3, temperature: '300' }
      ]
    });

    const results = await Promise.all(promises);
    expect(redisClient.get).toHaveBeenCalledTimes(1);
    expect(beanstalkClient).toHaveBeenCalledTimes(1);
    expect(redisClient.set).toHaveBeenCalledWith(
      key,
      expect.any(String),
      { EX: SubgraphCache.CACHE_TTL_SECONDS }
    );
    for (const r of results) {
      expect(r.map((x) => x.season)).toEqual([1, 2, 3]);
    }
  });

  test('rejects missing x-deployment header when deployment identity is known (M4)', async () => {
    const beanstalkClient = jest.fn(async (_query, opts) => {
      opts?.onMeta?.({ deployment: null });
      return { fieldHourlySnapshots: [{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' }] };
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    await expect(
      SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`, ctx)
    ).rejects.toThrow(/missing x-deployment/i);
  });

  test('coalesces concurrent cold requests into one subgraph fetch (single-flight)', async () => {
    let resolveSubgraph;
    const beanstalkClient = jest.fn(
      (_query, opts) =>
        new Promise((resolve) => {
          resolveSubgraph = (data) => {
            opts?.onMeta?.({ deployment: 'QmDeploy1' });
            resolve(data);
          };
        })
    );
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const p1 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 3, field: "${FIELD_ADDR}"`, ctx);
    const p2 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 2, season_lte: 3, field: "${FIELD_ADDR}"`, ctx);
    const p3 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 3, season_lte: 3, field: "${FIELD_ADDR}"`, ctx);

    await new Promise((r) => setImmediate(r));
    resolveSubgraph({
      fieldHourlySnapshots: [
        { id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' },
        { id: `${FIELD_ADDR}-2`, season: 2, temperature: '200' },
        { id: `${FIELD_ADDR}-3`, season: 3, temperature: '300' }
      ]
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(beanstalkClient).toHaveBeenCalledTimes(1);
    expect(r1.map((r) => r.season)).toEqual([1, 2, 3]);
    expect(r2.map((r) => r.season)).toEqual([2, 3]);
    expect(r3.map((r) => r.season)).toEqual([3]);
  });

  test('applies failure backoff uniformly to both ordinary and newer-season requests when serving warm cache', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const key = SubgraphCache._buildCacheKey(
      'pintostalk',
      'cache_fieldHourlySnapshots',
      `field: "${FIELD_ADDR}"`,
      'QmDeploy1'
    );
    redisStore.set(
      key,
      JSON.stringify([
        { id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' },
        { id: `${FIELD_ADDR}-2`, season: 2, temperature: '200' }
      ])
    );

    const execSpy = jest.spyOn(SubgraphQueryUtil, '_executeWithRetry').mockRejectedValue(makeHttpError(503));
    const ctx = { SG: { BEANSTALK: jest.fn() } };

    // First request fails upstream -> serves warm cache and sets dedicated _retryAfter backoff
    const r1 = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 1, season_lte: 3, field: "${FIELD_ADDR}"`,
      ctx
    );
    // Immediate subsequent requests for uncached newer season 3 MUST honor backoff (0 extra upstream calls)
    const r2 = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 1, season_lte: 3, field: "${FIELD_ADDR}"`,
      ctx
    );
    const r3 = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 1, season_lte: 2, field: "${FIELD_ADDR}"`,
      ctx
    );

    expect(r1.map((r) => r.season)).toEqual([1, 2]);
    expect(r2.map((r) => r.season)).toEqual([1, 2]);
    expect(r3.map((r) => r.season)).toEqual([1, 2]);
    expect(execSpy).toHaveBeenCalledTimes(1);

    // Cold miss rethrows when subgraph fails
    redisStore.clear();
    SubgraphCache._retryAfter.clear();
    await expect(
      SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 2, field: "${FIELD_ADDR}"`, ctx)
    ).rejects.toThrow(/503/);
    warnSpy.mockRestore();
  });

  test('degrades cleanly on Redis failures and does not mark cooldown fresh if Redis write failed', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    redisClient.get.mockRejectedValue(new Error('Redis disconnected'));
    redisClient.set.mockRejectedValue(new Error('Redis disconnected'));

    const beanstalkClient = jest.fn(async (_query, opts) => {
      opts?.onMeta?.({ deployment: 'QmDeploy1' });
      return {
        fieldHourlySnapshots: [{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' }]
      };
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const res = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`,
      ctx
    );
    expect(res).toEqual([{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' }]);
    expect(SubgraphCache._lastRefreshedAt.size).toBe(0);
    warnSpy.mockRestore();
  });

  test('restarts cleanly on mid-pagination deployment change without mixing deployments and swallows webhook errors', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    Discord.sendWebhookMessage = jest.fn().mockRejectedValue(new Error('webhook down'));

    // Cold request: page 1 returns 1000 rows from QmDeploy1, page 2 returns QmDeploy2 -> must restart from 0 under QmDeploy2!
    let callNum = 0;
    const beanstalkClient = jest.fn(async (query, opts) => {
      callNum += 1;
      const { map } = extractWhereFromQuery(query);
      if (callNum === 1) {
        opts?.onMeta?.({ deployment: 'QmDeploy1' });
        return {
          fieldHourlySnapshots: Array.from({ length: 1000 }, (_, i) => ({
            id: `old-${i + 1}`,
            season: i + 1,
            temperature: '100'
          }))
        };
      }
      if (callNum === 2) {
        opts?.onMeta?.({ deployment: 'QmDeploy2' });
        return {
          fieldHourlySnapshots: [{ id: 'new-1001', season: 1001, temperature: '200' }]
        };
      }
      // Restarted full fetch from season_gte: 0 under QmDeploy2
      expect(map.season_gte).toBe(0);
      opts?.onMeta?.({ deployment: 'QmDeploy2' });
      return {
        fieldHourlySnapshots: [
          { id: 'new-1', season: 1, temperature: '200' },
          { id: 'new-2', season: 2, temperature: '250' }
        ]
      };
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const res = await SubgraphCache.get(
      'cache_fieldHourlySnapshots',
      `season_gte: 0, season_lte: 2000, field: "${FIELD_ADDR}"`,
      ctx
    );

    expect(res).toEqual([
      { id: 'new-1', season: 1, temperature: '200' },
      { id: 'new-2', season: 2, temperature: '250' }
    ]);
    expect(SubgraphCache.introspectionDeployment.pintostalk).toBe('QmDeploy2');
    expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(1);
    expect(redisStore.has(`sg:pintostalk:QmDeploy2:cache_fieldHourlySnapshots:field: "${FIELD_ADDR}"`)).toBe(true);
    expect(redisStore.has(`sg:pintostalk:QmDeploy1:cache_fieldHourlySnapshots:field: "${FIELD_ADDR}"`)).toBe(false);
    await new Promise((r) => setImmediate(r));
    errorSpy.mockRestore();
  });

  test('in-flight refresh started before clear() cannot resurrect stale data after invalidation', async () => {
    const oldKey = SubgraphCache._buildCacheKey('pintostalk', 'cache_fieldHourlySnapshots', '', 'QmDeploy1');
    let resolvePage;
    const beanstalkClient = jest.fn(
      (_query, opts) =>
        new Promise((resolve) => {
          resolvePage = (data) => {
            opts?.onMeta?.({ deployment: 'QmDeploy1' });
            resolve(data);
          };
        })
    );
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const pendingRefresh = SubgraphCache.get('cache_fieldHourlySnapshots', '', ctx);
    await new Promise((r) => setImmediate(r));

    // Simulate multi-cursor SCAN during clear()
    let resolveSecondScan;
    redisClient.scan
      .mockResolvedValueOnce({ cursor: '1', keys: [oldKey] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondScan = resolve;
          })
      );

    const clearPromise = SubgraphCache.clear('pintostalk');
    await new Promise((r) => setImmediate(r));

    // Old refresh finishes while clear() is still scanning -> detects invalidation & restarts cleanly
    // instead of writing stale pre-clear data back to Redis!
    beanstalkClient.mockImplementationOnce(async (_query, opts) => {
      opts?.onMeta?.({ deployment: 'QmDeploy1' });
      return { fieldHourlySnapshots: [{ id: 'fresh-after-clear', season: 1, temperature: '999' }] };
    });
    resolvePage({ fieldHourlySnapshots: [{ id: 'stale-1', season: 1, temperature: '1' }] });
    const refreshed = await pendingRefresh;

    resolveSecondScan({ cursor: '0', keys: [] });
    await clearPromise;

    expect(refreshed).toEqual([{ id: 'fresh-after-clear', season: 1, temperature: '999' }]);
    expect(redisStore.get(oldKey)).not.toContain('stale-1');
  });

  test('serializes concurrent A->B and A->C deployment switches so memory and Redis always agree', async () => {
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();
    SubgraphCache.introspectionDeployment.pintostalk = 'QmDeployA';

    let scanCalls = 0;
    redisClient.scan.mockImplementation(async () => {
      scanCalls += 1;
      if (scanCalls === 1) {
        return { cursor: '42', keys: ['sg:pintostalk:QmDeployA:x'] };
      }
      return { cursor: '0', keys: [] };
    });

    const [first, second] = await Promise.all([
      SubgraphCache._switchDeployment('pintostalk', 'QmDeployB', 'QmDeployA'),
      SubgraphCache._switchDeployment('pintostalk', 'QmDeployC', 'QmDeployA')
    ]);

    expect([first, second]).toEqual([true, false]);
    expect(SubgraphCache.introspectionDeployment.pintostalk).toBe('QmDeployB');
    expect(redisStore.get('sg-deployment:pintostalk')).toBe('QmDeployB');
  });

  test('concurrent waiters restart cleanly when cache is invalidated mid-refresh (even if old fetch fails)', async () => {
    const oldKey = SubgraphCache._buildCacheKey(
      'pintostalk',
      'cache_fieldHourlySnapshots',
      `field: "${FIELD_ADDR}"`,
      'QmDeploy1'
    );
    redisStore.set(oldKey, JSON.stringify([{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' }]));

    let rejectOld;
    let calls = 0;
    const beanstalkClient = jest.fn((_query, opts) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_, reject) => {
          rejectOld = reject;
        });
      }
      opts?.onMeta?.({ deployment: 'QmDeploy2' });
      return Promise.resolve({
        fieldHourlySnapshots: [{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '200' }]
      });
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    const p1 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`, ctx);
    const p2 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`, ctx);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Another query switches deployment to QmDeploy2 while p1/p2 are in flight under QmDeploy1
    await SubgraphCache._switchDeployment('pintostalk', 'QmDeploy2', 'QmDeploy1');
    // Old QmDeploy1 request fails -> neither p1 nor p2 may return stale QmDeploy1 cache; both restart on QmDeploy2
    rejectOld(makeHttpError(400, 'old deployment failed'));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual([{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '200' }]);
    expect(r2).toEqual([{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '200' }]);
  });

  test('delayed A->B deployment response does not roll back newer active deployment C (M2)', async () => {
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();
    SubgraphCache.introspectionDeployment.pintostalk = 'QmDeployA';

    // Simulate deployment C already superseding A before delayed A->B switch runs
    SubgraphCache.introspectionDeployment.pintostalk = 'QmDeployC';
    const switched = await SubgraphCache._switchDeployment('pintostalk', 'QmDeployB', 'QmDeployA');
    expect(switched).toBe(false);
    expect(SubgraphCache.introspectionDeployment.pintostalk).toBe('QmDeployC');
    expect(Discord.sendWebhookMessage).not.toHaveBeenCalled();
  });

  test('detects schema-breaking deployment change from GraphQL error response headers instead of serving stale cache (M3)', async () => {
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();
    const oldKey = SubgraphCache._buildCacheKey(
      'pintostalk',
      'cache_fieldHourlySnapshots',
      `field: "${FIELD_ADDR}"`,
      'QmDeploy1'
    );
    redisStore.set(oldKey, JSON.stringify([{ id: `${FIELD_ADDR}-1`, season: 1, temperature: '100' }]));

    let call = 0;
    const beanstalkClient = jest.fn(async (_query, opts) => {
      call += 1;
      if (call === 1) {
        opts?.onMeta?.({ deployment: 'QmDeploy2' });
        throw makeHttpError(400, 'Cannot query field removedField on type FieldHourlySnapshot');
      }
      opts?.onMeta?.({ deployment: 'QmDeploy2' });
      throw makeHttpError(400, 'Cannot query field removedField on type FieldHourlySnapshot');
    });

    await expect(
      SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`, {
        SG: { BEANSTALK: beanstalkClient }
      })
    ).rejects.toThrow(/removedField/);

    expect(SubgraphCache.introspectionDeployment.pintostalk).toBe('QmDeploy2');
    expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(1);
  });

  test('deployment restart coalesces concurrent waiters under the new deployment key without racing (M1)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();

    let resolveNewFetch;
    let calls = 0;
    const beanstalkClient = jest.fn((query, opts) => {
      calls += 1;
      if (calls === 1) {
        opts?.onMeta?.({ deployment: 'QmDeploy2' });
        return Promise.resolve({ fieldHourlySnapshots: [{ id: 'n-1', season: 1, temperature: '1' }] });
      }
      return new Promise((resolve) => {
        resolveNewFetch = () => {
          opts?.onMeta?.({ deployment: 'QmDeploy2' });
          resolve({ fieldHourlySnapshots: [{ id: 'n-1', season: 1, temperature: '777' }] });
        };
      });
    });
    const ctx = { SG: { BEANSTALK: beanstalkClient } };

    // Two concurrent requests start under QmDeploy1 and hit QmDeploy2 -> both switch & share 1 QmDeploy2 fetch
    const p1 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`, ctx);
    const p2 = SubgraphCache.get('cache_fieldHourlySnapshots', `season_gte: 1, season_lte: 1, field: "${FIELD_ADDR}"`, ctx);
    await new Promise((r) => setTimeout(r, 15));
    expect(SubgraphCache.introspectionDeployment.pintostalk).toBe('QmDeploy2');
    resolveNewFetch();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(2);
    expect(r1).toEqual([{ id: 'n-1', season: 1, temperature: '777' }]);
    expect(r2).toEqual([{ id: 'n-1', season: 1, temperature: '777' }]);
    errorSpy.mockRestore();
  });

  test('GraphQLSchema resolver sorts accurately by GraphQL type (BigInt, BigDecimal, Int) without mutating and respects first: 0', async () => {
    const shared = [
      { id: 'a-1', season: 1, temperature: '10.05', podIndex: '9007199254740993' },
      { id: 'a-3', season: 3, temperature: '10.5', podIndex: '9007199254740992' },
      { id: 'a-2', season: 2, temperature: '2.1', podIndex: '9007199254740994' }
    ];
    jest.spyOn(SubgraphCache, 'introspect').mockImplementation(async (sgName) => {
      if (sgName === 'pintostalk') {
        return {
          cache_fieldHourlySnapshots: {
            type: 'FieldHourlySnapshot',
            fields: [
              { name: 'id', typeName: 'ID!' },
              { name: 'season', typeName: 'Int!' },
              { name: 'temperature', typeName: 'BigDecimal!' },
              { name: 'podIndex', typeName: 'BigInt!' }
            ]
          }
        };
      }
      return {};
    });
    jest.spyOn(SubgraphCache, 'get').mockResolvedValue(shared);

    const { resolvers } = await GraphQLSchema.getTypeDefsAndResolvers();

    const byBigIntAsc = await resolvers.Query.cache_fieldHourlySnapshots(null, {
      where: '',
      orderBy: 'podIndex',
      orderDirection: 'asc',
      first: 1
    });
    expect(byBigIntAsc.map((r) => r.podIndex)).toEqual(['9007199254740992']);

    const byBigDecimalDesc = await resolvers.Query.cache_fieldHourlySnapshots(null, {
      where: '',
      orderBy: 'temperature',
      orderDirection: 'desc'
    });
    expect(byBigDecimalDesc.map((r) => r.temperature)).toEqual(['10.5', '10.05', '2.1']);

    const emptyFirst = await resolvers.Query.cache_fieldHourlySnapshots(null, {
      where: '',
      orderBy: 'season',
      orderDirection: 'asc',
      first: 0
    });
    expect(emptyFirst).toEqual([]);

    // Original array returned by SubgraphCache.get was never mutated
    expect(shared.map((r) => r.season)).toEqual([1, 3, 2]);
  });
});
