const { SG_CACHE_CONFIG } = require('../../repository/subgraph/cache-config');
const SubgraphCache = require('../../repository/subgraph/subgraph-cache');
const SubgraphQueryUtil = require('../../utils/subgraph-query');

function compareFieldValues(aVal, bVal, rawTypeName) {
  const aNil = aVal === undefined || aVal === null;
  const bNil = bVal === undefined || bVal === null;
  if (aNil && bNil) {
    return 0;
  }
  if (aNil) {
    return -1;
  }
  if (bNil) {
    return 1;
  }
  if (aVal === bVal) {
    return 0;
  }
  const baseType = String(rawTypeName ?? '').replace(/!$/, '');
  if (baseType === 'BigInt') {
    const aStr = String(aVal);
    const bStr = String(bVal);
    if (/^-?\d+$/.test(aStr) && /^-?\d+$/.test(bStr)) {
      const aBig = BigInt(aStr);
      const bBig = BigInt(bStr);
      return aBig < bBig ? -1 : aBig > bBig ? 1 : 0;
    }
  }
  if (baseType === 'BigDecimal') {
    return SubgraphQueryUtil.compareDecimalStrings(String(aVal), String(bVal));
  }
  if (baseType === 'Int' || baseType === 'Float') {
    return Number(aVal) - Number(bVal);
  }
  const aStr = String(aVal);
  const bStr = String(bVal);
  return aStr < bStr ? -1 : aStr > bStr ? 1 : 0;
}

class GraphQLSchema {
  static async getTypeDefsAndResolvers({ signal } = {}) {
    const subgraphQueries = Object.values(SG_CACHE_CONFIG).reduce((acc, next) => {
      (acc[next.subgraph] ??= []).push(next.queryName);
      return acc;
    }, {});
    let introspection = {};
    for (const subgraphName in subgraphQueries) {
      if (signal?.aborted) {
        throw new Error('GraphQL initialization aborted');
      }
      introspection = { ...introspection, ...(await SubgraphCache.introspect(subgraphName, { signal })) };
    }

    const fieldTypeLookup = {};
    for (const query of Object.keys(introspection)) {
      const queryCfg = SG_CACHE_CONFIG[query];
      if (!queryCfg) {
        continue;
      }
      const typesByField = {};
      for (const f of introspection[query].fields ?? []) {
        if (!queryCfg.omitFields?.includes(f.name)) {
          typesByField[f.name] = f.typeName;
        }
      }
      for (const sf of queryCfg.syntheticFields ?? []) {
        typesByField[sf.objectRewritePath] = sf.typeName;
      }
      fieldTypeLookup[query] = typesByField;
    }

    const typeDefs = `
      scalar BigInt
      scalar BigDecimal
      scalar Bytes
      ${Object.keys(introspection).map(
        (query) =>
          `type Cached${introspection[query].type} {
            ${introspection[query].fields
              .filter((f) => !SG_CACHE_CONFIG[query].omitFields?.includes(f.name))
              .concat(
                SG_CACHE_CONFIG[query].syntheticFields?.map((f) => ({
                  name: f.objectRewritePath,
                  typeName: f.typeName
                })) ?? []
              )
              .map((f) => `${f.name}: ${f.typeName}`)
              .join('\n')}
          }`
      )}
      type Query {
        ${Object.keys(introspection)
          .map(
            (query) =>
              `${query}(where: String, orderBy: String, orderDirection: String, skip: Int, first: Int): [Cached${introspection[query].type}!]!`
          )
          .join('\n')}
      }
    `;

    const resolvers = {
      Query: Object.keys(SG_CACHE_CONFIG).reduce((acc, configKey) => {
        // Each query supports generic where clause, and order/pagination related args
        acc[configKey] = async (_parent, { where, ...args }, _ctx) => {
          const results = await SubgraphCache.get(configKey, where ?? '');
          const ordered = [...results];

          if (args.orderBy && args.orderDirection) {
            const fieldType = fieldTypeLookup[configKey]?.[args.orderBy];
            ordered.sort((a, b) => {
              const cmp = compareFieldValues(a[args.orderBy], b[args.orderBy], fieldType);
              return args.orderDirection === 'asc' ? cmp : -cmp;
            });
          }

          const skip = Math.max(0, args.skip ?? 0);
          const end = args.first !== undefined && args.first !== null ? skip + Math.max(0, args.first) : undefined;
          return ordered.slice(skip, end);
        };
        return acc;
      }, {})
    };

    return { typeDefs, resolvers };
  }
}

module.exports = GraphQLSchema;

if (require.main === module) {
  (async () => {
    const { typeDefs, resolvers } = await GraphQLSchema.getTypeDefsAndResolvers();
    console.log(typeDefs);
    console.log(resolvers);
  })();
}
