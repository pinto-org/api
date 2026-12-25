const { GraphQLClient } = require('graphql-request');

const BASE_URL = 'https://graph.pinto.money/';

// The proxy refuses requests over its rate limit without processing them, and the limit refills continuously.
const RATE_LIMIT_RETRY_DELAYS_MS = [300, 900];

async function rawRequest(client, query, signal) {
  for (let attempt = 0; ; ++attempt) {
    try {
      return signal ? await client.rawRequest({ query, signal }) : await client.rawRequest(query);
    } catch (err) {
      if (err?.response?.status !== 429 || attempt === RATE_LIMIT_RETRY_DELAYS_MS.length || signal?.aborted) {
        throw err;
      }
      // Up to 50% extra, so that requests refused together do not return together
      const delay = RATE_LIMIT_RETRY_DELAYS_MS[attempt] * (1 + Math.random() / 2);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function readHeader(headers, name) {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? null;
  }
  return headers[name] ?? headers[name.toLowerCase()] ?? null;
}

function extractMeta(headers) {
  if (!headers) {
    return null;
  }
  return {
    version: readHeader(headers, 'x-version'),
    deployment: readHeader(headers, 'x-deployment'),
    indexedBlock: readHeader(headers, 'x-indexed-block')
  };
}

class SubgraphClients {
  static _clients = {};

  static baseUrl() {
    return BASE_URL;
  }

  static named(name) {
    return SubgraphClients.fromUrl(BASE_URL + name);
  }

  // let callNumber = 1;
  static fromUrl(url) {
    const requestFunction = async (query, options = {}) => {
      const client = this._getClient(url);
      let timeoutId;
      let controller;
      let signal = options.signal;

      if (!signal && options.timeoutMs > 0) {
        controller = new AbortController();
        signal = controller.signal;
        timeoutId = setTimeout(() => {
          controller.abort(new Error(`Subgraph request timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
      }

      try {
        const res = await rawRequest(client, query, signal);

        // Attach response metadata to the client function and pass per-call metadata via onMeta
        const meta = extractMeta(res.headers);
        requestFunction.meta = meta;
        options.onMeta?.(meta);

        return res.data;
      } catch (err) {
        const errorMeta = extractMeta(err?.response?.headers);
        if (errorMeta?.deployment) {
          requestFunction.meta = errorMeta;
          options.onMeta?.(errorMeta);
        }
        throw err;
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }
    };
    return requestFunction;
  }

  static _getClient(url) {
    if (!this._clients[url]) {
      // The fetch bundled with graphql-request fails on larger responses in recent versions of Node 22
      this._clients[url] = new GraphQLClient(url, { fetch: globalThis.fetch });
    }
    return this._clients[url];
  }
}

module.exports = SubgraphClients;
