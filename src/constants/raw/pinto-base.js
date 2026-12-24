// ** DO NOT USE ANY OF THESE EXPORTS DIRECTLY. USE `C` IN runtime-constants.js ** //

const EnvUtil = require('../../utils/env');
const SubgraphClients = require('../../datasources/subgraph-client');

const pintoDiamondAbi = require('../../datasources/abi/beanstalk/Pinto-PI14.json');
const erc20Abi = require('../../datasources/abi/ERC20.json');
const wrappedDepositAbi = require('../../datasources/abi/WrappedDepositERC20.json');
const wellAbi = require('../../datasources/abi/basin/Well.json');
const wellFunctionAbi = require('../../datasources/abi/basin/WellFunction.json');
const sowBlueprintV0Abi = require('../../datasources/abi/tractor/sow/v0/SowBlueprintV0.json');
const sowBlueprintAbi = require('../../datasources/abi/tractor/sow/v1/SowBlueprint.json');
const siloRedemptionHelpersAbi = require('../../datasources/abi/tractor/sow/v1/SiloRedemptionHelpers.json');
const sowV0TractorHelpersAbi = require('../../datasources/abi/tractor/sow/v0/TractorHelpers.json');
const sowReferralAbi = require('../../datasources/abi/tractor/sow/referral/SowBlueprintReferral.json');
const convertUpBlueprintV0Abi = require('../../datasources/abi/tractor/convert-up/v0/ConvertUpBlueprintV0.json');
const convertUpTractorHelpersAbi = require('../../datasources/abi/tractor/convert-up/v0/TractorHelpers.json');
const convertUpSiloHelpersAbi = require('../../datasources/abi/tractor/convert-up/v0/SiloHelpers.json');

const contracts = {
  ...require('./tractor-base'),
  BEANSTALK: ['0xD1A0D188E861ed9d15773a2F3574a2e94134bA8f', null, pintoDiamondAbi],
  BEAN: ['0xb170000aeeFa790fa61D6e837d1035906839a3c8', 6, erc20Abi],
  PINTOWETH: ['0x3e11001CfbB6dE5737327c59E10afAB47B82B5d3', 18, wellAbi],
  PINTOCBETH: ['0x3e111115A82dF6190e36ADf0d552880663A4dBF1', 18, wellAbi],
  PINTOCBBTC: ['0x3e11226fe3d85142B734ABCe6e58918d5828d1b4', 18, wellAbi],
  PINTOWSOL: ['0x3e11444c7650234c748D743D8d374fcE2eE5E6C9', 18, wellAbi],
  PINTOUSDC: ['0x3e1133aC082716DDC3114bbEFEeD8B1731eA9cb1', 18, wellAbi],
  PINTOWSTETH: ['0x3e1155245FF9a6a019Bc35827e801c6ED2CE91b9', 18, wellAbi],
  SPINTO: ['0x00b174d66ada7d63789087f50a9b9e0e48446dc1', 18, wrappedDepositAbi],
  WETH: ['0x4200000000000000000000000000000000000006', 18, erc20Abi],
  CBETH: ['0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', 18, erc20Abi],
  CBBTC: ['0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8, erc20Abi],
  WSOL: ['0x1C61629598e4a901136a81BC138E5828dc150d67', 9, erc20Abi],
  USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6, erc20Abi],
  WSTETH: ['0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452', 18, erc20Abi],
  CP2: ['0xBA510C289fD067EBbA41335afa11F0591940d6fe', null, wellFunctionAbi],
  STABLE2: ['0xBA51055a97b40d7f41f3F64b57469b5D45B67c87', null, wellFunctionAbi],
  SOW_V0: ['0xbb0a41927895F8ca2b4ECCc659ba158735fCF28B', null, sowBlueprintV0Abi],
  SOW_V0_TRACTOR_HELPERS: ['0x2808b14d287F8CA77eb25B16575aF187d5A05119', null, sowV0TractorHelpersAbi],
  SOW_REFERRAL: ['0xD9DF9C4C0160401702de1771AAAaD886e2375F65', null, sowReferralAbi],
  // These use the same as the convert up helpers; can consider a better organization later
  SOW_REFERRAL_TRACTOR_HELPERS: ['0xBCa2F299602c2a43850c8b2FD19D5275D0F388b6', null, convertUpTractorHelpersAbi],
  SOW_REFERRAL_SILO_HELPERS: ['0xE145082A7C5EDd1767f8148A6c29a17488d1eb31', null, convertUpSiloHelpersAbi],
  CONVERT_UP_V0: ['0x5167Ae1fF37bE08D9cc9188C7e64DB228B6F06ca', null, convertUpBlueprintV0Abi],
  CONVERT_UP_V0_TRACTOR_HELPERS: ['0xBCa2F299602c2a43850c8b2FD19D5275D0F388b6', null, convertUpTractorHelpersAbi],
  CONVERT_UP_V0_SILO_HELPERS: ['0xE145082A7C5EDd1767f8148A6c29a17488d1eb31', null, convertUpSiloHelpersAbi],
  SOW_V1: ['0xeaa2412af3e79ab1f26d0d633755ba975292d7d9', null, sowBlueprintAbi],
  SOW_REDEMPTION: ['0x0d2738867b08102b5dc1a3c4c29e7a9dcfd1576d', null, sowBlueprintAbi],
  SOW_REFERRAL_V1: ['0x714edc3051be4e7533799b1e735f634583dc3c3d', null, sowReferralAbi],
  CONVERT_UP_V1: ['0x189b68ec3490611d1820476bbd96a25fb8966dce', null, convertUpBlueprintV0Abi],
  TRACTOR_HELPERS: ['0xfcddc8ec247b966a7c10fee6ef11954524722f2f', null, convertUpTractorHelpersAbi],
  SILO_HELPERS: ['0x322bd3691aec935c176c6c9dd308e0391422f60d', null, convertUpSiloHelpersAbi],
  SILO_REDEMPTION_HELPERS: ['0x7730f69e5646a66a1fa2aed219b5ebb628112256', null, siloRedemptionHelpersAbi]
};

// Extract values from the above contracts
const ADDRESSES = Object.fromEntries(Object.entries(contracts).map(([k, v]) => [k, v[0].toLowerCase()]));
const decimals = Object.fromEntries(Object.entries(contracts).map(([k, v]) => [v[0].toLowerCase(), v[1]]));
const ABIS = Object.fromEntries(Object.entries(contracts).map(([k, v]) => [v[0].toLowerCase(), v[2]]));

const DECIMALS = {
  ...decimals,
  bdv: 6,
  seeds: 6,
  stalk: 16,
  gaugePoints: 18,
  beanToMaxLpGpPerBdvRatio: 20,
  optimalPercentDepositedBdv: 6
};

const MILESTONE = {
  startSeason: 1,
  startSeasonBlock: 22622961,
  startSeasonBlockTimestamp: 1732035269,
  endSeason: 99999999,
  isGaugeEnabled: ({ season, block }) => true,
  // [[pauseBlock, unpauseBlock]]
  pauseBlocks: [[34970269, 34985390]]
};

const SG = EnvUtil.getSG('base');
SG.BEANSTALK = SubgraphClients.named(SG.BEANSTALK);
SG.BEAN = SubgraphClients.named(SG.BEAN);
SG.BASIN = SubgraphClients.named(SG.BASIN);

const MISC = {
  MIN_EMA_SEASON: 2
};

Object.freeze(ADDRESSES);
Object.freeze(DECIMALS);
Object.freeze(ABIS);
Object.freeze(MILESTONE);
Object.freeze(SG);
Object.freeze(MISC);

// ** DO NOT USE ANY OF THESE EXPORTS DIRECTLY. USE `C` IN runtime-constants.js ** //
module.exports = {
  CHAIN: 'base',
  PROJECT: 'pinto',
  ADDRESSES,
  DECIMALS,
  ABIS,
  MILESTONE,
  SG,
  MISC
};
