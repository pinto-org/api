const { C } = require('../../../constants/runtime-constants');

class BlueprintConstants {
  static blueprintVersionsMap() {
    const c = C();
    const map = { SOW: {}, CONVERT_UP: {} };
    if (c.SOW_V0) map.SOW[c.SOW_V0] = 'V0';
    if (c.SOW_V1) map.SOW[c.SOW_V1] = 'V0';
    if (c.SOW_REDEMPTION) map.SOW[c.SOW_REDEMPTION] = 'V0';
    if (c.SOW_REFERRAL) map.SOW[c.SOW_REFERRAL] = 'REFERRAL';
    if (c.SOW_REFERRAL_V1) map.SOW[c.SOW_REFERRAL_V1] = 'REFERRAL';
    if (c.CONVERT_UP_V0) map.CONVERT_UP[c.CONVERT_UP_V0] = 'V0';
    if (c.CONVERT_UP_V1) map.CONVERT_UP[c.CONVERT_UP_V1] = 'V0';
    if (c.SOW_V2) map.SOW[c.SOW_V2] = 'V0';
    if (c.SOW_REFERRAL_V2) map.SOW[c.SOW_REFERRAL_V2] = 'REFERRAL';
    if (c.SOW_REDEMPTION_V2) map.SOW[c.SOW_REDEMPTION_V2] = 'V0';
    if (c.SOW_TIMESTAMP) map.SOW[c.SOW_TIMESTAMP] = 'V0';
    if (c.SOW_REDEMPTION_TIMESTAMP) map.SOW[c.SOW_REDEMPTION_TIMESTAMP] = 'V0';
    if (c.CONVERT_UP_V2) map.CONVERT_UP[c.CONVERT_UP_V2] = 'V0';
    if (c.MOW_PLANT_HARVEST) map.MOW_PLANT_HARVEST = { [c.MOW_PLANT_HARVEST]: 'V0' };
    return map;
  }

  static blueprintVersion(orderType, blueprintAddress) {
    if (!blueprintAddress) {
      return undefined;
    }
    return this.blueprintVersionsMap()[orderType]?.[blueprintAddress.toLowerCase()];
  }

  static allBlueprintMatches(blueprintAddress) {
    if (!blueprintAddress) {
      return [];
    }
    const addr = blueprintAddress.toLowerCase();
    const map = this.blueprintVersionsMap();
    const results = [];
    for (const [orderType, versions] of Object.entries(map)) {
      if (versions[addr]) {
        results.push({ orderType, version: versions[addr] });
      }
    }
    return results;
  }

  static tokenIndexMap() {
    return {
      [C().BEAN]: 0,
      [C().PINTOWETH]: 1,
      [C().PINTOCBETH]: 2,
      [C().PINTOCBBTC]: 3,
      [C().PINTOUSDC]: 4,
      [C().PINTOWSOL]: 5,
      [C().PINTOWSTETH]: 6
    };
  }

  static tokenIndexReverseMap() {
    return Object.fromEntries(Object.entries(this.tokenIndexMap()).map(([key, value]) => [value, key]));
  }
}

module.exports = BlueprintConstants;
