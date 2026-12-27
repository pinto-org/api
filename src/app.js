const priceRoutes = require('./routes/price-routes.js');
const exchangeRoutes = require('./routes/exchange-routes.js');
const siloRoutes = require('./routes/silo-routes.js');
const snapshotRoutes = require('./routes/snapshot-routes.js');
const tractorRoutes = require('./routes/tractor-routes.js');
const fieldRoutes = require('./routes/field-routes.js');
const proxyRoutes = require('./routes/proxy-routes.js');
const seasonRoutes = require('./routes/season-routes.js');
const inflowRoutes = require('./routes/inflow-routes.js');
const initGraphql = require('./routes/graphql/init.js');

const Koa = require('koa');
const { bodyParser } = require('@koa/bodyparser');
const Router = require('@koa/router');
const cors = require('@koa/cors');
const CronSchedule = require('./scheduled/cron-schedule.js');
const { sequelize } = require('./repository/postgres/models/index.js');
const { formatBigintDecimal } = require('./utils/bigint.js');
const AsyncContext = require('./utils/async/context.js');
const EnvUtil = require('./utils/env.js');
const ChainUtil = require('./utils/chain.js');
const AlchemyUtil = require('./datasources/alchemy.js');
const StartupSeeder = require('./repository/postgres/startup-seeders/startup-seeder.js');
const WebsocketTaskTrigger = require('./scheduled/websocket.js');
const Discord = require('./utils/discord.js');

const GRAPHQL_RETRY_COOLDOWN_MS = 30 * 1000;
const GRAPHQL_INIT_TIMEOUT_MS = 60 * 1000;
const UNHANDLED_REJECTION_ALERT_COOLDOWN_MS = 60 * 1000;
const FATAL_ALERT_TIMEOUT_MS = 3 * 1000;

function errorMessage(err) {
  return err?.message ?? String(err);
}

function sendStartupAlert(message) {
  if (typeof Discord.sendWebhookMessage !== 'function') {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => Discord.sendWebhookMessage(message))
    .catch((err) => console.error('Failed to send startup alert webhook:', err));
}

function withTimeout(promise, timeoutMs, label, onTimeout) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function appStartup({
  port = 3000,
  graphqlRetryCooldownMs = GRAPHQL_RETRY_COOLDOWN_MS,
  graphqlInitTimeoutMs = GRAPHQL_INIT_TIMEOUT_MS
} = {}) {
  const app = new Koa();

  app.use(
    cors({
      origin: '*'
    })
  );

  app.use(bodyParser());

  app.use(async (ctx, next) => {
    const chain = ctx.query.chain ?? EnvUtil.defaultChain();
    if (!ChainUtil.isValidChain(chain) || !EnvUtil.isChainEnabled(chain)) {
      ctx.status = 400;
      ctx.body = {
        message: `Invalid chain '${chain}' was requested.`
      };
      return;
    }
    // Stores chain in the async context
    await AsyncContext.run({ chain }, next);
  });

  app.use(async (ctx, next) => {
    if (!ctx.originalUrl.includes('healthcheck')) {
      const requestInfo = `${new Date().toISOString()} [request] ${ctx.method} ${ctx.originalUrl}`;
      const requestBody = `${Array.isArray(ctx.request.body) ? 'array' : 'object'} ${JSON.stringify(ctx.request.body)}`;
      console.log(`${requestInfo} - Request Body: ${requestBody}`);
    }
    try {
      await next(); // pass control to the next function specified in .use()
      // GraphQL handles its own JSON serialization
      if (!ctx.originalUrl.includes('/graphql')) {
        ctx.body = JSON.stringify(ctx.body, formatBigintDecimal);
      }
      if (!ctx.originalUrl.includes('healthcheck')) {
        console.log(
          `${new Date().toISOString()} [success] ${ctx.method} ${ctx.originalUrl} - ${ctx.status}`
          // + ` - Response Body: ${ctx.body}`
        );
      }
    } catch (err) {
      if (!(err instanceof Error)) {
        err = new Error(err);
      }
      ctx.status = err.statusCode || err.status || 500;
      ctx.body = {
        message: err.showMessage ? err.message : 'Internal Server Error.',
        reference_id: Math.floor(Math.random() * 1000000)
      };
      if (ctx.status >= 500) {
        // Include a reference number in the logs so it can be found easily
        console.log(`ref ${ctx.body.reference_id}`);
        ctx.app.emit('error', err, ctx);
      }

      console.log(`${new Date().toISOString()} [failure] ${ctx.method} ${ctx.originalUrl}`);
    }
  });

  app.use(priceRoutes.routes());
  app.use(priceRoutes.allowedMethods());
  app.use(exchangeRoutes.routes());
  app.use(exchangeRoutes.allowedMethods());
  app.use(siloRoutes.routes());
  app.use(siloRoutes.allowedMethods());
  app.use(snapshotRoutes.routes());
  app.use(snapshotRoutes.allowedMethods());
  app.use(tractorRoutes.routes());
  app.use(tractorRoutes.allowedMethods());
  app.use(fieldRoutes.routes());
  app.use(fieldRoutes.allowedMethods());
  app.use(proxyRoutes.routes());
  app.use(proxyRoutes.allowedMethods());
  app.use(seasonRoutes.routes());
  app.use(seasonRoutes.allowedMethods());
  app.use(inflowRoutes.routes());
  app.use(inflowRoutes.allowedMethods());

  let graphqlMiddleware = null;
  let graphqlInitPromise = null;
  let lastGraphqlFailureAt = 0;
  let graphqlFailureAlerted = false;

  const ensureGraphqlInitialized = () => {
    if (graphqlMiddleware || graphqlInitPromise) {
      return graphqlInitPromise;
    }
    if (lastGraphqlFailureAt && Date.now() - lastGraphqlFailureAt < graphqlRetryCooldownMs) {
      return null;
    }
    const controller = new AbortController();
    const rawInitPromise = Promise.resolve().then(() =>
      initGraphql.createGraphqlMiddleware({ signal: controller.signal })
    );
    // If rawInitPromise resolves after abort/timeout, explicitly stop the stale ApolloServer to prevent leaks
    rawInitPromise
      .then((middleware) => {
        if (controller.signal.aborted && typeof middleware?.stop === 'function') {
          return middleware.stop().catch(() => {});
        }
      })
      .catch(() => {});

    graphqlInitPromise = withTimeout(
      rawInitPromise,
      graphqlInitTimeoutMs,
      'GraphQL initialization',
      () => controller.abort()
    )
      .then((middleware) => {
        graphqlMiddleware = middleware;
        lastGraphqlFailureAt = 0;
        graphqlFailureAlerted = false;
        console.log('GraphQL initialized');
      })
      .catch((err) => {
        lastGraphqlFailureAt = Date.now();
        console.error('GraphQL initialization failed:', err);
        if (!graphqlFailureAlerted) {
          graphqlFailureAlerted = true;
          sendStartupAlert(`GraphQL initialization failed (REST API remains online): ${errorMessage(err)}`);
        }
      })
      .finally(() => {
        graphqlInitPromise = null;
      });
    return graphqlInitPromise;
  };

  const router = new Router();
  router.get('/healthcheck', async (ctx) => {
    ctx.body = 'healthy';
  });
  router.all('/graphql', async (ctx, next) => {
    if (!graphqlMiddleware) {
      ensureGraphqlInitialized();
      ctx.status = 503;
      ctx.set('Retry-After', String(Math.ceil(graphqlRetryCooldownMs / 1000)));
      ctx.body = {
        message: lastGraphqlFailureAt
          ? 'GraphQL is temporarily unavailable, please retry shortly.'
          : 'GraphQL is initializing, please retry shortly.'
      };
      return;
    }
    return await graphqlMiddleware(ctx, next);
  });

  app.use(router.routes()).use(router.allowedMethods());

  const server = await new Promise((resolve, reject) => {
    const httpServer = app.listen(port);
    const onError = (err) => {
      httpServer.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      const addr = httpServer.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      console.log(`Server running on port ${boundPort}`);
      resolve(httpServer);
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
  });

  // Initialize GraphQL asynchronously so REST routes and /healthcheck come online immediately
  ensureGraphqlInitialized();

  for (const chain of EnvUtil.getEnabledChains() ?? []) {
    try {
      await AlchemyUtil.ready(chain);
    } catch (err) {
      console.error(`AlchemyUtil.ready(${chain}) failed:`, err);
      sendStartupAlert(`AlchemyUtil.ready(${chain}) failed: ${errorMessage(err)}`);
    }
  }

  // Activate whichever cron jobs are configured, if any
  const cronJobs = EnvUtil.getEnabledCronJobs();
  if (cronJobs?.length > 0) {
    try {
      CronSchedule.activateJobs(cronJobs);
    } catch (err) {
      console.error('activateJobs failed:', err);
      sendStartupAlert(`activateJobs failed: ${errorMessage(err)}`);
    }
  }

  // Long-running async seeder process, the api will come online before this is complete.
  Promise.resolve()
    .then(() => StartupSeeder.seedDatabase())
    .catch((err) => {
      console.error('StartupSeeder failed:', err);
      sendStartupAlert(`StartupSeeder failed: ${errorMessage(err)}`);
    });

  // Websocket begins listening for events
  Promise.resolve()
    .then(() => WebsocketTaskTrigger.listen())
    .catch((err) => {
      console.error('WebsocketTaskTrigger.listen() failed:', err);
      sendStartupAlert(`WebsocketTaskTrigger failed on startup: ${errorMessage(err)}`);
    });

  return { app, server };
}

if (require.main === module) {
  appStartup().catch(async (err) => {
    process.exitCode = 1;
    console.error('appStartup failed:', err);
    await withTimeout(
      sendStartupAlert(`appStartup failed: ${errorMessage(err)}`),
      FATAL_ALERT_TIMEOUT_MS,
      'Startup failure alert'
    ).catch(() => {});
    process.exit(1);
  });

  // Unhandled promise rejection handler prevents api restart under those circumstances.
  // Ideally potential promise rejections are handled locally but that may not be the case.
  let lastUnhandledRejectionAlertAt = 0;
  process.on('unhandledRejection', (reason, promise) => {
    console.log('Unhandled Rejection at:', promise, 'reason:', reason);
    const now = Date.now();
    if (now - lastUnhandledRejectionAlertAt >= UNHANDLED_REJECTION_ALERT_COOLDOWN_MS) {
      lastUnhandledRejectionAlertAt = now;
      sendStartupAlert(`Unhandled rejection: ${errorMessage(reason)}`);
    }
  });
}

module.exports = { appStartup };
