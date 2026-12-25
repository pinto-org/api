const Contracts = require('../../src/datasources/contracts/contracts');
const BeanstalkPrice = require('../../src/datasources/contracts/upgradeable/beanstalk-price');

describe('BeanstalkPrice deployments', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([
    [28930861, '0xD0fd333F7B30c7925DEBD81B7b7a4DFE106c3a5E'],
    [74696500, '0x13D25ABCB6a19948d35654715c729c6501230b49'],
    [74696501, '0x27C6af4B2BA7b306514716a211b30de6dAB293A0'],
    ['latest', '0x27C6af4B2BA7b306514716a211b30de6dAB293A0']
  ])('block %s reads the price from %s', async (block, address) => {
    const price = jest.fn().mockResolvedValue({ price: 1n });
    const makeContract = jest.spyOn(Contracts, 'makeContract').mockReturnValue({ 'price()': price });
    await BeanstalkPrice.make({ block, c: { CHAIN: 'base', RPC: null } }).price();
    expect(makeContract.mock.calls[0][0]).toBe(address);
    expect(price.mock.calls[0].at(-1)).toEqual({ blockTag: block });
  });
});
