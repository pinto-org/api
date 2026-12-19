const { parseValue, print } = require('graphql');

const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 300;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_OVERALL_TIMEOUT_MS = 90_000;
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'EAI_AGAIN'
]);

const INT_RE = /^-?\d+$/;
const DEC_RE = /^-?\d+(?:\.\d+)?$/;
const SCI_RE = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeDecimalString(str) {
  const s = String(str).trim();
  if (DEC_RE.test(s)) {
    return s;
  }
  const match = SCI_RE.exec(s);
  if (!match) {
    return null;
  }
  const [, sign, intPart, fracPart = '', expRaw] = match;
  const exp = parseInt(expRaw, 10);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 10_000) {
    return null;
  }
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

function compareDecimalStrings(aStr, bStr) {
  const aNorm = normalizeDecimalString(aStr);
  const bNorm = normalizeDecimalString(bStr);
  if (aNorm === null || bNorm === null) {
    const diff = Number(aStr) - Number(bStr);
    return Number.isNaN(diff) ? String(aStr).localeCompare(String(bStr)) : diff;
  }
  const aNeg = aNorm.startsWith('-');
  const bNeg = bNorm.startsWith('-');
  const [aIntRaw, aFrac = ''] = (aNeg ? aNorm.slice(1) : aNorm).split('.');
  const [bIntRaw, bFrac = ''] = (bNeg ? bNorm.slice(1) : bNorm).split('.');
  const aInt = aIntRaw.replace(/^0+(?=\d)/, '');
  const bInt = bIntRaw.replace(/^0+(?=\d)/, '');
  const aIsZero = aInt === '0' && /^0*$/.test(aFrac);
  const bIsZero = bInt === '0' && /^0*$/.test(bFrac);
  if (aIsZero && bIsZero) {
    return 0;
  }
  if (aNeg !== bNeg) {
    return aNeg ? -1 : 1;
  }

  let cmp = 0;
  if (aInt.length !== bInt.length) {
    cmp = aInt.length - bInt.length;
  } else if (aInt !== bInt) {
    cmp = aInt < bInt ? -1 : 1;
  } else {
    const maxFrac = Math.max(aFrac.length, bFrac.length);
    const aFracPad = aFrac.padEnd(maxFrac, '0');
    const bFracPad = bFrac.padEnd(maxFrac, '0');
    if (aFracPad !== bFracPad) {
      cmp = aFracPad < bFracPad ? -1 : 1;
    }
  }
  return aNeg ? -cmp : cmp;
}

function isTransientSubgraphError(err) {
  if (!err) {
    return false;
  }
  if (err.isOverallTimeout) {
    return false;
  }
  if (err.isRequestTimeout || err.name === 'AbortError' || err.name === 'TimeoutError') {
    return true;
  }
  const status = err.response?.status ?? err.status;
  if (TRANSIENT_HTTP_STATUSES.has(status)) {
    return true;
  }
  const code = err.code ?? err.cause?.code;
  if (TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }
  const message = String(err.message ?? '');
  return (
    /\(Code:\s*(429|502|503|504)\)/.test(message) ||
    /Subgraph has not indexed up to the latest block/i.test(message) ||
    /fetch failed/i.test(message) ||
    /timed out/i.test(message)
  );
}

function parsePaginationPath(paginationField) {
  const parts = String(paginationField)
    .split(/:\s*\{/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    parentPath: parts.slice(0, -1),
    leafField: parts[parts.length - 1]
  };
}

function parseWhereObject(where) {
  if (!where || !String(where).trim()) {
    return { kind: 'ObjectValue', fields: [] };
  }
  const ast = parseValue(`{ ${where} }`);
  if (ast.kind !== 'ObjectValue') {
    throw new Error('Invalid GraphQL where clause');
  }
  return ast;
}

function valueToAstNode(value) {
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      return { kind: 'IntValue', value: String(value) };
    }
    return { kind: 'FloatValue', value: String(value) };
  }
  return { kind: 'StringValue', value: String(value), block: false };
}

function pickTighterCursorNode(lastValue, existingNode, direction) {
  const cursorNode = valueToAstNode(lastValue);
  if (!existingNode) {
    return cursorNode;
  }

  const cursorStr = String(lastValue);
  const existingStr =
    existingNode.kind === 'IntValue' || existingNode.kind === 'FloatValue' || existingNode.kind === 'StringValue'
      ? existingNode.value
      : null;

  if (existingStr !== null) {
    const cursorNorm = normalizeDecimalString(cursorStr);
    const existingNorm = normalizeDecimalString(existingStr);
    if (cursorNorm !== null && existingNorm !== null) {
      let cmp;
      if (INT_RE.test(cursorNorm) && INT_RE.test(existingNorm)) {
        const a = BigInt(existingNorm);
        const b = BigInt(cursorNorm);
        cmp = a > b ? 1 : a < b ? -1 : 0;
      } else {
        cmp = compareDecimalStrings(existingNorm, cursorNorm);
      }
      const existingIsTighter = direction === 'asc' ? cmp > 0 : cmp < 0;
      if (existingIsTighter) {
        // Keep the cursor's GraphQL scalar type (Int/Float vs String) when comparing mixed representations
        return typeof lastValue === 'number' && existingNode.kind === 'StringValue'
          ? valueToAstNode(Number(existingNorm))
          : existingNode;
      }
      return cursorNode;
    }

    if (typeof lastValue === 'string' && existingNode.kind === 'StringValue') {
      const existingIsTighter = direction === 'asc' ? existingStr > cursorStr : existingStr < cursorStr;
      return existingIsTighter ? existingNode : cursorNode;
    }
  }

  return cursorNode;
}

function upsertCursorInObject(objectNode, parentPath, cursorKey, lastValue, direction) {
  if (parentPath.length === 0) {
    let existingCursorValue = null;
    const otherFields = [];
    for (const field of objectNode.fields) {
      if (field.name.value === cursorKey) {
        existingCursorValue = field.value;
      } else {
        otherFields.push(field);
      }
    }
    const mergedCursorNode = pickTighterCursorNode(lastValue, existingCursorValue, direction);
    return {
      kind: 'ObjectValue',
      fields: [
        {
          kind: 'ObjectField',
          name: { kind: 'Name', value: cursorKey },
          value: mergedCursorNode
        },
        ...otherFields
      ]
    };
  }

  const [head, ...rest] = parentPath;
  const mergedNestedFields = [];
  const otherFields = [];
  for (const field of objectNode.fields) {
    if (field.name.value === head && field.value.kind === 'ObjectValue') {
      mergedNestedFields.push(...field.value.fields);
    } else if (field.name.value !== head) {
      otherFields.push(field);
    }
  }

  const nestedObject = upsertCursorInObject(
    { kind: 'ObjectValue', fields: mergedNestedFields },
    rest,
    cursorKey,
    lastValue,
    direction
  );

  return {
    kind: 'ObjectValue',
    fields: [
      {
        kind: 'ObjectField',
        name: { kind: 'Name', value: head },
        value: nestedObject
      },
      ...otherFields
    ]
  };
}

function buildPaginatedWhereClause(whereAst, pagination, lastValue) {
  const whereSuffix = pagination.direction === 'asc' ? '_gte' : '_lte';
  const { parentPath, leafField } = parsePaginationPath(pagination.field);
  const cursorKey = `${leafField}${whereSuffix}`;
  const mergedAst = upsertCursorInObject(whereAst, parentPath, cursorKey, lastValue, pagination.direction);
  return print(mergedAst);
}

class SubgraphQueryUtil {
  static isTransientSubgraphError = isTransientSubgraphError;
  static parsePaginationPath = parsePaginationPath;
  static compareDecimalStrings = compareDecimalStrings;

  /**
   * Paginates a given subgraph query according to Graph Protocol's GraphQL API spec.
   * Only a single entity type should be requested at a time.
   *
   * @param {function} subgraphClient
   * @param {string} query - the query to be paginated. Must NOT include any where clause here.
   * @param {string} block - (optional) block argument, of the form `block: {number: ${value}}`
   * @param {string} where - (optional) additional fields to search by, of the form `field: "${value}, ..."`
   * @param {object} pagination - the fields to paginate on, their prior values, and direction
   * @param {string} idColumn - the identity column. defaults to 'id'.
   * @param {object} options - optional retry/timeout/page settings
   * @returns all results matching the query
   *
   * Note that graphql can only order by a single field, and therefore it is possible for
   * some results to be skipped in the case of paginating by multiple fields
   */
  static async allPaginatedSG(subgraphClient, query, block, where, pagination, idColumn = 'id', options = {}) {
    const PAGE_SIZE = options.pageSize ?? DEFAULT_PAGE_SIZE;
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const overallTimeoutMs = options.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
    const deadlineAt = overallTimeoutMs > 0 ? Date.now() + overallTimeoutMs : Infinity;
    const whereAst = parseWhereObject(where);

    let lastValue = pagination.lastValue;
    const seenIndexById = new Map();
    const retval = [];
    let pageCount = 0;

    while (lastValue !== undefined) {
      if (pageCount >= maxPages) {
        throw new Error(`Subgraph pagination exceeded max pages (${maxPages}) at ${pagination.field}=${lastValue}.`);
      }
      pageCount += 1;

      const whereClause = buildPaginatedWhereClause(whereAst, pagination, lastValue);
      const paginateArguments = `(${block} where: ${whereClause} first: ${PAGE_SIZE} orderBy: ${pagination.orderBy ?? pagination.field} orderDirection: ${pagination.direction})`;
      let entityName = '';
      // Add the generated arguments to the query
      const paginatedQuery = query.replace(/(\w+)\s{/, (match, p1) => {
        entityName = p1;
        return `${entityName} ${paginateArguments} {`;
      });

      let pageMeta;
      let result;
      try {
        result = await this._executeWithRetry(subgraphClient, paginatedQuery, {
          maxRetries,
          retryDelayMs,
          requestTimeoutMs,
          deadlineAt,
          onMeta: (meta) => {
            pageMeta = meta;
          }
        });
      } catch (err) {
        if (options.onPageMeta && pageMeta) {
          await options.onPageMeta(pageMeta);
        }
        throw err;
      }

      if (options.onPageMeta) {
        await options.onPageMeta(pageMeta ?? subgraphClient.meta);
      }

      const rows = result?.[entityName];
      if (!Array.isArray(rows)) {
        throw new Error(`Unexpected subgraph response for '${entityName}': expected an array.`);
      }
      if (rows.length === 0) {
        break;
      }

      // Track all IDs seen on prior pages (id -> index in retval) so:
      // 1) partial overlaps across non-unique pagination values can never loop, and
      // 2) overlapping boundary rows are reconciled with the newer page's finalized values.
      let newRowsOnPage = 0;
      const pageIndices = [];
      const currentPageIds = new Set();
      for (const r of rows) {
        if (!r || r[idColumn] === undefined || r[idColumn] === null || r[idColumn] === '') {
          throw new Error(`The result did not include the identity column '${idColumn}'.`);
        }
        const rowId = r[idColumn];
        currentPageIds.add(rowId);
        if (seenIndexById.has(rowId)) {
          retval[seenIndexById.get(rowId)] = r;
        } else {
          const idx = retval.length;
          retval.push(r);
          pageIndices.push([rowId, idx]);
          newRowsOnPage += 1;
        }
      }

      // If this page moved past the boundary value (or finished), prune any prior-page rows at the
      // exact boundary cursor value that disappeared between pages (e.g. stopped matching a filter).
      const lastRowOfPage = rows[rows.length - 1];
      const pageEndCursor = pagination.objectAccessor?.(lastRowOfPage) ?? lastRowOfPage[pagination.field];
      if (pageCount > 1 && (rows.length < PAGE_SIZE || pageEndCursor !== lastValue)) {
        let removedAny = false;
        for (let i = retval.length - 1; i >= 0; i -= 1) {
          const row = retval[i];
          const existingCursor = pagination.objectAccessor?.(row) ?? row[pagination.field];
          if (existingCursor === lastValue && !currentPageIds.has(row[idColumn])) {
            retval.splice(i, 1);
            removedAny = true;
          }
        }
        if (removedAny) {
          seenIndexById.clear();
          for (let i = 0; i < retval.length; i += 1) {
            const id = retval[i][idColumn];
            if (!seenIndexById.has(id)) {
              seenIndexById.set(id, i);
            }
          }
        } else {
          for (const [id, idx] of pageIndices) {
            if (!seenIndexById.has(id)) {
              seenIndexById.set(id, idx);
            }
          }
        }
      } else {
        for (const [id, idx] of pageIndices) {
          if (!seenIndexById.has(id)) {
            seenIndexById.set(id, idx);
          }
        }
      }

      if (rows.length < PAGE_SIZE) {
        break;
      }

      if (newRowsOnPage === 0) {
        throw new Error(
          `Subgraph pagination stalled for '${entityName}' at ${pagination.field}=${lastValue}: repeated full page with no new '${idColumn}' values.`
        );
      }

      const lastRow = rows[PAGE_SIZE - 1];
      const nextLastValue = pagination.objectAccessor?.(lastRow) ?? lastRow[pagination.field];
      if (nextLastValue === undefined || nextLastValue === null) {
        throw new Error(
          `Subgraph pagination missing cursor field '${pagination.field}' on final row of full page for '${entityName}'.`
        );
      }
      lastValue = nextLastValue;
    }
    return retval;
  }

  static async _callWithTimeout(subgraphClient, query, timeoutMs, onMeta) {
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
      return await subgraphClient(query, { onMeta });
    }
    const controller = new AbortController();
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error(`Subgraph request timed out after ${timeoutMs}ms`);
        err.isRequestTimeout = true;
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });

    try {
      return await Promise.race([subgraphClient(query, { signal: controller.signal, onMeta }), timeoutPromise]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  static async _executeWithRetry(subgraphClient, query, { maxRetries, retryDelayMs, requestTimeoutMs, deadlineAt, onMeta }) {
    let attempt = 0;
    while (true) {
      const remainingMs = deadlineAt === Infinity ? Infinity : deadlineAt - Date.now();
      if (remainingMs <= 0) {
        const err = new Error('Subgraph pagination overall deadline exceeded');
        err.isOverallTimeout = true;
        throw err;
      }
      const attemptTimeoutMs =
        requestTimeoutMs > 0 ? Math.min(requestTimeoutMs, remainingMs) : remainingMs;

      try {
        return await this._callWithTimeout(subgraphClient, query, attemptTimeoutMs, onMeta);
      } catch (err) {
        const postRemainingMs = deadlineAt === Infinity ? Infinity : deadlineAt - Date.now();
        if (postRemainingMs <= 0) {
          const timeoutErr = new Error('Subgraph pagination overall deadline exceeded');
          timeoutErr.isOverallTimeout = true;
          throw timeoutErr;
        }
        if (attempt >= maxRetries || !isTransientSubgraphError(err)) {
          throw err;
        }
        attempt += 1;
        if (retryDelayMs > 0) {
          const delay = Math.min(retryDelayMs * attempt, Math.max(0, postRemainingMs));
          if (delay > 0) {
            await sleep(delay);
          }
        }
      }
    }
  }
}

module.exports = SubgraphQueryUtil;
