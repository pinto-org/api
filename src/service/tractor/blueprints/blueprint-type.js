const { C } = require('../../../constants/runtime-constants');
const Interfaces = require('../../../datasources/contracts/interfaces');

// The interface ABI-encodes a static bytes2 clipboard. Older clients also
// use the empty or shortened zero forms. None can rewrite a nested call.
const staticClipboards = new Set(['0x', '0x00', '0x0000', '0x' + '00'.repeat(32)]);

// Reuse the Base interfaces across a page of orders and executions.
let farm;
let mowPlantHarvest;

// Decoders can accept trailing bytes or non-canonical offsets. Require the
// exact selector and a lossless ABI round trip at each layer.
function decode(iface, name, data) {
  const args = iface.decodeFunctionData(name, data);
  return iface.encodeFunctionData(name, args) === data.toLowerCase() ? args : undefined;
}

// Display metadata only. Never use this to route an execution, update an
// indexed order or infer which actions actually ran.
function blueprintType(order) {
  if (order?.orderType !== null || order.operatorPasteInstrs !== '' || typeof order.data !== 'string') return;
  const c = C();
  const target = c.MOW_PLANT_HARVEST;
  if (c.CHAIN !== 'base' || !target || order.data.slice(0, 10).toLowerCase() !== '0x36bfafbd') return;

  try {
    farm ??= Interfaces.getBeanstalk(c);
    const calls = decode(farm, 'advancedFarm', order.data)?.[0];
    if (calls?.length !== 1 || !staticClipboards.has(calls[0].clipboard)) return;
    const pipe = decode(farm, 'advancedPipe', calls[0].callData);
    if (pipe?.[0].length !== 1 || pipe[1] !== 0n) return;
    const call = pipe[0][0];
    if (call.target.toLowerCase() !== target || !staticClipboards.has(call.clipboard)) return;
    mowPlantHarvest ??= Interfaces.get(target, c);
    if (decode(mowPlantHarvest, 'mowPlantHarvestBlueprint', call.callData)) return 'MOW_PLANT_HARVEST';
  } catch {
    // Malformed or unsupported orders remain available without a label.
    return;
  }
}

module.exports = blueprintType;
