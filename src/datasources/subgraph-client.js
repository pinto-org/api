const { GraphQLClient } = require('graphql-request');

const BASE_URL = 'https://graph.pinto.money/';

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
        const res = signal ? await client.rawRequest({ query, signal }) : await client.rawRequest(query);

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
      this._clients[url] = new GraphQLClient(url);
    }
    return this._clients[url];
  }
}

module.exports = SubgraphClients;
