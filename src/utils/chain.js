const { Network } = require('alchemy-sdk');

const BLOCK_FREQUENCY = {
  eth: 12000,
  arb: 250,
  base: 200
};

// Upgrades which changed the block time: the first block and timestamp with the current frequency, and the frequency before
const FREQUENCY_CHANGES = {
  // Denim, November 5, 2026
  base: { block: 53556127, timestamp: 1793901601, before: 2000 }
};

class ChainUtil {
  static isValidChain(chain) {
    return Object.values(Network).includes(`${chain}-mainnet`);
  }

  static blocksPerInterval(chain, interval) {
    return Math.floor(interval / BLOCK_FREQUENCY[chain]);
  }

  // Estimates the block at this timestamp, given an earlier block
  static estimateBlock(chain, timestamp, startBlock, startTimestamp) {
    const change = FREQUENCY_CHANGES[chain];
    if (change && timestamp >= change.timestamp) {
      return change.block + Math.floor(((timestamp - change.timestamp) * 1000) / BLOCK_FREQUENCY[chain]);
    }
    const frequency = change?.before ?? BLOCK_FREQUENCY[chain];
    return startBlock + Math.floor(((timestamp - startTimestamp) * 1000) / frequency);
  }
}

module.exports = ChainUtil;
