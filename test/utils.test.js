const BlockUtil = require('../src/utils/block');
const ChainUtil = require('../src/utils/chain');

// Create the provider beforehand as otherwise it would be re-created on each invocation to then
const provider = { getBlock: async () => {} };
jest.mock('../src/datasources/alchemy', () => ({
  providerForChain: () => provider
}));
const alchemy = require('../src/datasources/alchemy');

const { parseQuery } = require('../src/utils/rest-parsing');
const { allToBigInt, fromBigInt, percentDiff } = require('../src/utils/number');
const CommonSubgraphRepository = require('../src/repository/subgraph/common-subgraph');
const { BigInt_applyPercent } = require('../src/utils/bigint');
const { C } = require('../src/constants/runtime-constants');
const { mockBeanstalkConstants, mockPintoConstants } = require('./util/mock-constants');

describe('Utils', () => {
  beforeEach(() => {
    mockBeanstalkConstants();
  });

  test('Formats query parameters', async () => {
    const query = {
      blockNumber: '18275926',
      timestamp: '1714694855000',
      token: 'beans!'
    };
    const parsed = parseQuery(query);

    expect(parsed.blockNumber).toEqual(18275926);
    expect(parsed.timestamp).toEqual(1714694855);
    expect(parsed.token).toEqual('beans!');
  });

  test('Maximally uses block number that the subgraph has indexed', async () => {
    jest.spyOn(CommonSubgraphRepository, 'getMeta').mockResolvedValue({
      block: 19500000
    });

    jest.spyOn(BlockUtil, 'blockFromOptions').mockResolvedValue({
      number: 19900000,
      timestamp: 1714760417
    });

    const getBlockSpy = jest.spyOn(alchemy.providerForChain(), 'getBlock').mockResolvedValue({
      number: 19500000,
      timestamp: 1714760417
    });

    const result = await BlockUtil.blockForSubgraphFromOptions(C().SG_BASIN, {});

    expect(getBlockSpy).toHaveBeenCalledWith(19500000);
    expect(result.number).toEqual(19500000);
  });

  describe('Finds Base block by timestamp', () => {
    const DENIM = { number: 53556127, timestamp: 1793901601 };
    const HEAD = 75700000;
    // Base produced a block every 2 seconds, and since the Denim upgrade every 200 ms
    const timestampOf = (number) =>
      number < DENIM.number
        ? 1732035269 + (number - 22622961) * 2
        : DENIM.timestamp + Math.floor((number - DENIM.number) / 5);
    let getBlockSpy;

    beforeEach(() => {
      mockPintoConstants();
      getBlockSpy = jest.spyOn(alchemy.providerForChain(), 'getBlock').mockImplementation(async (blockNumber) => {
        const number = blockNumber === 'latest' ? HEAD : blockNumber;
        return number > HEAD ? null : { number, timestamp: timestampOf(number) };
      });
      getBlockSpy.mockClear();
    });

    test('Before the upgrade', async () => {
      const result = await BlockUtil.findBlockByTimestamp(1732035273);
      expect(result).toEqual({ number: 22622963, timestamp: 1732035273 });
      expect(getBlockSpy).toHaveBeenCalledTimes(2);

      // Between two blocks
      const between = await BlockUtil.findBlockByTimestamp(1760000000);
      expect(Math.abs(between.timestamp - 1760000000)).toEqual(1);
    });

    test('After the upgrade', async () => {
      for (const timestamp of [DENIM.timestamp, DENIM.timestamp + 86400, timestampOf(HEAD) - 3600]) {
        getBlockSpy.mockClear();
        expect((await BlockUtil.findBlockByTimestamp(timestamp)).timestamp).toEqual(timestamp);
        expect(getBlockSpy).toHaveBeenCalledTimes(2);
      }
    });

    test('When the estimate is wrong', async () => {
      jest.spyOn(ChainUtil, 'estimateBlock').mockReturnValue(30000000);
      const timestamp = DENIM.timestamp + 86400;
      expect((await BlockUtil.findBlockByTimestamp(timestamp)).timestamp).toEqual(timestamp);
      expect(getBlockSpy.mock.calls.length).toBeLessThan(60);
      ChainUtil.estimateBlock.mockRestore();
    });

    test('Outside of the available blocks', async () => {
      expect((await BlockUtil.findBlockByTimestamp(timestampOf(HEAD) + 86400)).number).toEqual(HEAD);
      expect((await BlockUtil.findBlockByTimestamp(1700000000)).number).toEqual(22622961);
    });
  });

  describe('BigInt', () => {
    test('Converts all strings to BigInt', () => {
      const obj = allToBigInt({
        p1: '123456',
        p2: 10,
        p3: {
          p4: '7890',
          p5: '0x1234',
          p6: 9275n,
          p7: 'yes',
          p8: null
        }
      });

      expect(obj.p1).toEqual(123456n);
      expect(obj.p2).toEqual(10n);
      expect(obj.p3.p4).toEqual(7890n);
      expect(obj.p3.p5).toEqual(4660n);
      expect(obj.p3.p6).toEqual(9275n);
      expect(obj.p3.p7).toEqual('yes');
      expect(obj.p3.p8).toEqual(null);
    });

    test('Works on mix of arrays and objects', () => {
      const obj = allToBigInt({
        p1: '123456',
        p2: [10, '55', '0x10', 'string']
      });
      expect(obj.p1).toEqual(123456n);
      expect(obj.p2[0]).toEqual(10n);
      expect(obj.p2[1]).toEqual(55n);
      expect(obj.p2[2]).toEqual(16n);
      expect(obj.p2[3]).toEqual('string');
    });

    test('Retain some precision on string conversion', () => {
      const n1 = fromBigInt(123456789n, 6, 2);
      expect(n1).toEqual(123.45);
      expect(() => fromBigInt(123456789n, 6, -2)).toThrow();
    });

    test('Applies percentage', () => {
      expect(BigInt_applyPercent(100n, 102)).toEqual(102n);
      expect(BigInt_applyPercent(100n, 95)).toEqual(95n);
      expect(BigInt_applyPercent(10000n, 105.371)).toEqual(10537n);
    });

    test('Percent diff', () => {
      expect(percentDiff(100n, 150n)).toEqual(0.5);
      expect(percentDiff(100n, 50n)).toEqual(0.5);
      expect(percentDiff(50n, 100n)).toEqual(1);
      expect(percentDiff(250n, 300n)).toEqual(0.2);
    });
  });
});
