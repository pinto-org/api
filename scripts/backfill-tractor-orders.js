const AlchemyUtil = require('../src/datasources/alchemy');
const TractorTask = require('../src/scheduled/tasks/tractor');
const EnvUtil = require('../src/utils/env');
const Log = require('../src/utils/logging');

(async () => {
  await AlchemyUtil.ready(EnvUtil.defaultChain());
  const result = await TractorTask.backfillUnknownOrders();
  Log.info('Backfilled unknown Tractor orders', result);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
