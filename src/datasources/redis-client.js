const { createClient } = require('redis');
const Discord = require('../utils/discord');
const EnvUtil = require('../utils/env');

let redisErrorAlerted = false;

function alertRedisError(message) {
  if (redisErrorAlerted || typeof Discord.sendWebhookMessage !== 'function') {
    return;
  }
  redisErrorAlerted = true;
  Promise.resolve()
    .then(() => Discord.sendWebhookMessage(message))
    .catch((err) => console.error('Failed to send Redis alert webhook:', err));
}

function createDegradedRedisClient(initError) {
  const err = initError instanceof Error ? initError : new Error(String(initError));
  const fail = async () => {
    throw err;
  };
  return {
    get: fail,
    set: fail,
    del: fail,
    scan: fail,
    on: () => {}
  };
}

let redisClient;
try {
  redisClient = createClient({
    url: EnvUtil.getRedisUrl(),
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 5000
    }
  });
  redisClient.on('ready', () => {
    redisErrorAlerted = false;
  });
  redisClient.on('error', (err) => {
    console.error('Redis Client Error:', err);
    alertRedisError(`Redis client error: ${err?.message ?? String(err)}`);
  });
  redisClient.connect().catch((err) => {
    console.error('Redis initial connect failed:', err);
    alertRedisError(`Redis initial connect failed: ${err?.message ?? String(err)}`);
  });
} catch (err) {
  console.error('Redis client initialization failed:', err);
  alertRedisError(`Redis client initialization failed: ${err?.message ?? String(err)}`);
  redisClient = createDegradedRedisClient(err);
}

module.exports = redisClient;
