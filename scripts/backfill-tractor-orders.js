// Standalone CLI helper to backfill unknown Tractor orders.
// Note: TractorTask automatically runs this on startup; do not run this script concurrently against a live indexer.
const AlchemyUtil = require('../src/datasources/alchemy');
const TractorTask = require('../src/scheduled/tasks/tractor');
const EnvUtil = require('../src/utils/env');
const Log = require('../src/utils/logging');

(async () => {
  await AlchemyUtil.ready(EnvUtil.defaultChain());
  const result = await TractorTask.backfillUnknownOrders(null, null, { forceRefresh: true });
  Log.info('Backfilled unknown Tractor orders', result);
  process.exit(result.failedOrders > 0 ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
