'use strict';

const { EventEmitter } = require('node:events');
const { Module } = require('node:module');

// Load the real adapter without starting a controller. Restore the module cache
// immediately so other tests can load the adapter with their own environment.
function loadAdapterFactory() {
  const core = require.resolve('@iobroker/adapter-core');
  const main = require.resolve('../main');
  const previousCore = require.cache[core];
  const previousMain = require.cache[main];
  try {
    const stub = new Module(core);
    stub.exports = { Adapter: EventEmitter };
    stub.loaded = true;
    require.cache[core] = stub;
    delete require.cache[main];
    return require('../main');
  } finally {
    if (previousCore) require.cache[core] = previousCore;
    else delete require.cache[core];
    if (previousMain) require.cache[main] = previousMain;
    else delete require.cache[main];
  }
}

const createAdapter = loadAdapterFactory();

module.exports = function createTestAdapter() {
  const adapter = createAdapter();
  const messages = { info: [], warn: [], error: [] };
  Object.assign(adapter, {
    session: { access_token: 'offline-test' },
    accessTokenExpiresAt: Infinity,
    config: { ...require('../io-package.json').native },
    log: {
      debug: () => {},
      info: message => messages.info.push(message),
      warn: message => messages.warn.push(message),
      error: message => messages.error.push(message),
    },
    requestClient: async () => { throw new Error('Unexpected HTTP request in test'); },
    getStateAsync: async () => null,
    setTimeout: () => {},
    clearTimeout: () => {},
  });
  return { adapter, messages };
};
