const AsyncContext = require('../../../utils/async/context');
const { sequelize, Sequelize } = require('../models');

class TractorOrderRepository {
  static async findAllWithOptions({ criteriaList, limit, skip } = {}) {
    const options = {
      where: {},
      order: [
        ['publishedTimestamp', 'DESC'],
        ['blueprintHash', 'ASC']
      ],
      transaction: AsyncContext.getOrUndef('transaction')
    };

    if (criteriaList && criteriaList.length > 0) {
      options.where = {
        [Sequelize.Op.and]: criteriaList
      };
    }

    options.limit = limit;
    if (skip) {
      options.offset = skip;
    }

    const { rows: orders, count } = await sequelize.models.TractorOrder.findAndCountAll(options);
    return { orders, total: count };
  }

  static async findByBlueprintHash(blueprintHash, { lock = false, skipLocked = false } = {}) {
    if (typeof sequelize.models.TractorOrder?.findOne !== 'function') {
      return undefined;
    }
    const options = {
      where: { blueprintHash },
      transaction: AsyncContext.getOrUndef('transaction')
    };
    if (lock && options.transaction) {
      options.lock = Sequelize.Transaction?.LOCK?.UPDATE ?? 'UPDATE';
      if (skipLocked) {
        options.skipLocked = true;
      }
    }
    return await sequelize.models.TractorOrder.findOne(options);
  }
}
module.exports = TractorOrderRepository;
