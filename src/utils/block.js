const { C } = require('../constants/runtime-constants');
const CommonSubgraphRepository = require('../repository/subgraph/common-subgraph');
const ChainUtil = require('./chain');

class BlockUtil {
  // Returns the block data to use for the given options. Both are optional
  static async blockFromOptions({ blockNumber, timestamp }) {
    let blockTag = blockNumber ?? 'latest';
    if (timestamp) {
      return await BlockUtil.findBlockByTimestamp(timestamp);
    } else {
      return await C().RPC.getBlock(blockTag);
    }
  }

  // Returns the block data to use for the given options,
  // constrained by the maximal indexed block of the given subgraph.
  static async blockForSubgraphFromOptions(subgraphClient, options) {
    const [subgraphMeta, optionsBlock] = await Promise.all([
      CommonSubgraphRepository.getMeta(subgraphClient),
      BlockUtil.blockFromOptions(options)
    ]);
    const blockToUse = Math.min(subgraphMeta.block, optionsBlock.number);

    return await C().RPC.getBlock(blockToUse);
  }

  // Finds the block closest to this timestamp. The number of blocks per second changes with upgrades of the chain,
  // therefore the estimate only serves as the first guess of a search between the start block and the latest block.
  static async findBlockByTimestamp(timestamp) {
    const provider = C().RPC;
    const startBlock = C().MILESTONE.startSeasonBlock ?? 22622961;
    const startTimestamp = C().MILESTONE.startSeasonBlockTimestamp ?? 1732035269;
    const requestedTimestamp = Number(timestamp);
    if (requestedTimestamp <= startTimestamp) {
      return await provider.getBlock(startBlock);
    }

    let upper = await provider.getBlock('latest');
    if (requestedTimestamp >= upper.timestamp) {
      return upper;
    }
    let lower = { number: startBlock, timestamp: startTimestamp };

    let next = ChainUtil.estimateBlock(C().CHAIN, requestedTimestamp, startBlock, startTimestamp);
    // How far the search moves from the estimate. Doubles each time, until the block is enclosed on both sides.
    let step = 1;
    while (upper.number - lower.number > 1) {
      next = Math.min(Math.max(next, lower.number + 1), upper.number - 1);
      const block = await provider.getBlock(next);
      if (block.timestamp === requestedTimestamp) {
        return block;
      }
      if (block.timestamp < requestedTimestamp) {
        lower = block;
        next = block.number + step;
      } else {
        upper = block;
        next = block.number - step;
      }
      step *= 2;
      if (next <= lower.number || next >= upper.number) {
        next = Math.floor((lower.number + upper.number) / 2);
      }
    }
    const closest = this._closestBlock(requestedTimestamp, lower, upper);
    return closest.number === startBlock ? await provider.getBlock(startBlock) : closest;
  }

  static _closestBlock(timestamp, a, b) {
    return Math.abs(a.timestamp - timestamp) <= Math.abs(b.timestamp - timestamp) ? a : b;
  }

  // Transforms a block during a pause to the block right before the pause.
  static pauseGuard(block, c = C()) {
    for (const [pauseBlock, unpauseBlock] of c.MILESTONE.pauseBlocks) {
      if (block >= pauseBlock && block < unpauseBlock) {
        return pauseBlock - 1;
      }
    }
    return block;
  }
}

module.exports = BlockUtil;
