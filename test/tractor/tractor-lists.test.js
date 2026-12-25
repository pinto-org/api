const TractorConstants = require('../../src/constants/tractor');
const TractorExecutionAssembler = require('../../src/repository/postgres/models/assemblers/tractor/tractor-execution-assembler');
const TractorOrderAssembler = require('../../src/repository/postgres/models/assemblers/tractor/tractor-order-assembler');
const TractorExecutionRepository = require('../../src/repository/postgres/queries/tractor-execution-repository');
const TractorOrderRepository = require('../../src/repository/postgres/queries/tractor-order-repository');
const AppMetaService = require('../../src/service/meta-service');
const TractorService = require('../../src/service/tractor/tractor-service');
const AsyncContext = require('../../src/utils/async/context');

describe('Lists with several order types', () => {
  // The blueprint has data for these only
  const mockBlueprint = (idField, ids) => {
    const find = jest.fn().mockResolvedValue(ids.map((id) => ({ [idField]: id, detail: `detail ${id}` })));
    return { getOrders: find, getExecutions: find, orderRequestParams: () => ({}), executionRequestParams: () => ({}) };
  };

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(AsyncContext, 'sequelizeTransaction').mockImplementation((fn) => fn());
    jest.spyOn(AppMetaService, 'getTractorMeta').mockResolvedValue({ lastUpdate: 10 });
    jest.spyOn(TractorExecutionRepository, 'getOrdersStats').mockResolvedValue({});
  });

  test('Orders of every type are returned, except those not matching the parameters of their own type', async () => {
    jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({
      SOW: mockBlueprint('blueprintHash', ['sow1']),
      CONVERT_UP: mockBlueprint('blueprintHash', ['convert1'])
    });
    const orders = [
      { blueprintHash: 'sow1', orderType: 'SOW' },
      { blueprintHash: 'other', orderType: null },
      { blueprintHash: 'convert1', orderType: 'CONVERT_UP' },
      { blueprintHash: 'sow2', orderType: 'SOW' }
    ];
    jest.spyOn(TractorOrderRepository, 'findAllWithOptions').mockResolvedValue({ orders, total: 4 });
    jest.spyOn(TractorOrderAssembler, 'fromModel').mockImplementation((m) => ({ ...m }));

    const result = await TractorService.getOrders({});

    expect(result.orders.map((o) => o.blueprintHash)).toEqual(['sow1', 'other', 'convert1']);
    expect(result.orders[0].blueprintData.detail).toEqual('detail sow1');
    expect(result.orders[1].blueprintData).toBeUndefined();
    expect(result.orders[2].blueprintData.detail).toEqual('detail convert1');
  });

  test('Executions of every type are returned, except those not matching the parameters of their own type', async () => {
    jest.spyOn(TractorConstants, 'knownBlueprints').mockReturnValue({
      SOW: mockBlueprint('id', [1]),
      CONVERT_UP: mockBlueprint('id', [3])
    });
    const executions = [
      { id: 1, orderInfo: { orderType: 'SOW' } },
      { id: 2, orderInfo: { orderType: null } },
      { id: 3, orderInfo: { orderType: 'CONVERT_UP' } },
      { id: 4, orderInfo: { orderType: 'SOW' } }
    ];
    jest.spyOn(TractorExecutionRepository, 'findAllWithOptions').mockResolvedValue({ executions, total: 4 });
    jest.spyOn(TractorExecutionAssembler, 'fromModel').mockImplementation((m) => ({ ...m }));

    const result = await TractorService.getExecutions({});

    expect(result.executions.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(result.executions[2].blueprintData.detail).toEqual('detail 3');
  });
});
