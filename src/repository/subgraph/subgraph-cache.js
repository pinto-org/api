const { parseValue, print } = require('graphql');
const { C } = require('../../constants/runtime-constants');
const redisClient = require('../../datasources/redis-client');
const Discord = require('../../utils/discord');
const Log = require('../../utils/logging');
const SubgraphQueryUtil = require('../../utils/subgraph-query');
const { SG_CACHE_CONFIG } = require('./cache-config');
const CommonSubgraphRepository = require('./common-subgraph');

const MAX_TRACKER_ENTRIES = 1000;
const MAX_DEPLOYMENT_RESTARTS = 1;
const DEFAULT_REDIS_OP_TIMEOUT_MS = 3_000;
const DEFAULT_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

function extractNumericLiteral(node) {
  if (!node) {
    return null;
  }
  if (node.kind === 'IntValue' || node.kind === 'FloatValue') {
    const n = Number(node.value);
    return Number.isFinite(n) ? n : null;
  }
  if (node.kind === 'StringValue' && /^-?\d+(?:\.\d+)?$/.test(node.value.trim())) {
    const n = Number(node.value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function canonicalizeFields(fields) {
  // Keep last occurrence if a field name is duplicated (matches GraphQL input behavior),
  // then sort by field name using deterministic code-point order so keys are locale-independent.
  const deduped = new Map();
  for (const field of fields) {
    deduped.set(field.name.value, field);
  }
  return Array.from(deduped.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, field]) => field);
}

function formatObjectFields(fields) {
  return fields.map((f) => print(f)).join(', ');
}

function hasExactEntityPredicate(fields, entityFieldNames) {
  const requiredSet = new Set(entityFieldNames);
  return fields.some(
    (field) =>
      requiredSet.has(field.name.value) &&
      (field.value.kind === 'StringValue' || field.value.kind === 'IntValue') &&
      String(field.value.value).length > 0
  );
}

function extractBoundsFromFields(fields, leafField) {
  const operatorMap = {
    [leafField]: 'eq',
    [`${leafField}_gte`]: 'gte',
    [`${leafField}_gt`]: 'gt',
    [`${leafField}_lte`]: 'lte',
    [`${leafField}_lt`]: 'lt'
  };

  const bounds = {};
  const remainingFields = [];
  for (const field of fields) {
    const op = operatorMap[field.name.value];
    if (op) {
      const numeric = extractNumericLiteral(field.value);
      if (numeric !== null) {
        bounds[op] = numeric;
        continue;
      }
    }
    remainingFields.push(field);
  }
  return { bounds, remainingFields };
}

function extractRangeFromObject(objectNode, parentPath, leafField) {
  if (parentPath.length === 0) {
    const { bounds, remainingFields } = extractBoundsFromFields(objectNode.fields, leafField);
    return {
      bounds,
      remainingFields: canonicalizeFields(remainingFields)
    };
  }

  const [head, ...rest] = parentPath;
  const nestedFields = [];
  const otherFields = [];
  let sawHeadObject = false;

  for (const field of objectNode.fields) {
    if (field.name.value === head && field.value.kind === 'ObjectValue') {
      sawHeadObject = true;
      nestedFields.push(...field.value.fields);
    } else {
      otherFields.push(field);
    }
  }

  if (!sawHeadObject) {
    return {
      bounds: {},
      remainingFields: canonicalizeFields(otherFields)
    };
  }

  const nestedResult = extractRangeFromObject({ kind: 'ObjectValue', fields: nestedFields }, rest, leafField);
  const combined = [...otherFields];
  if (nestedResult.remainingFields.length > 0) {
    combined.push({
      kind: 'ObjectField',
      name: { kind: 'Name', value: head },
      value: { kind: 'ObjectValue', fields: nestedResult.remainingFields }
    });
  }

  return {
    bounds: nestedResult.bounds,
    remainingFields: canonicalizeFields(combined)
  };
}

function withBoundedTimeout(promise, timeoutMs, label) {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return promise;
  }
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeoutId);
  });
}

function setBoundedMap(map, key, value, maxEntries, isExpired) {
  if (map.size >= maxEntries && !map.has(key)) {
    for (const [k, v] of map) {
      if (isExpired(v)) {
        map.delete(k);
      }
    }
    if (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

// Caches past season results for configured queries, enabling retrieval of the full history to be fast
class SubgraphCache {
  // Introspection is required at runtime to build the schema.
  // If the schema of an underlying subgraph changes, the API must be redeployed (or apollo restarted).
  // Therefore the schema can be cached here rather than retrieved at runtime on each request.
  static initialIntrospection = {};
  static introspectionDeployment = {};

  // Cooldown between incremental freshness checks on warm Redis keys (ms).
  // Prevents burst traffic and Week/Month/All tab switches from re-querying the subgraph.
  static REFRESH_COOLDOWN_MS = 10_000;
  // Minimum spacing when a client asks for a season newer than the latest cached season.
  static FUTURE_SEASON_REFRESH_COOLDOWN_MS = 2_000;
  // Dedicated backoff after a failed refresh when serving warm cached data (applies to all requests).
  static ERROR_BACKOFF_MS = 5_000;
  static REDIS_OP_TIMEOUT_MS = DEFAULT_REDIS_OP_TIMEOUT_MS;
  static CACHE_TTL_SECONDS = DEFAULT_CACHE_TTL_SECONDS;

  static _inFlight = new Map();
  static _redisReadsInFlight = new Map();
  static _deploymentSwitchesInFlight = new Map();
  static _lastRefreshedAt = new Map();
  static _retryAfter = new Map();
  static _cacheGeneration = {};

  static async get(cacheQueryName, where, c = C()) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    if (!cfg) {
      throw new Error(`Unknown cache query: ${cacheQueryName}`);
    }
    const sgName = cfg.subgraph;
    const introspection = this.initialIntrospection[sgName];
    if (!introspection?.[cacheQueryName]) {
      throw new Error(`Missing introspection metadata for cache query: ${cacheQueryName}`);
    }

    const { cacheWhere, rangeFilters } = this._normalizeWhere(cacheQueryName, where ?? '');
    const baseResults = await this._getOrRefreshBase(cacheQueryName, cacheWhere, rangeFilters, introspection, c);
    return this._filterByRange(baseResults, rangeFilters);
  }

  static _buildCacheKey(sgName, cacheQueryName, cacheWhere, deployment = this.introspectionDeployment[sgName]) {
    const version = deployment || 'default';
    return `sg:${sgName}:${version}:${cacheQueryName}:${cacheWhere}`;
  }

  static _normalizeWhere(cacheQueryName, where) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    const trimmed = String(where ?? '').trim();
    if (!trimmed) {
      return { cacheWhere: '', rangeFilters: null };
    }

    const ast = parseValue(`{ ${trimmed} }`);
    if (ast.kind !== 'ObjectValue') {
      throw new Error('Invalid GraphQL where clause');
    }

    const { parentPath, leafField } = SubgraphQueryUtil.parsePaginationPath(cfg.paginationSettings.field);
    const resultField = cfg.paginationSettings.objectField ?? cfg.paginationSettings.field;
    const { bounds, remainingFields } = extractRangeFromObject(ast, parentPath, leafField);
    const hasBounds = Object.keys(bounds).length > 0;
    const baseWhere = formatObjectFields(remainingFields);

    if (!hasBounds) {
      return { cacheWhere: baseWhere, rangeFilters: null };
    }

    // For high-cardinality per-entity tables (e.g. siloHourlySnapshots across all farmers),
    // require an explicit exact entity predicate (e.g. `silo: "0x..."`) before lifting season bounds.
    if (
      cfg.requiredCacheLiftEntityFields &&
      !hasExactEntityPredicate(remainingFields, cfg.requiredCacheLiftEntityFields)
    ) {
      const canonicalFull = formatObjectFields(canonicalizeFields(ast.fields));
      return { cacheWhere: canonicalFull, rangeFilters: null };
    }

    return {
      cacheWhere: baseWhere,
      rangeFilters: { field: resultField, bounds }
    };
  }

  static _filterByRange(results, rangeFilters) {
    if (!rangeFilters) {
      return results.slice();
    }
    const { field, bounds } = rangeFilters;
    return results.filter((row) => {
      const val = Number(row?.[field]);
      if (Number.isNaN(val)) {
        return false;
      }
      if (bounds.eq !== undefined && val !== bounds.eq) return false;
      if (bounds.gte !== undefined && val < bounds.gte) return false;
      if (bounds.gt !== undefined && val <= bounds.gt) return false;
      if (bounds.lte !== undefined && val > bounds.lte) return false;
      if (bounds.lt !== undefined && val >= bounds.lt) return false;
      return true;
    });
  }

  static _needsNewerSeason(rangeFilters, latest) {
    if (!rangeFilters || typeof latest !== 'number') {
      return false;
    }
    const { bounds } = rangeFilters;
    const minCandidates = [];
    if (bounds.eq !== undefined) minCandidates.push(bounds.eq);
    if (bounds.gte !== undefined) minCandidates.push(bounds.gte);
    if (bounds.gt !== undefined) minCandidates.push(bounds.gt + 1);
    const requestedMin = minCandidates.length > 0 ? Math.max(...minCandidates) : null;

    const maxCandidates = [];
    if (bounds.eq !== undefined) maxCandidates.push(bounds.eq);
    if (bounds.lte !== undefined) maxCandidates.push(bounds.lte);
    if (bounds.lt !== undefined) maxCandidates.push(bounds.lt - 1);
    const requestedMax = maxCandidates.length > 0 ? Math.min(...maxCandidates) : null;

    // Empty/inverted range can never be satisfied by fetching newer data.
    if (requestedMin !== null && requestedMax !== null && requestedMin > requestedMax) {
      return false;
    }

    return (requestedMax !== null && requestedMax > latest) || (requestedMin !== null && requestedMin > latest);
  }

  static _recordRefreshed(cacheKey, now = Date.now()) {
    setBoundedMap(
      this._lastRefreshedAt,
      cacheKey,
      now,
      MAX_TRACKER_ENTRIES,
      (ts) => now - ts >= this.REFRESH_COOLDOWN_MS
    );
    this._retryAfter.delete(cacheKey);
  }

  static _recordErrorBackoff(cacheKey, now = Date.now()) {
    const retryAt = now + this.ERROR_BACKOFF_MS;
    setBoundedMap(this._retryAfter, cacheKey, retryAt, MAX_TRACKER_ENTRIES, (ts) => now >= ts);
  }

  static async _getCachedResultsCoalesced(cacheQueryName, cacheWhere, deployment) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    const cacheKey = this._buildCacheKey(cfg.subgraph, cacheQueryName, cacheWhere, deployment);
    const existingRead = this._redisReadsInFlight.get(cacheKey);
    if (existingRead) {
      return await existingRead;
    }
    const readPromise = this._getCachedResults(cacheQueryName, cacheWhere, deployment);
    this._redisReadsInFlight.set(cacheKey, readPromise);
    try {
      return await readPromise;
    } finally {
      if (this._redisReadsInFlight.get(cacheKey) === readPromise) {
        this._redisReadsInFlight.delete(cacheKey);
      }
    }
  }

  static async _switchDeployment(sgName, newDeployment, expectedDeployment) {
    // Serialize deployment switches per subgraph so concurrent A->B and A->C switches
    // can never interleave Redis SCAN/DEL and sg-deployment SET.
    const existingSwitch = this._deploymentSwitchesInFlight.get(sgName);
    if (existingSwitch) {
      await existingSwitch;
    }
    if (expectedDeployment && this.introspectionDeployment[sgName] !== expectedDeployment) {
      return false;
    }
    if (this.introspectionDeployment[sgName] === newDeployment) {
      return true;
    }
    const switchPromise = (async () => {
      if (expectedDeployment && this.introspectionDeployment[sgName] !== expectedDeployment) {
        return false;
      }
      if (this.introspectionDeployment[sgName] === newDeployment) {
        return true;
      }
      if (typeof Discord.sendWebhookMessage === 'function') {
        Promise.resolve()
          .then(() =>
            Discord.sendWebhookMessage(
              `New deployment detected for ${sgName}, the API might need to be restarted (if the schema changed).`
            )
          )
          .catch((webhookErr) => console.error('Failed to send deployment alert webhook:', webhookErr));
      }
      // Advance in-memory deployment & invalidate BEFORE cleanup so concurrent callers never join old state
      this.introspectionDeployment[sgName] = newDeployment;
      try {
        await this._newDeploymentDetected(sgName, newDeployment);
      } catch (err) {
        console.warn(`SubgraphCache deployment cleanup failed for ${sgName}:`, err?.message ?? err);
        this._invalidateInMemory(sgName);
      }
      return true;
    })();
    this._deploymentSwitchesInFlight.set(sgName, switchPromise);
    try {
      return await switchPromise;
    } finally {
      if (this._deploymentSwitchesInFlight.get(sgName) === switchPromise) {
        this._deploymentSwitchesInFlight.delete(sgName);
      }
    }
  }

  static async _getOrRefreshBase(
    cacheQueryName,
    cacheWhere,
    rangeFilters,
    introspection,
    c,
    { deploymentRestartDepth = 0 } = {}
  ) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    const sgName = cfg.subgraph;
    const activeDeployment = this.introspectionDeployment[sgName];
    const startGen = this._cacheGeneration[sgName] ?? 0;
    const cacheKey = this._buildCacheKey(sgName, cacheQueryName, cacheWhere, activeDeployment);

    const awaitExistingRefresh = async (promise) => {
      try {
        return await promise;
      } catch (err) {
        if (err?.isDeploymentChange && err.newDeployment && deploymentRestartDepth < MAX_DEPLOYMENT_RESTARTS) {
          await this._switchDeployment(sgName, err.newDeployment, activeDeployment);
          return await this._getOrRefreshBase(cacheQueryName, cacheWhere, rangeFilters, introspection, c, {
            deploymentRestartDepth: deploymentRestartDepth + 1
          });
        }
        if (err?.isInvalidatedDuringFetch && deploymentRestartDepth < MAX_DEPLOYMENT_RESTARTS) {
          return await this._getOrRefreshBase(cacheQueryName, cacheWhere, rangeFilters, introspection, c, {
            deploymentRestartDepth: deploymentRestartDepth + 1
          });
        }
        throw err;
      }
    };

    // Join an already-running refresh BEFORE reading/parsing Redis to avoid duplicating large cached arrays on the heap.
    const existingInFlight = this._inFlight.get(cacheKey);
    if (existingInFlight) {
      return await awaitExistingRefresh(existingInFlight);
    }

    const { latest, cache } = await this._getCachedResultsCoalesced(cacheQueryName, cacheWhere, activeDeployment);
    const now = Date.now();

    // If invalidation occurred while reading Redis, do not serve or persist stale pre-clear data.
    if ((this._cacheGeneration[sgName] ?? 0) !== startGen || this.introspectionDeployment[sgName] !== activeDeployment) {
      if (deploymentRestartDepth < MAX_DEPLOYMENT_RESTARTS) {
        return await this._getOrRefreshBase(cacheQueryName, cacheWhere, rangeFilters, introspection, c, {
          deploymentRestartDepth: deploymentRestartDepth + 1
        });
      }
      throw new Error(`Subgraph cache invalidated during read for ${sgName}`);
    }

    if (cache.length > 0) {
      const retryAfter = this._retryAfter.get(cacheKey);
      if (retryAfter !== undefined && now < retryAfter) {
        return cache;
      }

      const lastRefreshed = this._lastRefreshedAt.get(cacheKey);
      if (lastRefreshed !== undefined) {
        const elapsed = now - lastRefreshed;
        const needsNewer = this._needsNewerSeason(rangeFilters, latest);
        const cooldown = needsNewer ? this.FUTURE_SEASON_REFRESH_COOLDOWN_MS : this.REFRESH_COOLDOWN_MS;
        if (elapsed < cooldown) {
          return cache;
        }
      }
    }

    // Re-check _inFlight after the coalesced Redis read so only one caller starts the upstream refresh.
    const racedInFlight = this._inFlight.get(cacheKey);
    if (racedInFlight) {
      return await awaitExistingRefresh(racedInFlight);
    }

    let deploymentChangedTo = null;
    const refreshPromise = (async () => {
      try {
        const response = await this._queryFreshResults(cacheQueryName, cacheWhere, latest, introspection, c, {
          expectedDeployment: activeDeployment
        });

        const currentDeployment = this.introspectionDeployment[sgName];
        const writeDeployment = response.deployment ?? activeDeployment;
        const staleDeployment = Boolean(currentDeployment && writeDeployment && currentDeployment !== writeDeployment);
        const invalidatedDuringFetch = staleDeployment || (this._cacheGeneration[sgName] ?? 0) !== startGen;

        if (invalidatedDuringFetch) {
          const invalidErr = new Error(`Subgraph cache invalidated during refresh for ${sgName}`);
          invalidErr.isInvalidatedDuringFetch = true;
          throw invalidErr;
        }

        const targetKey = this._buildCacheKey(sgName, cacheQueryName, cacheWhere, writeDeployment);
        const { aggregated, persisted } = await this._aggregateAndCache(
          cacheQueryName,
          cacheWhere,
          cache,
          response.results,
          {
            skipWrite: false,
            refreshFromValue: cache.length > 0 ? latest : undefined,
            deployment: writeDeployment
          }
        );
        if (persisted && aggregated.length > 0) {
          this._recordRefreshed(targetKey);
        }
        return aggregated;
      } catch (err) {
        if (err?.isDeploymentChange && err.newDeployment) {
          deploymentChangedTo = err.newDeployment;
          throw err;
        }
        if (err?.isInvalidatedDuringFetch) {
          throw err;
        }
        const invalidatedBeforeFallback =
          (this._cacheGeneration[sgName] ?? 0) !== startGen ||
          this.introspectionDeployment[sgName] !== activeDeployment;
        if (invalidatedBeforeFallback) {
          const invalidErr = new Error(`Subgraph cache invalidated during failed refresh for ${sgName}`);
          invalidErr.isInvalidatedDuringFetch = true;
          throw invalidErr;
        }
        if (cache.length > 0) {
          console.warn(
            `SubgraphCache refresh failed for ${cacheKey}; serving ${cache.length} cached entries:`,
            err?.message ?? err
          );
          this._recordErrorBackoff(cacheKey);
          return cache;
        }
        throw err;
      }
    })();

    this._inFlight.set(cacheKey, refreshPromise);
    try {
      return await refreshPromise;
    } catch (err) {
      if (err?.isDeploymentChange && (deploymentChangedTo || err.newDeployment)) {
        const newDeployment = deploymentChangedTo || err.newDeployment;
        if (this._inFlight.get(cacheKey) === refreshPromise) {
          this._inFlight.delete(cacheKey);
        }
        await this._switchDeployment(sgName, newDeployment, activeDeployment);
        if (deploymentRestartDepth < MAX_DEPLOYMENT_RESTARTS) {
          // Re-enter under the NEW deployment key so concurrent requests coalesce cleanly under the new version.
          return await this._getOrRefreshBase(cacheQueryName, cacheWhere, rangeFilters, introspection, c, {
            deploymentRestartDepth: deploymentRestartDepth + 1
          });
        }
      }
      if (err?.isInvalidatedDuringFetch && deploymentRestartDepth < MAX_DEPLOYMENT_RESTARTS) {
        return await this._getOrRefreshBase(cacheQueryName, cacheWhere, rangeFilters, introspection, c, {
          deploymentRestartDepth: deploymentRestartDepth + 1
        });
      }
      throw err;
    } finally {
      if (this._inFlight.get(cacheKey) === refreshPromise) {
        this._inFlight.delete(cacheKey);
      }
    }
  }

  static async clear(sgName, { signal } = {}) {
    let cursor = '0';
    let invalidatedInMemory = false;
    do {
      if (signal?.aborted) {
        throw new Error('GraphQL initialization aborted');
      }
      const reply = await withBoundedTimeout(
        redisClient.scan(cursor, {
          MATCH: `sg:${sgName}:*`,
          COUNT: 100
        }),
        this.REDIS_OP_TIMEOUT_MS,
        'Redis SCAN'
      );
      if (signal?.aborted) {
        throw new Error('GraphQL initialization aborted');
      }
      if (!invalidatedInMemory) {
        invalidatedInMemory = true;
        this._invalidateInMemory(sgName);
      }
      if (reply.keys.length > 0) {
        await withBoundedTimeout(redisClient.del(reply.keys), this.REDIS_OP_TIMEOUT_MS, 'Redis DEL');
      }
      cursor = String(reply.cursor);
    } while (cursor !== '0');
  }

  static _invalidateInMemory(sgName) {
    this._cacheGeneration[sgName] = (this._cacheGeneration[sgName] ?? 0) + 1;
    const prefix = `sg:${sgName}:`;
    for (const map of [this._lastRefreshedAt, this._retryAfter, this._inFlight, this._redisReadsInFlight]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) {
          map.delete(key);
        }
      }
    }
  }

  static async introspect(sgName, { signal } = {}) {
    if (signal?.aborted) {
      throw new Error('GraphQL initialization aborted');
    }
    const { deployment, schema } = await CommonSubgraphRepository.introspect(sgName, { signal });
    if (signal?.aborted) {
      throw new Error('GraphQL initialization aborted');
    }

    const fromCache = (await redisClient.get(`sg-deployment:${sgName}`)) === deployment;
    if (signal?.aborted) {
      throw new Error('GraphQL initialization aborted');
    }

    // Find the underlying types for each enabled query
    const queryInfo = {};
    const queryTypes = schema.types.find((t) => t.kind === 'OBJECT' && t.name === 'Query');
    for (const field of queryTypes.fields) {
      const configQuery = Object.entries(SG_CACHE_CONFIG).find(
        ([key, queryCfg]) => queryCfg.subgraph === sgName && queryCfg.queryName === field.name
      );
      if (configQuery) {
        let type = field.type;
        while (type.ofType) {
          type = type.ofType;
        }
        queryInfo[configQuery[0]] = {
          type: type.name
        };
      }
    }

    // Identify all fields accessible for each query
    for (const query in queryInfo) {
      const queryObject = schema.types.find((t) => t.kind === 'OBJECT' && t.name === queryInfo[query].type);
      queryInfo[query].fields = queryObject.fields.map((f) => {
        return { name: f.name, typeName: this._buildTypeName(f.type) };
      });
    }

    if (signal?.aborted) {
      throw new Error('GraphQL initialization aborted');
    }
    if (!fromCache) {
      await this._newDeploymentDetected(sgName, deployment, { signal });
    }

    if (signal?.aborted) {
      throw new Error('GraphQL initialization aborted');
    }
    this.introspectionDeployment[sgName] = deployment;
    return (this.initialIntrospection[sgName] = queryInfo);
  }

  static async _newDeploymentDetected(sgName, deployment, { signal } = {}) {
    Log.info(`New deployment detected; clearing subgraph cache for ${sgName}`);
    await this.clear(sgName, { signal });
    if (signal?.aborted) {
      throw new Error('GraphQL initialization aborted');
    }
    await withBoundedTimeout(
      redisClient.set(`sg-deployment:${sgName}`, deployment),
      this.REDIS_OP_TIMEOUT_MS,
      'Redis SET deployment'
    );
  }

  // Recursively build a type string to use in the re-exported schema
  // new Set(schema.types.flatMap((t) => t.fields?.flatMap((f) => f.type.kind)));
  static _buildTypeName(type) {
    if (['OBJECT', 'SCALAR', 'ENUM'].includes(type.kind)) {
      return type.name; // base case
    } else if (type.kind === 'NON_NULL') {
      return this._buildTypeName(type.ofType) + '!';
    } else if (type.kind === 'LIST') {
      return `[${this._buildTypeName(type.ofType)}]`;
    }
  }

  static async _getCachedResults(cacheQueryName, where, deployment = undefined) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    const cacheKey = this._buildCacheKey(cfg.subgraph, cacheQueryName, where, deployment);
    let cachedResults = [];
    try {
      const redisResult = await withBoundedTimeout(
        redisClient.get(cacheKey),
        this.REDIS_OP_TIMEOUT_MS,
        'Redis GET'
      );
      if (redisResult) {
        const parsed = JSON.parse(redisResult);
        if (Array.isArray(parsed)) {
          cachedResults = parsed;
        }
      }
    } catch (err) {
      console.warn(`SubgraphCache Redis read failed for ${cacheQueryName}:`, err?.message ?? err);
      cachedResults = [];
    }

    const resultField = cfg.paginationSettings.objectField ?? cfg.paginationSettings.field;
    return {
      latest: cachedResults?.[cachedResults.length - 1]?.[resultField] ?? cfg.paginationSettings.lastValue,
      cache: cachedResults
    };
  }

  static async _queryFreshResults(
    cacheQueryName,
    where,
    latestValue,
    introspection,
    c = C(),
    { expectedDeployment = this.introspectionDeployment[SG_CACHE_CONFIG[cacheQueryName].subgraph] } = {}
  ) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    const sgClient = cfg.client(c);
    let observedDeployment = expectedDeployment || null;

    const results = await SubgraphQueryUtil.allPaginatedSG(
      sgClient,
      `{ ${cfg.queryName} { ${introspection[cacheQueryName].fields
        .filter((f) => !cfg.omitFields?.includes(f.name))
        .concat(cfg.syntheticFields?.map((f) => ({ name: f.queryAccessor })) ?? [])
        .map((f) => f.name)
        .join(' ')} } }`,
      '',
      where,
      { ...cfg.paginationSettings, lastValue: latestValue },
      'id',
      {
        onPageMeta: (meta) => {
          const pageDeployment = meta?.deployment;
          if (!pageDeployment) {
            if (observedDeployment) {
              throw new Error(
                `Missing x-deployment header for ${cfg.subgraph}; cannot verify deployment '${observedDeployment}'.`
              );
            }
            return;
          }
          if (!observedDeployment) {
            observedDeployment = pageDeployment;
            return;
          }
          if (pageDeployment !== observedDeployment) {
            const err = new Error(
              `Subgraph deployment changed for ${cfg.subgraph} during pagination (${observedDeployment} -> ${pageDeployment})`
            );
            err.isDeploymentChange = true;
            err.previousDeployment = observedDeployment;
            err.newDeployment = pageDeployment;
            throw err;
          }
        }
      }
    );

    for (const result of results) {
      for (const syntheticField of cfg.syntheticFields ?? []) {
        result[syntheticField.objectRewritePath] = syntheticField.objectAccessor(result);
      }
    }
    return { results, deployment: observedDeployment };
  }

  static async _aggregateAndCache(
    cacheQueryName,
    where,
    cachedResults,
    freshResults,
    { skipWrite = false, refreshFromValue = undefined, deployment = undefined } = {}
  ) {
    const cfg = SG_CACHE_CONFIG[cacheQueryName];
    const resultField = cfg.paginationSettings.objectField ?? cfg.paginationSettings.field;
    const isAsc = cfg.paginationSettings.direction !== 'desc';

    // Preserve strictly older cached history and replace the successfully re-fetched interval
    // (`>= refreshFromValue` for asc, `<= refreshFromValue` for desc), deduplicating by id.
    const byId = new Map();
    for (const row of cachedResults) {
      if (!row || row.id === undefined) {
        continue;
      }
      if (refreshFromValue !== undefined) {
        const rowVal = row[resultField];
        const inRefreshedInterval = isAsc ? rowVal >= refreshFromValue : rowVal <= refreshFromValue;
        if (inRefreshedInterval) {
          continue;
        }
      }
      byId.set(row.id, row);
    }
    for (const row of freshResults) {
      if (row && row.id !== undefined) {
        byId.set(row.id, row);
      }
    }
    const aggregated = Array.from(byId.values());

    let persisted = false;
    if (!skipWrite && (aggregated.length > 0 || cachedResults.length > 0)) {
      const cacheKey = this._buildCacheKey(cfg.subgraph, cacheQueryName, where, deployment);
      try {
        await withBoundedTimeout(
          redisClient.set(cacheKey, JSON.stringify(aggregated), { EX: this.CACHE_TTL_SECONDS }),
          this.REDIS_OP_TIMEOUT_MS,
          'Redis SET'
        );
        persisted = true;
      } catch (err) {
        console.warn(`SubgraphCache Redis write failed for ${cacheQueryName}:`, err?.message ?? err);
      }
    }
    return { aggregated, persisted };
  }
}
module.exports = SubgraphCache;
