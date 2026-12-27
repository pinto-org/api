const { ApolloServer } = require('@apollo/server');
const { koaMiddleware } = require('@as-integrations/koa');
const GraphQLSchema = require('./schema');

const createGraphqlMiddleware = async ({ signal } = {}) => {
  const { typeDefs, resolvers } = await GraphQLSchema.getTypeDefsAndResolvers({ signal });
  if (signal?.aborted) {
    throw new Error('GraphQL initialization aborted');
  }
  const apollo = new ApolloServer({
    typeDefs,
    resolvers,
    // Apollo Server 5 answers these errors with status 400 by default; keep 200 for existing clients
    status400ForVariableCoercionErrors: false
  });
  await apollo.start();
  if (signal?.aborted) {
    await apollo.stop().catch(() => {});
    throw new Error('GraphQL initialization aborted');
  }
  const middleware = koaMiddleware(apollo);
  middleware.stop = () => apollo.stop();
  return middleware;
};

const initGraphql = async (router) => {
  const middleware = await createGraphqlMiddleware();
  router.all('/graphql', middleware);
};

initGraphql.createGraphqlMiddleware = createGraphqlMiddleware;
module.exports = initGraphql;
