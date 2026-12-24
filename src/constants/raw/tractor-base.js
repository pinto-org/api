// Base block 74,696,501. Only the interfaces used for decoding logs, orders and read-only funding calls.
// Version suffixes distinguish deployment cohorts, independent of the on-chain version() strings.
const sowBlueprint =
  'function sowBlueprint(((uint8[] sourceTokenIndices, (uint256 totalAmountToSow, uint256 minAmountToSowPerSeason, uint256 maxAmountToSowPerSeason) sowAmounts, uint256 minTemp, uint256 maxPodlineLength, uint256 maxGrownStalkPerBdv, uint256 runBlocksAfterSunrise, uint256 slippageRatio) sowParams, (address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount) opParams) params) payable';
const SowOrderComplete =
  'event SowOrderComplete(bytes32 indexed blueprintHash, address indexed publisher, uint256 totalAmountSown, uint256 amountUnfulfilled)';
const OperatorReward =
  'event OperatorReward(uint8 rewardType, address indexed publisher, address indexed operator, address token, int256 amount)';
const sowBlueprintReferral =
  'function sowBlueprintReferral((((uint8[] sourceTokenIndices, (uint256 totalAmountToSow, uint256 minAmountToSowPerSeason, uint256 maxAmountToSowPerSeason) sowAmounts, uint256 minTemp, uint256 maxPodlineLength, uint256 maxGrownStalkPerBdv, uint256 runBlocksAfterSunrise, uint256 slippageRatio) sowParams, (address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount) opParams) params, address referral) params) payable';
const sowBlueprintTimestamp =
  'function sowBlueprintTimestamp(((uint8[] sourceTokenIndices, (uint256 totalAmountToSow, uint256 minAmountToSowPerSeason, uint256 maxAmountToSowPerSeason) sowAmounts, uint256 minTemp, uint256 maxPodlineLength, uint256 maxGrownStalkPerBdv, uint256 runSecondsAfterSunrise, uint256 slippageRatio) sowParams, (address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount) opParams) params) payable';
const sowBlueprintTimestampReferral =
  'function sowBlueprintTimestampReferral((((uint8[] sourceTokenIndices, (uint256 totalAmountToSow, uint256 minAmountToSowPerSeason, uint256 maxAmountToSowPerSeason) sowAmounts, uint256 minTemp, uint256 maxPodlineLength, uint256 maxGrownStalkPerBdv, uint256 runSecondsAfterSunrise, uint256 slippageRatio) sowParams, (address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount) opParams) params, address referral) params) payable';
const convertUpBlueprint =
  'function convertUpBlueprint(((uint8[] sourceTokenIndices, uint256 totalBeanAmountToConvert, uint256 minBeansConvertPerExecution, uint256 maxBeansConvertPerExecution, bool capAmountToBonusCapacity, uint256 minTimeBetweenConverts, uint256 minConvertBonusCapacity, uint256 maxGrownStalkPerBdv, uint256 grownStalkPerBdvBonusBid, uint256 maxPriceToConvertUp, uint256 minPriceToConvertUp, int256 seedDifference, int256 maxGrownStalkPerBdvPenalty, uint256 slippageRatio, uint8 lowStalkDeposits) convertUpParams, (address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount) opParams) params) payable';
const ConvertUpOrderComplete =
  'event ConvertUpOrderComplete(bytes32 indexed blueprintHash, address indexed publisher, uint256 totalAmountConverted, uint256 beansUnfulfilled)';
const mowPlantHarvestBlueprint =
  'function mowPlantHarvestBlueprint(((uint256 minMowAmount, uint256 minTwaDeltaB, uint256 minPlantAmount, (uint256 fieldId, uint256 minHarvestAmount)[] fieldHarvestConfigs, uint8[] sourceTokenIndices, uint256 maxGrownStalkPerBdv, uint256 slippageRatio) mowPlantHarvestParams, ((address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount) baseOpParams, int256 mowTipAmount, int256 plantTipAmount, int256 harvestTipAmount) opParams) params) payable';
const combineWithdrawalPlans =
  'function combineWithdrawalPlans((address[] sourceTokens, int96[][] stems, uint256[][] amounts, uint256[] availableBeans, uint256 totalAvailableBeans)[] plans) view returns ((address[] sourceTokens, int96[][] stems, uint256[][] amounts, uint256[] availableBeans, uint256 totalAvailableBeans))';
const getWithdrawalPlanExcludingPlan =
  'function getWithdrawalPlanExcludingPlan(address account, uint8[] tokenIndices, uint256 targetAmount, (uint256 maxGrownStalkPerBdv, int96 minStem, bool excludeGerminatingDeposits, bool excludeBean, uint8 lowStalkDeposits, uint256 lowGrownStalkPerBdv, int96 maxStem, int256 seedDifference) filterParams, (address[] sourceTokens, int96[][] stems, uint256[][] amounts, uint256[] availableBeans, uint256 totalAvailableBeans) excludingPlan) view returns ((address[] sourceTokens, int96[][] stems, uint256[][] amounts, uint256[] availableBeans, uint256 totalAvailableBeans) plan)';
const getWithdrawalPlan =
  'function getWithdrawalPlan(address account, uint8[] indices, uint256 target, uint256 maxGrown) view returns ((address[] sourceTokens, int96[][] stems, uint256[][] amounts, uint256[] availableBeans, uint256 totalAvailableBeans) plan)';

module.exports = {
  SOW_V2: ['0x0d5ce2b3bc4518a3bb1d87bf082ea2e9cb836b99', null, [sowBlueprint, SowOrderComplete, OperatorReward]],
  SOW_REFERRAL_V2: [
    '0x7ce3e74bf8dd4e6ca363ff9dc12318d841be5ad1',
    null,
    [sowBlueprintReferral, SowOrderComplete, OperatorReward]
  ],
  SOW_REDEMPTION_V2: [
    '0xe82c3291be858fbe623a76e273d675b9ae049bbb',
    null,
    [sowBlueprint, SowOrderComplete, OperatorReward]
  ],
  SOW_TIMESTAMP: [
    '0x81da894078cd9b0b2605872341ba78f1271b034a',
    null,
    [sowBlueprintTimestamp, sowBlueprintTimestampReferral, SowOrderComplete, OperatorReward]
  ],
  SOW_REDEMPTION_TIMESTAMP: [
    '0x87ffa775c6c68c452ca6c8baabb381760f0e0845',
    null,
    [sowBlueprintTimestamp, sowBlueprintTimestampReferral, SowOrderComplete, OperatorReward]
  ],
  CONVERT_UP_V2: [
    '0xfb90d736384f4f8cbcd50a272289d530664a6af7',
    null,
    [convertUpBlueprint, ConvertUpOrderComplete, OperatorReward]
  ],
  MOW_PLANT_HARVEST: ['0x35ac5018678a4b385c7789dfbe1fdfbda300d293', null, [mowPlantHarvestBlueprint, OperatorReward]],
  TRACTOR_HELPERS_V2: ['0x5d1c55ebc1d5bc2b76f9172e358ef2d4f026f6e3', null, [combineWithdrawalPlans]],
  SILO_HELPERS_V2: ['0x5f889d9d2282e8c97c2f9b606c97bdf3133b51a4', null, [getWithdrawalPlanExcludingPlan]],
  SILO_REDEMPTION_HELPERS_V2: ['0x1604adbb7ad762e32d442a56f935f0b1170bf443', null, [getWithdrawalPlan]]
};
