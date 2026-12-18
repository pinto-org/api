jest.mock('../src/datasources/redis-client', () => ({
  scan: jest.fn(),
  del: jest.fn(),
  get: jest.fn(),
  set: jest.fn(),
  on: jest.fn()
}));

const http = require('http');
const EnvUtil = require('../src/utils/env');
EnvUtil.getGraphKey = jest.fn().mockReturnValue('test-graph-key');
const { appStartup } = require('../src/app');
const { C } = require('../src/constants/runtime-constants');
const AlchemyUtil = require('../src/datasources/alchemy');
const redisClient = require('../src/datasources/redis-client');
const StartupSeeder = require('../src/repository/postgres/startup-seeders/startup-seeder');
const SubgraphCache = require('../src/repository/subgraph/subgraph-cache');
const initGraphql = require('../src/routes/graphql/init');
const CronSchedule = require('../src/scheduled/cron-schedule');
const WebsocketTaskTrigger = require('../src/scheduled/websocket');
const Discord = require('../src/utils/discord');

function request(server, method, path) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request({ hostname: '127.0.0.1', port, method, path }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('App startup resilience', () => {
  let activeServers = [];

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    delete Discord.sendWebhookMessage;
    EnvUtil.getEnabledCronJobs.mockReturnValue([]);
    EnvUtil.getEnabledChains.mockReturnValue(['base']);
    EnvUtil.isChainEnabled.mockReturnValue(true);
    EnvUtil.defaultChain.mockReturnValue('base');
    AlchemyUtil.ready = jest.fn().mockResolvedValue();
    AlchemyUtil.alchemyForChain = jest.fn().mockReturnValue(undefined);
    jest.spyOn(CronSchedule, 'activateJobs').mockImplementation(() => {});
    jest.spyOn(StartupSeeder, 'seedDatabase').mockResolvedValue();
  });

  afterEach(async () => {
    while (activeServers.length > 0) {
      const server = activeServers.pop();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('Serves /healthcheck even when GraphQL, Alchemy, cron, seeder, and Websocket startup fail', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();
    EnvUtil.getEnabledCronJobs.mockReturnValue(['tractor']);
    AlchemyUtil.ready.mockRejectedValueOnce('alchemy non-error rejection');
    jest.spyOn(CronSchedule, 'activateJobs').mockImplementation(() => {
      throw new Error('cron failed');
    });
    jest.spyOn(StartupSeeder, 'seedDatabase').mockRejectedValueOnce(new Error('seeder failed'));
    jest.spyOn(initGraphql, 'createGraphqlMiddleware').mockRejectedValue(new Error('subgraph timeout'));
    jest.spyOn(WebsocketTaskTrigger, 'listen').mockRejectedValue(new Error('ws init failed'));

    const { server } = await appStartup({ port: 0 });
    activeServers.push(server);

    const health = await request(server, 'GET', '/healthcheck');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toBe('healthy');

    await new Promise((resolve) => setImmediate(resolve));

    const gql = await request(server, 'POST', '/graphql');
    expect(gql.status).toBe(503);
    expect(gql.headers['retry-after']).toBe('30');
    expect(JSON.parse(gql.body).message).toMatch(/temporarily unavailable/i);

    expect(Discord.sendWebhookMessage).toHaveBeenCalledWith(expect.stringContaining('AlchemyUtil.ready(base) failed: alchemy non-error rejection'));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledWith(expect.stringContaining('activateJobs failed: cron failed'));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledWith(expect.stringContaining('StartupSeeder failed: seeder failed'));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledWith(expect.stringContaining('GraphQL initialization failed'));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledWith(expect.stringContaining('WebsocketTaskTrigger failed on startup: ws init failed'));
    errorSpy.mockRestore();
  });

  test('Times out hung GraphQL init, stops stale late-resolving middleware, deduplicates retries/alerts within cooldown, and recovers after cooldown', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();
    let resolveStaleInit;
    const staleStopSpy = jest.fn().mockResolvedValue();
    const createSpy = jest
      .spyOn(initGraphql, 'createGraphqlMiddleware')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleInit = resolve;
          })
      )
      .mockResolvedValueOnce(async (ctx) => {
        ctx.status = 200;
        ctx.body = { data: { recovered: true } };
      });
    jest.spyOn(WebsocketTaskTrigger, 'listen').mockResolvedValue();

    const { server } = await appStartup({
      port: 0,
      graphqlInitTimeoutMs: 40,
      graphqlRetryCooldownMs: 250
    });
    activeServers.push(server);

    // Concurrent requests while initial hung attempt is in flight trigger no duplicate init
    const [r1, r2] = await Promise.all([request(server, 'POST', '/graphql'), request(server, 'POST', '/graphql')]);
    expect(r1.status).toBe(503);
    expect(r2.status).toBe(503);
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Wait for init timeout (40ms) to fire, still well inside 250ms cooldown
    await new Promise((resolve) => setTimeout(resolve, 75));
    const duringCooldown = await request(server, 'POST', '/graphql');
    expect(duringCooldown.status).toBe(503);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(1);
    expect(Discord.sendWebhookMessage).toHaveBeenCalledWith(expect.stringContaining('timed out'));

    // If the timed-out attempt eventually resolves, its stale ApolloServer is stopped instead of leaking
    const staleMiddleware = async () => {};
    staleMiddleware.stop = staleStopSpy;
    resolveStaleInit(staleMiddleware);
    await new Promise((resolve) => setImmediate(resolve));
    expect(staleStopSpy).toHaveBeenCalledTimes(1);

    // Wait for cooldown to expire, next request kicks off retry and recovers
    await new Promise((resolve) => setTimeout(resolve, 220));
    const triggerRetry = await request(server, 'POST', '/graphql');
    expect(triggerRetry.status).toBe(503);
    expect(createSpy).toHaveBeenCalledTimes(2);

    await new Promise((resolve) => setImmediate(resolve));
    const afterRecovery = await request(server, 'POST', '/graphql');
    expect(afterRecovery.status).toBe(200);
    expect(JSON.parse(afterRecovery.body)).toEqual({ data: { recovered: true } });
    errorSpy.mockRestore();
  });

  test('Rejects appStartup cleanly on HTTP port bind error (EADDRINUSE)', async () => {
    jest.spyOn(initGraphql, 'createGraphqlMiddleware').mockResolvedValue(async (ctx) => {
      ctx.status = 200;
    });
    jest.spyOn(WebsocketTaskTrigger, 'listen').mockResolvedValue();

    const { server: firstServer } = await appStartup({ port: 0 });
    activeServers.push(firstServer);
    const usedPort = firstServer.address().port;

    await expect(appStartup({ port: usedPort })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  test('C().WS returns undefined instead of throwing when Alchemy instance is absent', () => {
    AlchemyUtil.alchemyForChain.mockReturnValue(undefined);
    expect(C('base').WS).toBeUndefined();
  });

  test('SubgraphCache.clear passes keys array to redisClient.del and handles numeric cursor 0', async () => {
    redisClient.scan
      .mockResolvedValueOnce({ cursor: '12', keys: ['sg:pintostalk:k1', 'sg:pintostalk:k2'] })
      .mockResolvedValueOnce({ cursor: 0, keys: ['sg:pintostalk:k3'] });
    redisClient.del.mockResolvedValue(1);

    await SubgraphCache.clear('pintostalk');

    expect(redisClient.del).toHaveBeenNthCalledWith(1, ['sg:pintostalk:k1', 'sg:pintostalk:k2']);
    expect(redisClient.del).toHaveBeenNthCalledWith(2, ['sg:pintostalk:k3']);
  });

  test('Real redis-client uses disableOfflineQueue, deduplicates error alerts until ready, and degrades on invalid URL', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    Discord.sendWebhookMessage = jest.fn().mockResolvedValue();
    EnvUtil.getRedisUrl.mockReturnValue('redis://redis:6379');
    const handlers = {};
    const mockClient = {
      on: jest.fn((event, fn) => {
        handlers[event] = fn;
      }),
      connect: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED'))
    };
    const createClient = jest.fn().mockReturnValue(mockClient);

    jest.isolateModules(() => {
      jest.doMock('redis', () => ({ createClient }));
      jest.unmock('../src/datasources/redis-client');
      require('../src/datasources/redis-client');
    });

    expect(createClient).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'redis://redis:6379',
        disableOfflineQueue: true
      })
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(1);

    // Subsequent errors while down do not spam Discord
    handlers.error(new Error('still down'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(1);

    // After ready resets flag, a new error alerts once again
    handlers.ready();
    handlers.error(new Error('down again'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Discord.sendWebhookMessage).toHaveBeenCalledTimes(2);

    // Synchronous createClient failure degrades cleanly instead of crashing module load
    let degradedClient;
    EnvUtil.getRedisUrl.mockReturnValue('bad://url');
    jest.isolateModules(() => {
      jest.doMock('redis', () => ({
        createClient: () => {
          throw new Error('Invalid protocol');
        }
      }));
      jest.unmock('../src/datasources/redis-client');
      degradedClient = require('../src/datasources/redis-client');
    });
    await expect(degradedClient.get('any')).rejects.toThrow('Invalid protocol');
    errorSpy.mockRestore();
  });

  test('Real AlchemyUtil initializes Alchemy WS with CUSTOM_RPC in prod, but skips it for local RPC or missing key', () => {
    const loadAlchemy = ({ customRpc, apiKey, isLocal }) => {
      EnvUtil.getEnabledChains.mockReturnValue(['base']);
      EnvUtil.getCustomRpcUrl = jest.fn().mockReturnValue(customRpc);
      EnvUtil.getAlchemyKey.mockReturnValue(apiKey);
      EnvUtil.isLocalRpc.mockReturnValue(isLocal);

      const AlchemyCtor = jest.fn().mockImplementation((cfg) => ({ ws: { cfg } }));
      let AlchemyUtilReal;
      jest.isolateModules(() => {
        jest.doMock('alchemy-sdk', () => ({ Alchemy: AlchemyCtor }));
        jest.unmock('../src/datasources/alchemy');
        AlchemyUtilReal = require('../src/datasources/alchemy');
      });
      return { AlchemyUtilReal, AlchemyCtor };
    };

    const prodCustomWithKey = loadAlchemy({
      customRpc: 'https://custom-rpc.example',
      apiKey: 'live-key',
      isLocal: false
    });
    expect(prodCustomWithKey.AlchemyCtor).toHaveBeenCalledTimes(1);
    expect(prodCustomWithKey.AlchemyUtilReal.alchemyForChain('base')).toBeDefined();

    const localForkWithKey = loadAlchemy({
      customRpc: 'http://127.0.0.1:8545',
      apiKey: 'live-key',
      isLocal: true
    });
    expect(localForkWithKey.AlchemyCtor).not.toHaveBeenCalled();
    expect(localForkWithKey.AlchemyUtilReal.alchemyForChain('base')).toBeUndefined();

    const customWithoutKey = loadAlchemy({
      customRpc: 'https://custom-rpc.example',
      apiKey: undefined,
      isLocal: false
    });
    expect(customWithoutKey.AlchemyCtor).not.toHaveBeenCalled();
    expect(customWithoutKey.AlchemyUtilReal.alchemyForChain('base')).toBeUndefined();
  });

  test('Aborted SubgraphCache.introspect does not mutate Redis cache or deployment metadata', async () => {
    const CommonSubgraphRepository = require('../src/repository/subgraph/common-subgraph');
    const controller = new AbortController();
    jest.spyOn(CommonSubgraphRepository, 'introspect').mockImplementation(async () => {
      controller.abort();
      return {
        deployment: 'QmStaleDeployment',
        schema: { types: [{ kind: 'OBJECT', name: 'Query', fields: [] }] }
      };
    });
    const clearSpy = jest.spyOn(SubgraphCache, 'clear').mockResolvedValue();
    const prevDeployment = SubgraphCache.introspectionDeployment.pintostalk;

    await expect(SubgraphCache.introspect('pintostalk', { signal: controller.signal })).rejects.toThrow(
      'GraphQL initialization aborted'
    );
    expect(clearSpy).not.toHaveBeenCalled();
    expect(redisClient.set).not.toHaveBeenCalled();
    expect(SubgraphCache.introspectionDeployment.pintostalk).toBe(prevDeployment);
  });

  test('Aborted SubgraphCache._newDeploymentDetected during Redis SCAN skips DEL and SET', async () => {
    const controller = new AbortController();
    redisClient.scan.mockImplementationOnce(async () => {
      controller.abort();
      return { cursor: '0', keys: ['sg:pintostalk:k1'] };
    });

    await expect(
      SubgraphCache._newDeploymentDetected('pintostalk', 'QmStale', { signal: controller.signal })
    ).rejects.toThrow('GraphQL initialization aborted');
    expect(redisClient.del).not.toHaveBeenCalled();
    expect(redisClient.set).not.toHaveBeenCalled();
  });

  test('Real EnvUtil.isLocalRpc handles undefined NODE_ENV without throwing', () => {
    const trackedKeys = ['NODE_ENV', 'ENABLED_CHAINS', 'SG_BEANSTALK', 'SG_BEAN', 'SG_BASIN', 'REDIS_URL', 'CUSTOM_RPC'];
    const saved = Object.fromEntries(trackedKeys.map((k) => [k, process.env[k]]));
    try {
      delete process.env.NODE_ENV;
      process.env.ENABLED_CHAINS = 'base';
      process.env.SG_BEANSTALK = 'pintostalk';
      process.env.SG_BEAN = 'pinto';
      process.env.SG_BASIN = 'exchange';
      process.env.REDIS_URL = 'redis://localhost:6379';
      process.env.CUSTOM_RPC = 'https://custom-rpc.example';
      let RealEnvUtil;
      jest.isolateModules(() => {
        jest.unmock('alchemy-sdk');
        jest.unmock('../src/utils/env');
        RealEnvUtil = require('../src/utils/env');
      });
      expect(RealEnvUtil.isLocalRpc('base')).toBe(false);
    } finally {
      for (const k of trackedKeys) {
        if (saved[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = saved[k];
        }
      }
    }
  });
});
