const { Interface } = require('ethers');
const { C } = require('../../../constants/runtime-constants');

const retiredAtBlock = 75996939;
// Base block 75,996,939, PCM nonce 33, eight TractorPipePolicySet deletions.
// https://basescan.org/tx/0x19a7a7ed7ca154cf961cd0b9061e118993ea06e92b61cd829bfc9b45dcf777b6
// These are signed target/selector pairs. Historical event lists must retain the old deployments.
// If a later policy restores one, update this list when releasing the corresponding API.
const retired = new Map([
  ['0x5167ae1ff37be08d9cc9188c7e64db228b6f06ca', '0x0fd2f3ed'],
  ['0xbb0a41927895f8ca2b4eccc659ba158735fcf28b', '0x3ca8e1b2'],
  ['0xd9df9c4c0160401702de1771aaaad886e2375f65', '0xd3936ead'],
  ['0x0d2738867b08102b5dc1a3c4c29e7a9dcfd1576d', '0x271ecf12'],
  ['0x189b68ec3490611d1820476bbd96a25fb8966dce', '0x0fd2f3ed'],
  ['0xeaa2412af3e79ab1f26d0d633755ba975292d7d9', '0x271ecf12'],
  ['0x714edc3051be4e7533799b1e735f634583dc3c3d', '0xd3936ead'],
  ['0xdc9c77cf7c7ff7f78594e140efc308c23279b9d3', '0xa58acd60']
]);

const wrappers = new Interface([
  'function advancedFarm((bytes callData, bytes clipboard)[] calls)',
  'function farm(bytes[] calls)',
  'function advancedPipe((address target, bytes callData, bytes clipboard)[] pipes, uint256 value)',
  'function multiPipe((address target, bytes data)[] pipes)',
  'function pipe((address target, bytes data) p)',
  'function etherPipe((address target, bytes data) p, uint256 value)'
]);

function containsRetiredCall(data, depth = 0) {
  if (typeof data !== 'string' || data.length < 10 || depth > 4) return false;
  try {
    const call = wrappers.parseTransaction({ data });
    if (!call) return false;
    const [steps] = call.args;
    if (call.name === 'advancedFarm') return steps.some((step) => containsRetiredCall(step.callData, depth + 1));
    if (call.name === 'farm') return steps.some((step) => containsRetiredCall(step, depth + 1));
    const pipes = call.name === 'pipe' || call.name === 'etherPipe' ? [steps] : steps;
    return pipes.some(([target, payload]) => retired.get(target.toLowerCase()) === payload.slice(0, 10).toLowerCase());
  } catch {
    // An unsupported wrapper does not prove retirement or eligibility.
    return false;
  }
}

function isRetired(data, block, chain = C().CHAIN) {
  return chain === 'base' && block >= retiredAtBlock && containsRetiredCall(data);
}

function activeRoutes(orders, block, accounts) {
  const refresh = new Set(accounts);
  const active = orders.filter((order) => {
    if (!isRetired(order.data, block)) return true;
    // Recalculate siblings even if no Silo event accompanied the policy change.
    refresh.add(order.publisher.toLowerCase());
    return false;
  });
  return { orders: active, siloUpdateAccounts: refresh };
}

// Read from the snapshot transaction, not indexer metadata (which can lag a block).
// Only live aggregates use this exclusion, never paid tips or execution history.
async function retiredHashes(model, orderType, block, transaction) {
  if (block < retiredAtBlock || C().CHAIN !== 'base') return [];
  const orders = await model.findAll({
    where: { orderType },
    attributes: ['blueprintHash', 'data'],
    raw: true,
    transaction
  });
  return orders.filter((order) => isRetired(order.data, block)).map((order) => order.blueprintHash);
}

module.exports = { retiredAtBlock, isRetired, activeRoutes, retiredHashes };
