const { retiredHashes } = require('../blueprints/retired-routes');
const { C } = require('../../../constants/runtime-constants');
const {
  TRACTOR_EXECUTION_SOW_TABLE,
  TRACTOR_ORDER_SOW_TABLE,
  TRACTOR_ORDER_TABLE,
  TRACTOR_EXECUTION_TABLE
} = require('../../../constants/tables');
const Contracts = require('../../../datasources/contracts/contracts');
const SnapshotSowDto = require('../../../repository/dto/tractor/SnapshotSowDto');
const { sequelize } = require('../../../repository/postgres/models');
const SnapshotSowAssembler = require('../../../repository/postgres/models/assemblers/tractor/snapshot-sow-assembler');
const SharedRepository = require('../../../repository/postgres/queries/shared-repository');
const TractorSnapshotRepository = require('../../../repository/postgres/queries/tractor-snapshot-repository');
const AsyncContext = require('../../../utils/async/context');
const BlockUtil = require('../../../utils/block');
const EnvUtil = require('../../../utils/env');
const TractorSnapshotService = require('./tractor-snapshot-service');

class SnapshotSowService extends TractorSnapshotService {
  static snapshotRepository = new TractorSnapshotRepository(sequelize.models.TractorSnapshotSow);
  static snapshotAssembler = SnapshotSowAssembler;
  static initialSnapshotBlock = EnvUtil.getDevTractor().seedBlock ?? 29115727;

  static async takeSnapshot(snapshotBlock) {
    const blockTimestamp = new Date((await C().RPC.getBlock(snapshotBlock)).timestamp * 1000);
    // Set the block to before any pause if this hour was while the diamond was paused
    const blockTag = BlockUtil.pauseGuard(snapshotBlock);
    const [season, temperature] = await Promise.all([
      (async () => Number(await Contracts.getBeanstalk().season({ blockTag })))(),
      (async () => BigInt(await Contracts.getBeanstalk().maxTemperature({ blockTag })))()
    ]);

    const o = TRACTOR_ORDER_TABLE.env;
    const e = TRACTOR_EXECUTION_TABLE.env;
    const osow = TRACTOR_ORDER_SOW_TABLE.env;
    const esow = TRACTOR_EXECUTION_SOW_TABLE.env;
    const transaction = AsyncContext.getOrUndef('transaction');
    const hashes = await retiredHashes(sequelize.models.TractorOrder, 'SOW', snapshotBlock, transaction);
    const live = hashes.length ? ' AND osow."blueprintHash" NOT IN (:retiredHashes)' : '';
    const [[result]] = await sequelize.query(
      // There should perhaps also be a sum_cascade_below_line_length
      `SELECT
        (SELECT COALESCE(SUM(beans), 0) FROM ${esow}) AS sum_beans,
        (SELECT COALESCE(SUM(pods), 0) FROM ${esow}) AS sum_pods,
        (SELECT COALESCE(SUM(osow."cascadeAmountFunded"), 0) FROM ${o} o, ${osow} osow WHERE osow."minTemp" <= ${Number(temperature)} AND o."blueprintHash" = osow."blueprintHash" AND NOT o.cancelled AND NOT osow."orderComplete"${live}) AS sum_cascade_below_temp,
        (SELECT COALESCE(SUM(osow."cascadeAmountFunded"), 0) FROM ${o} o, ${osow} osow WHERE o."blueprintHash" = osow."blueprintHash" AND NOT o.cancelled AND NOT osow."orderComplete"${live}) AS sum_cascade_total,
        (SELECT COALESCE(SUM(LEAST(osow."cascadeAmountFunded", osow."maxAmountToSowPerSeason")), 0) FROM ${osow} osow WHERE osow."minTemp" <= ${Number(temperature)}${live}) AS max_sow_this_season,
        (SELECT COALESCE(SUM(o."beanTip"), 0) FROM ${o} o JOIN ${e} e ON o."blueprintHash" = e."blueprintHash" WHERE o."orderType" = 'SOW') AS sum_paid_tips,
        (SELECT COALESCE(MAX(o."beanTip"), 0) FROM ${o} o, ${osow} osow WHERE o."blueprintHash" = osow."blueprintHash" AND NOT o.cancelled AND NOT osow."orderComplete" AND osow."amountFunded" > 0 AND o."lastExecutableSeason" = ${season}${live}) AS max_bean_tip,
        (SELECT COUNT(*) FROM ${esow}) AS count_executions,
        (SELECT COUNT(DISTINCT o."publisher") FROM ${o} o WHERE o."orderType" = 'SOW') AS unique_publishers;`,
      { transaction, replacements: hashes.length ? { retiredHashes: hashes } : undefined }
    );

    const dto = SnapshotSowDto.fromLiveSnapshot({
      block: snapshotBlock,
      timestamp: blockTimestamp,
      season,
      snapshotData: result
    });
    const model = this.snapshotAssembler.toModel(dto);

    await SharedRepository.genericUpsert(sequelize.models.TractorSnapshotSow, [model], false);
  }
}

module.exports = SnapshotSowService;
