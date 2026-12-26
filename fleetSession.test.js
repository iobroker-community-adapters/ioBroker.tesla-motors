'use strict';

const { expect } = require('chai');
const { utils } = require('@iobroker/testing');
const { createClock } = require('@sinonjs/fake-timers');
const { inspect } = require('node:util');
const sinon = require('sinon');

// Load the real adapter with ioBroker's in-memory database, not js-controller.
function loadAdapter() {
  const core = require.resolve('@iobroker/adapter-core');
  const main = require.resolve('./main');
  const previousCore = require.cache[core];
  const previousMain = require.cache[main];
  class Adapter {
    constructor(options) {
      Object.assign(this, utils.unit.createMocks(options).adapter);
    }
  }
  try {
    delete require.cache[main];
    require.cache[core] = { loaded: true, exports: { Adapter } };
    return require('./main');
  } finally {
    if (previousMain) require.cache[main] = previousMain;
    else delete require.cache[main];
    if (previousCore) require.cache[core] = previousCore;
    else delete require.cache[core];
  }
}

const createAdapter = loadAdapter();
const login = {
  clientId: 'example',
  clientSecret: 'private-client-secret',
  codeUrl: 'https://auth.tesla.com/void/callback?code=private-auth-code',
  intervalNormal: 180,
};
const tokens = { access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600 };
const failure = (status) => ({
  message: 'private-error-message',
  config: { data: 'private-request' },
  response: { status, data: { error: 'invalid_grant', error_description: 'private-response' } },
});

function pauseSessionWrite(adapter) {
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const save = adapter.setStateAsync;
  adapter.setStateAsync = async (...args) => {
    if (args[0] === 'info.fleetSession') {
      writing.resolve();
      await release.promise;
    }
    return save(...args);
  };
  return { writing: writing.promise, release: release.resolve };
}

describe('Fleet OAuth session', () => {
  let adapter;
  let clock;

  beforeEach(() => {
    clock = createClock();
    sinon.stub(Date, 'now').callsFake(() => clock.now);
    setupAdapter(sinon.stub().resolves({ data: { ...tokens } }));
  });

  afterEach(() => sinon.restore());

  function setupAdapter(requestClient) {
    adapter = createAdapter({ config: { ...login } });
    Object.assign(adapter, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      restart: sinon.spy(),
      getDeviceList: sinon.stub().resolves(),
      updateDevices: sinon.stub().resolves(),
      requestClient,
    });
  }

  async function start(session) {
    await adapter.setStateAsync('info.fleetSession', JSON.stringify(session), true);
    await adapter.onReady();
  }

  async function storedSession() {
    return JSON.parse((await adapter.getStateAsync('info.fleetSession')).val);
  }

  async function restart() {
    expectSafeLogs();
    await adapter.onUnload(() => {});
    const saved = await storedSession();
    setupAdapter(adapter.requestClient);
    await start(saved);
  }

  function grants() {
    return adapter.requestClient.getCalls().map(({ args }) => new URLSearchParams(args[0].data).get('grant_type'));
  }

  function expectSafeLogs() {
    for (const level of ['debug', 'info', 'warn', 'error']) {
      expect(inspect(adapter.log[level].args, { depth: null })).not.to.include('private-');
    }
  }

  it('uses an empty saved object for a single initial login and keeps polling', async () => {
    adapter.requestClient.callsFake(async ({ data }) => {
      const params = new URLSearchParams(data);
      if (params.get('grant_type') === 'refresh_token' && !params.get('refresh_token')) {
        throw failure(400);
      }
      return { data: { ...tokens } };
    });
    await start({});
    await clock.tickAsync(180000);
    expect(grants()).to.deep.equal(['authorization_code']);
    expect(await storedSession()).to.include(tokens);
    expect(adapter.updateDevices.callCount).to.equal(2);
    expectSafeLogs();
  });

  it('does not save an empty session on unload without a login', async () => {
    adapter.config.codeUrl = '';
    await adapter.onReady();
    await adapter.onUnload(() => {});
    expect((await adapter.getStateAsync('info.fleetSession'))?.val).not.to.equal('{}');
    expect(grants()).to.deep.equal([]);
  });

  it('does not persist a failed reservation of an unused Code URL on unload', async () => {
    await adapter.setStateAsync('info.fleetSession', '{}', true);
    const save = adapter.setStateAsync;
    let fail = true;
    adapter.setStateAsync = async (...args) => {
      if (fail && args[0] === 'info.fleetSession') {
        fail = false;
        throw new Error('private-storage-error');
      }
      return save(...args);
    };
    await adapter.onReady();
    expect(grants()).to.deep.equal([]);
    expect(adapter.session).to.deep.equal({});
    await restart();
    expect(grants()).to.deep.equal(['authorization_code']);
    expect(await storedSession()).to.include(tokens);
  });

  it('releases the Code URL if shutdown interrupts the reservation before sending it', async () => {
    const { writing, release } = pauseSessionWrite(adapter);
    const ready = adapter.onReady();
    await writing;
    const unloading = adapter.onUnload(() => {});
    release();
    await Promise.all([ready, unloading]);
    expect(grants()).to.deep.equal([]);
    expect((await adapter.getStateAsync('info.fleetSession')).val).to.equal('');
  });

  it('waits for initial login and session persistence before finishing unload', async () => {
    const sent = Promise.withResolvers();
    const response = Promise.withResolvers();
    adapter.requestClient.callsFake(() => {
      sent.resolve();
      return response.promise;
    });
    const ready = start({});
    await sent.promise;
    const { writing, release } = pauseSessionWrite(adapter);
    const finished = sinon.spy();
    const unloading = adapter.onUnload(finished);
    await clock.tickAsync(1);
    expect(finished.callCount).to.equal(0);
    response.resolve({ data: { ...tokens } });
    await writing;
    await clock.tickAsync(1);
    expect(finished.callCount).to.equal(0);
    release();
    await Promise.all([ready, unloading]);
    expect(finished.callCount).to.equal(1);
    expect(await storedSession()).to.include(tokens);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expect(adapter.getDeviceList.callCount).to.equal(0);
    expect(clock.countTimers()).to.equal(0);
    expect(grants()).to.deep.equal(['authorization_code']);
  });

  it('migrates a valid legacy session and saves the replacement instead of exchanging the Code URL', async () => {
    await adapter.setForeignObjectAsync('system.adapter.tesla-motors.0', {
      type: 'instance',
      native: { fleetSession: { refresh_token: 'private-legacy' } },
    });
    await adapter.onReady();
    expect(grants()).to.deep.equal(['refresh_token']);
    expect(new URLSearchParams(adapter.requestClient.firstCall.args[0].data).get('refresh_token')).to.equal('private-legacy');
    expect(await storedSession()).to.include(tokens);
    expectSafeLogs();
  });

  it('does not log the contents of an unreadable saved session', async () => {
    await adapter.setStateAsync('info.fleetSession', 'private-corrupt-state', true);
    await adapter.onReady();
    expect(grants()).to.deep.equal([]);
    expectSafeLogs();
  });

  it('does not assume a malformed saved session means the Code URL is unused', async () => {
    await start(['private-corrupt-state']);
    expect(grants()).to.deep.equal([]);
    expectSafeLogs();
  });

  it('does not send an authorization request for a callback without a code', async () => {
    adapter.config.codeUrl = 'https://auth.tesla.com/void/callback?error=private-failure';
    await adapter.onReady();
    expect(grants()).to.deep.equal([]);
    expectSafeLogs();
  });

  for (const refreshToken of [undefined, ' ']) {
    it(`never sends a ${refreshToken ? 'blank' : 'missing'} refresh token, including on 401 and on restart`, async () => {
      adapter.requestClient.resolves({ data: { access_token: tokens.access_token, refresh_token: refreshToken, expires_in: 210 } });
      await start({});
      expect(adapter.getDeviceList.callCount).to.equal(1);
      adapter.scheduleTokenRefresh();
      await clock.tickAsync(60000);
      await adapter.refreshToken();
      expect(grants()).to.deep.equal(['authorization_code']);
      expect(adapter.session.access_token).to.equal(undefined);
      expect(JSON.stringify(adapter.log.warn.args)).to.include('offline_access');
      await restart();
      expect(grants()).to.deep.equal(['authorization_code']);
      expectSafeLogs();
    });
  }

  it('marks an access-only session disconnected at expiry even with polling disabled', async () => {
    adapter.config.intervalNormal = 0;
    adapter.requestClient.resolves({ data: { access_token: tokens.access_token, expires_in: 60 } });
    const refresh = sinon.spy(adapter, 'refreshToken');
    await start({});
    await clock.tickAsync(59999);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    await clock.tickAsync(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expect(adapter.session.access_token).to.equal(undefined);
    expect(adapter.updateDevices.callCount).to.equal(0);
    expect(refresh.callCount).to.equal(0);
    expect(clock.countTimers()).to.equal(0);
    expect(grants()).to.deep.equal(['authorization_code']);
  });

  it('coalesces 401s with an overlapping refresh and persists the rotated token before another grant', async () => {
    await start({});
    const request = Promise.withResolvers();
    adapter.requestClient.onSecondCall().returns(request.promise);
    adapter.scheduleTokenRefresh();
    await clock.tickAsync(30000);
    const pending = adapter.refreshToken();
    adapter.scheduleTokenRefresh();
    request.resolve({ data: { ...tokens, refresh_token: 'private-rotated' } });
    await pending;
    await clock.tickAsync(30000);
    expect(grants()).to.deep.equal(['authorization_code', 'refresh_token']);
    expect((await storedSession()).refresh_token).to.equal('private-rotated');
    await adapter.refreshToken();
    expect(new URLSearchParams(adapter.requestClient.lastCall.args[0].data).get('refresh_token')).to.equal('private-rotated');
    expectSafeLogs();
  });

  it('does not let a queued 401 refresh run again after proactive renewal', async () => {
    await start({});
    await clock.tickAsync(3390000);
    adapter.scheduleTokenRefresh();
    await clock.tickAsync(30000);
    expect(grants()).to.deep.equal(['authorization_code', 'refresh_token']);
  });

  it('keeps the refresh locked while the rotated token is being saved', async () => {
    await start(tokens);
    const { writing, release } = pauseSessionWrite(adapter);
    const first = adapter.refreshToken();
    await writing;
    const second = adapter.refreshToken();
    release();
    await Promise.all([first, second]);
    expect(grants()).to.deep.equal(['refresh_token', 'refresh_token']);
  });

  it('does not reconnect or start new timers when a refresh completes during unload', async () => {
    await start(tokens);
    const request = Promise.withResolvers();
    adapter.requestClient.onSecondCall().returns(request.promise);
    const pending = adapter.refreshToken();
    const finished = sinon.spy();
    const unloading = adapter.onUnload(finished);
    await clock.tickAsync(1);
    expect(finished.callCount).to.equal(0);
    request.resolve({ data: { ...tokens, refresh_token: 'private-late' } });
    await Promise.all([pending, unloading]);
    expect(finished.callCount).to.equal(1);
    expect(clock.countTimers()).to.equal(0);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expect((await storedSession()).refresh_token).to.equal('private-late');
  });

  it('budgets controller shutdown for the OAuth timeout plus persistence', async () => {
    await start(tokens);
    const request = Promise.withResolvers();
    adapter.requestClient.onSecondCall().returns(request.promise);
    const pending = adapter.refreshToken();
    const finished = sinon.spy();
    const stop = adapter.onUnload(finished);
    const timeout = adapter.requestClient.secondCall.args[0].timeout;
    const deadline = require('./io-package.json').common.stopTimeout || 500;
    await clock.tickAsync(timeout - 1);
    expect(finished.callCount).to.equal(0);
    request.resolve({ data: { ...tokens, refresh_token: 'private-shutdown' } });
    await Promise.all([pending, stop]);
    expect((await storedSession()).refresh_token).to.equal('private-shutdown');
    expect(finished.callCount).to.equal(1);
    expect(deadline).to.be.greaterThan(timeout + 1000);
  });

  for (const persistent of [false, true]) {
    it(`retries a failed session write without another OAuth request (${persistent ? 'persistent' : 'temporary'})`, async () => {
      await start(tokens);
      adapter.requestClient.onSecondCall().resolves({ data: { ...tokens, refresh_token: 'private-rotated' } });
      const save = adapter.setStateAsync;
      let writes = 0;
      adapter.setStateAsync = async (...args) => {
        if (args[0] === 'info.fleetSession' && (++writes === 1 || persistent)) throw new Error('private-storage');
        return save(...args);
      };
      expect(await adapter.refreshToken()).to.equal(!persistent);
      expect(writes).to.equal(2);
      expect(adapter.canUseFleet()).to.equal(!persistent);
      if (persistent) {
        await adapter.updateDrive('A');
        await adapter.refreshToken();
        await clock.tickAsync(180000);
        expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
        expect(clock.countTimers()).to.equal(0);
        adapter.setStateAsync = save;
        await adapter.onUnload(() => {});
      }
      expect((await storedSession()).refresh_token).to.equal('private-rotated');
      expect(grants()).to.deep.equal(['refresh_token', 'refresh_token']);
      expectSafeLogs();
    });
  }

  it('does not start regular or location polling if unload interrupts the first poll', async () => {
    const poll = Promise.withResolvers();
    const started = Promise.withResolvers();
    adapter.config.locationInterval = 30;
    adapter.updateDevices.callsFake(() => {
      started.resolve();
      return poll.promise;
    });
    const ready = start({});
    await started.promise;
    await adapter.onUnload(() => {});
    poll.resolve();
    await ready;
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect(clock.countTimers()).to.equal(0);
  });

  it('does not recreate disabled polling timers if durable rotation fails during the first poll', async () => {
    adapter.config.locationInterval = 30;
    adapter.updateDevices.onFirstCall().callsFake(async () => {
      const save = adapter.setStateAsync;
      adapter.setStateAsync = async (...args) => {
        if (args[0] === 'info.fleetSession') throw new Error('private-storage');
        return save(...args);
      };
      expect(await adapter.refreshToken()).to.equal(false);
    });
    await start({});
    expect(clock.countTimers()).to.equal(0);
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expectSafeLogs();
  });

  it('keeps polling if the first poll finishes during a successful session write retry', async () => {
    const retry = Promise.withResolvers();
    const writing = Promise.withResolvers();
    let renewal;
    adapter.updateDevices.onFirstCall().callsFake(async () => {
      const save = adapter.setStateAsync;
      let failed = false;
      adapter.setStateAsync = async (...args) => {
        if (args[0] === 'info.fleetSession') {
          if (!failed) {
            failed = true;
            throw new Error('private-storage');
          }
          writing.resolve();
          await retry.promise;
        }
        return save(...args);
      };
      renewal = adapter.refreshToken();
      await writing.promise;
    });
    await start({});
    retry.resolve();
    expect(await renewal).to.equal(true);
    await clock.tickAsync(180000);
    expect(adapter.updateDevices.callCount).to.equal(2);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('does not accept an access-only token that expires while being saved', async () => {
    const { writing, release } = pauseSessionWrite(adapter);
    const accepting = adapter.acceptSession({ access_token: tokens.access_token, expires_in: 60 });
    await writing;
    await clock.tickAsync(60000);
    release();
    expect(await accepting).to.equal(false);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expect(clock.countTimers()).to.equal(0);
  });

  it('initializes once after renewing a first token that expired during storage', async () => {
    adapter.requestClient.onFirstCall().resolves({ data: { ...tokens, expires_in: 60 } });
    await adapter.setStateAsync('info.fleetSession', JSON.stringify(tokens), true);
    const { writing, release } = pauseSessionWrite(adapter);
    const ready = adapter.onReady();
    await writing;
    await clock.tickAsync(61000);
    release();
    await ready;
    expect(adapter.getDeviceList.callCount).to.equal(0);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    await clock.tickAsync(10000);
    expect(grants()).to.deep.equal(['refresh_token', 'refresh_token']);
    expect(adapter.getDeviceList.callCount).to.equal(1);
    expect(adapter.updateDevices.callCount).to.equal(1);
    await clock.tickAsync(180000);
    expect(adapter.updateDevices.callCount).to.equal(2);
  });

  it('resumes initial product discovery after a renewable 401, even with polling disabled', async () => {
    delete adapter.getDeviceList;
    adapter.config.intervalNormal = 0;
    adapter.requestClient.onSecondCall().rejects(failure(401));
    adapter.requestClient.onCall(3).resolves({ data: { response: [] } });
    await start({});
    await clock.tickAsync(30000);
    const urls = adapter.requestClient.getCalls().map(({ args }) => new URL(args[0].url).pathname);
    expect(urls).to.deep.equal(['/oauth2/v3/token', '/api/1/products', '/oauth2/v3/token', '/api/1/products']);
    expect(adapter.updateDevices.callCount).to.equal(0);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
  });

  it('does not loop through grants and discovery if products keeps rejecting fresh tokens', async () => {
    delete adapter.getDeviceList;
    adapter.config.intervalNormal = 0;
    adapter.requestClient.callsFake(async ({ url }) => {
      if (url.endsWith('/products')) throw failure(401);
      return { data: { ...tokens } };
    });
    await start({});
    await clock.tickAsync(600000);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', null]);
    expect(adapter.updateDevices.callCount).to.equal(0);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expect((await storedSession()).refresh_token).to.equal(tokens.refresh_token);
    expect(clock.countTimers()).to.equal(0);
    expectSafeLogs();
  });

  it('does not start an empty poll loop when rediscovery fails with HTTP 503 after renewal', async () => {
    delete adapter.getDeviceList;
    adapter.requestClient.onSecondCall().rejects(failure(401));
    adapter.requestClient.onCall(3).rejects(failure(503));
    await start({});
    await clock.tickAsync(600000);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', null]);
    expect(adapter.updateDevices.callCount).to.equal(0);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    expect(clock.countTimers()).to.equal(0);
    expectSafeLogs();
  });

  for (const result of ['success', 'temporary failure']) {
    it(`keeps a failed rediscovery terminal when an in-flight grant ends in ${result}`, async () => {
      delete adapter.getDeviceList;
      adapter.subscribeStates = sinon.spy();
      const products = Promise.withResolvers();
      const renewal = Promise.withResolvers();
      adapter.requestClient.onSecondCall().rejects(failure(401));
      adapter.requestClient.onThirdCall().resolves({ data: { ...tokens, expires_in: 60 } });
      adapter.requestClient.onCall(3).returns(products.promise);
      adapter.requestClient.onCall(4).returns(renewal.promise);
      await start({});
      await clock.tickAsync(60000);
      expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', null, 'refresh_token']);
      products.reject(failure(503));
      await clock.tickAsync(1);
      if (result === 'success') renewal.resolve({ data: { ...tokens, refresh_token: 'private-late' } });
      else renewal.reject(failure(503));
      await clock.tickAsync(600000);
      if (result === 'success') expect((await storedSession()).refresh_token).to.equal('private-late');
      expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
      expect(adapter.canUseFleet()).to.equal(false);
      expect(adapter.updateDevices.callCount).to.equal(0);
      expect(adapter.subscribeStates.callCount).to.equal(0);
      expect(clock.countTimers()).to.equal(0);
      expect(grants()).to.have.length(5);
      expectSafeLogs();
    });
  }

  it('defers discovery during OAuth backoff without consuming its only retry or canceling renewal', async () => {
    delete adapter.getDeviceList;
    adapter.subscribeStates = sinon.spy();
    adapter.requestClient.onFirstCall().resolves({ data: { ...tokens, expires_in: 60 } });
    const unavailable = failure(503);
    unavailable.response.headers = { 'retry-after': '75' };
    adapter.requestClient.onSecondCall().rejects(unavailable);
    const limited = failure(429);
    limited.response.headers = { 'retry-after': '90' };
    adapter.requestClient.onThirdCall().rejects(limited);
    adapter.requestClient.onCall(4).resolves({ data: { response: [] } });
    await start({});
    await clock.tickAsync(119999);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token']);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    await clock.tickAsync(1);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', 'refresh_token', null]);
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect(adapter.subscribeStates.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('binds the discovery retry after a pending session write crosses the old access deadline', async () => {
    delete adapter.getDeviceList;
    adapter.subscribeStates = sinon.spy();
    const grant = Promise.withResolvers();
    adapter.requestClient.onFirstCall().resolves({ data: { ...tokens, expires_in: 61 } });
    adapter.requestClient.onSecondCall().rejects(failure(503));
    adapter.requestClient.onThirdCall().returns(grant.promise);
    adapter.requestClient.onCall(3).resolves({ data: { response: [] } });
    await start({});
    const { writing, release } = pauseSessionWrite(adapter);
    await clock.tickAsync(59500);
    grant.resolve({ data: { ...tokens, access_token: 'renewed' } });
    await writing;
    await clock.tickAsync(2000);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token']);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    release();
    await clock.tickAsync(1);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', null]);
    expect(adapter.requestClient.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
    expect(adapter.subscribeStates.callCount).to.equal(1);
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('does not claim connection on proactive renewal while a discovery retry is pending', async () => {
    delete adapter.getDeviceList;
    adapter.requestClient.onFirstCall().resolves({ data: { ...tokens, expires_in: 60 } });
    adapter.requestClient.onSecondCall().rejects(failure(503));
    adapter.requestClient.onCall(3).resolves({ data: { response: [] } });
    await start({});
    await clock.tickAsync(59999);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token']);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    await clock.tickAsync(1);
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('retries a transient product lookup only after Retry-After, without a new grant', async () => {
    delete adapter.getDeviceList;
    const error = failure(503);
    error.response.headers = { 'retry-after': '90' };
    adapter.requestClient.onSecondCall().rejects(error);
    adapter.requestClient.onThirdCall().resolves({ data: { response: [] } });
    await start({});
    await clock.tickAsync(89999);
    expect(adapter.updateDevices.callCount).to.equal(0);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    await clock.tickAsync(1);
    expect(grants()).to.deep.equal(['authorization_code', null, null]);
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('waits out a rotation spanning expiry before retrying a late discovery 401', async () => {
    delete adapter.getDeviceList;
    adapter.delObjectAsync = sinon.stub().resolves();
    const sent = Promise.withResolvers();
    const products = Promise.withResolvers();
    adapter.requestClient.onFirstCall().resolves({ data: { ...tokens, expires_in: 60 } });
    adapter.requestClient.onSecondCall().callsFake(() => {
      sent.resolve();
      return products.promise;
    });
    adapter.requestClient.onThirdCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    adapter.requestClient.onCall(3).resolves({ data: { response: [{ id: 12, energy_site_id: 44, resource_type: 'battery' }] } });
    const ready = start({});
    await sent.promise;
    const { writing, release } = pauseSessionWrite(adapter);
    const renewal = adapter.refreshToken();
    await writing;
    products.reject(failure(401));
    await clock.tickAsync(61000);
    release();
    await Promise.all([ready, renewal]);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', null]);
    expect(adapter.idArray).to.deep.equal([{ id: '12', energy_site_id: 44, type: 'battery' }]);
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('retries a late products 401 once with the already renewed session', async () => {
    delete adapter.getDeviceList;
    const sent = Promise.withResolvers();
    const response = Promise.withResolvers();
    adapter.requestClient.onSecondCall().callsFake(() => {
      sent.resolve();
      return response.promise;
    });
    adapter.requestClient.onThirdCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    adapter.requestClient.onCall(3).resolves({ data: { response: [] } });
    const ready = start({});
    await sent.promise;
    await adapter.refreshToken();
    response.reject(failure(401));
    await ready;
    await clock.tickAsync(60000);
    expect(grants()).to.deep.equal(['authorization_code', null, 'refresh_token', null]);
    expect(adapter.requestClient.lastCall.args[0].url).to.match(/\/products$/);
    expect(adapter.requestClient.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
    expect(adapter.updateDevices.callCount).to.equal(1);
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(true);
    expectSafeLogs();
  });

  it('does not turn short expiries into a tight refresh loop', async () => {
    adapter.requestClient.resolves({ data: { ...tokens, expires_in: 120 } });
    await start({});
    await clock.nextAsync();
    expect(clock.now).to.be.within(10000, 119999);
    expect(grants()).to.include('refresh_token');
  });

  for (const status of [408, 429, 503, undefined]) {
    it(`preserves the session on ${status || 'network failure'} and cancels the startup retry on unload`, async () => {
      adapter.requestClient.rejects(status ? failure(status) : new Error('private-network'));
      await start(tokens);
      expect(adapter.session).to.include(tokens);
      expect(adapter.getDeviceList.callCount).to.equal(0);
      expect(clock.countTimers()).to.equal(1);
      await adapter.onUnload(() => {});
      await clock.tickAsync(120000);
      expect(clock.countTimers()).to.equal(0);
      expect(adapter.restart.callCount).to.equal(0);
      expect(await storedSession()).to.include(tokens);
      expect(grants()).to.deep.equal(['refresh_token']);
      expectSafeLogs();
    });
  }

  it('retries a temporary OAuth error on startup without using a stale access token', async () => {
    const error = failure(400);
    error.response.data.error = 'temporarily_unavailable';
    adapter.requestClient.rejects(error);
    await start(tokens);
    await clock.tickAsync(60000);
    expect(adapter.restart.callCount).to.equal(1);
    expect(adapter.getDeviceList.callCount).to.equal(0);
    expect(grants()).to.deep.equal(['refresh_token']);
    expect(await storedSession()).to.include(tokens);
    expectSafeLogs();
  });

  it('honors Retry-After at runtime without falling back to the Code URL or losing the refresh token', async () => {
    await start({});
    const error = failure(429);
    error.response.headers = { 'retry-after': '90' };
    adapter.requestClient.onSecondCall().rejects(error);
    adapter.requestClient.onThirdCall().resolves({ data: { access_token: 'private-renewed', expires_in: 900 } });
    await adapter.refreshToken();
    adapter.scheduleTokenRefresh();
    await clock.tickAsync(89999);
    expect(grants()).to.deep.equal(['authorization_code', 'refresh_token']);
    await clock.tickAsync(1);
    expect(grants()).to.deep.equal(['authorization_code', 'refresh_token', 'refresh_token']);
    expect(await storedSession()).to.include({ access_token: 'private-renewed', refresh_token: tokens.refresh_token });
    expectSafeLogs();
  });

  it('does not discard a refresh token for an unrelated client configuration error', async () => {
    const error = failure(401);
    error.response.data.error = 'invalid_client';
    adapter.requestClient.rejects(error);
    await start(tokens);
    await adapter.onUnload(() => {});
    expect(await storedSession()).to.include(tokens);
    expect(grants()).to.deep.equal(['refresh_token']);
    expectSafeLogs();
  });

  it('does not reuse the Code URL immediately, on a timer or on restart after an invalid grant', async () => {
    adapter.requestClient.rejects(failure(400));
    await start(tokens);
    await clock.tickAsync(120000);
    expect(grants()).to.deep.equal(['refresh_token']);
    expect(adapter.getDeviceList.callCount).to.equal(0);
    await restart();
    expect(grants()).to.deep.equal(['refresh_token']);
    expect(JSON.stringify(adapter.log.error.args)).to.include('Reset Login/Token Information');
    expectSafeLogs();
  });

  it('does not replay a failed authorization code exchange on restart', async () => {
    adapter.requestClient.rejects(failure(400));
    await start({});
    await restart();
    expect(grants()).to.deep.equal(['authorization_code']);
    expectSafeLogs();
  });

  it('allows a new authorization after an explicit reset without restoring an empty session on unload', async () => {
    adapter.config.reset = true;
    adapter.terminate = sinon.spy();
    const id = 'system.adapter.tesla-motors.0';
    await adapter.setForeignObjectAsync(id, { type: 'instance', native: { ...adapter.config, fleetSession: tokens } });
    await start({ reauthorizationRequired: true });
    await adapter.onUnload(() => {});
    expect(adapter.terminate.callCount).to.equal(1);
    expect((await adapter.getForeignObjectAsync(id)).native).to.include({ codeUrl: '', reset: false });
    expect((await adapter.getStateAsync('info.fleetSession')).val).to.equal('');
    expect(grants()).to.deep.equal([]);
    setupAdapter(adapter.requestClient);
    adapter.config.codeUrl = 'https://auth.tesla.com/void/callback?code=private-new-code';
    await adapter.onReady();
    expect(grants()).to.deep.equal(['authorization_code']);
    expectSafeLogs();
  });
});

describe('Fleet work across session expiry and unload', () => {
  const vehicle = { id: 'A', vin: 'A', type: 'vehicle' };
  const online = { data: { response: { state: 'online', result: true } } };
  let adapter;
  let clock;
  let request;

  beforeEach(async () => {
    clock = createClock();
    sinon.stub(Date, 'now').callsFake(() => clock.now);
    request = sinon.stub().resolves(online);
    adapter = createAdapter({ config: { ...login, intervalDrive: 2, excludeElementList: '' } });
    Object.assign(adapter, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      requestClient: request,
      idArray: [vehicle],
      vehicleCommandProtocolRequired: { A: false },
    });
    adapter.json2iob.parse = sinon.spy();
    await adapter.acceptSession({ access_token: tokens.access_token, expires_in: 60 });
  });

  afterEach(() => sinon.restore());

  function lock() {
    return adapter.onStateChange('tesla-motors.0.A.remote.door_lock', { ack: false, val: true });
  }

  function pauseRequest(index) {
    const sent = Promise.withResolvers();
    const response = Promise.withResolvers();
    request.onCall(index).callsFake(() => {
      sent.resolve();
      return response.promise;
    });
    return { sent: sent.promise, respond: response.resolve, fail: response.reject };
  }

  for (const mode of ['vehicle', 'telemetry', 'energy']) {
    it(`stops the current ${mode} poll at the first access-only 401`, async () => {
      if (mode === 'telemetry') adapter.config.telemetryEnabled = true;
      if (mode === 'energy') adapter.idArray = [{ type: 'battery', id: 'site', energy_site_id: 1 }];
      adapter.idArray.push({ type: 'vehicle', id: 'B', vin: 'B' });
      request.rejects(failure(401));
      await adapter.updateDevices(true);
      await adapter.updateDevices(true);
      expect(request.callCount).to.equal(1);
      expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    });
  }

  for (const rejected of ['vehicle', 'energy', 'wake-up', 'vehicle_data']) {
    it(`bounds repeated ${rejected} 401s without starving healthy products`, async () => {
      adapter.session.refresh_token = tokens.refresh_token;
      const site = { type: 'battery', id: 'site', energy_site_id: 12 };
      adapter.idArray = rejected === 'energy' ? [site, vehicle] : [vehicle, site];
      let grants = 0;
      let failures = 0;
      let healthy = 0;
      let recovered = false;
      request.callsFake(async ({ url }) => {
        if (url.endsWith('/token')) return { data: { ...tokens, access_token: `renewed-${++grants}` } };
        if (url.includes('/vehicles/') === (rejected !== 'energy')) {
          if (rejected === 'wake-up' && url.endsWith('/vehicles/A')) return { data: { response: { state: 'asleep' } } };
          if (rejected === 'vehicle_data' && url.endsWith('/vehicles/A')) return online;
          if (!recovered) {
            failures++;
            throw failure(401);
          }
        } else healthy++;
        return online;
      });
      await adapter.updateDevices(true);
      expect(healthy).to.equal(0);
      for (let round = 0; round < 10; round++) {
        await clock.tickAsync(60000);
        await adapter.updateDevices(true);
      }
      expect(healthy).to.be.at.least(9);
      expect(failures).to.equal(2);
      expect(grants).to.equal(2);
      recovered = true;
      await clock.tickAsync(15 * 60000);
      request.resetHistory();
      await adapter.updateDevices(true);
      const urls = request.getCalls().map(({ args }) => args[0].url);
      expect(urls.some(url => url.endsWith('/vehicles/A'))).to.equal(true);
      expect(urls.some(url => url.endsWith('/energy_sites/12/site_info'))).to.equal(true);
    });
  }

  for (const operation of ['drive', 'energy', 'products', 'charge history']) {
    it(`discards late ${operation} data after unload`, async () => {
      const response = pauseRequest(0);
      const pending = {
        drive: () => adapter.updateDrive('A'),
        energy: () => adapter.updateEnergyDevice({ id: 'B', energy_site_id: 12 }, [{ path: '', url: 'https://example.invalid' }]),
        products: () => adapter.getDeviceList(),
        'charge history': () => adapter.updateVehicleChargeHistory('A'),
      }[operation]();
      await response.sent;
      await adapter.onUnload(() => {});
      adapter.setStateAsync = sinon.spy();
      const product = { id: 12, energy_site_id: 12, resource_type: 'battery' };
      response.respond({ data: { response: operation === 'products' ? [product] : { total_charged: { value: 1 } } } });
      await pending;
      expect(adapter.json2iob.parse.callCount).to.equal(0);
      expect(adapter.setStateAsync.callCount).to.equal(0);
      expect(adapter.idArray).to.deep.equal([vehicle]);
    });
  }

  it('does not use a previous status check to fetch vehicle data after expiry', async () => {
    const status = pauseRequest(0);
    const poll = adapter.updateDevices(true);
    await status.sent;
    await clock.tickAsync(60000);
    status.respond(online);
    await poll;
    expect(request.callCount).to.equal(1);
  });

  it('does not dispatch a command when its status check returns 401', async () => {
    request.onFirstCall().rejects(failure(401));
    await lock();
    expect(request.callCount).to.equal(1);
    expect(clock.countTimers()).to.equal(0);
  });

  it('pauses requests on 401 until renewal without replaying the interrupted command', async () => {
    adapter.session.refresh_token = tokens.refresh_token;
    request.onFirstCall().rejects(failure(401));
    request.onSecondCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    await lock();
    expect((await adapter.getStateAsync('info.connection')).val).to.equal(false);
    await clock.tickAsync(29999);
    await adapter.updateDrive('A');
    expect(request.callCount).to.equal(1);
    await clock.tickAsync(1);
    expect(request.secondCall.args[0].url).to.include('/oauth2/v3/token');
    await adapter.updateDrive('A');
    expect(request.callCount).to.equal(3);
    expect(request.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
  });

  it('respects the access deadline while a temporary refresh error is backing off', async () => {
    adapter.session.refresh_token = tokens.refresh_token;
    request.onFirstCall().resolves({ data: { ...tokens, expires_in: 60 } });
    request.onSecondCall().rejects(failure(429));
    request.onThirdCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    await adapter.refreshToken();
    await clock.tickAsync(60000);
    await lock();
    expect(request.callCount).to.equal(2);
    await clock.tickAsync(30000);
    await adapter.updateDrive('A');
    expect(request.callCount).to.equal(4);
    expect(request.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
  });

  it('does not continue a pre-expiry command after a gap in access and a successful retry', async () => {
    adapter.session.refresh_token = tokens.refresh_token;
    request.onFirstCall().resolves({ data: { ...tokens, expires_in: 119 } });
    request.onSecondCall().rejects(failure(429));
    const status = pauseRequest(2);
    request.onCall(3).resolves({ data: { ...tokens, access_token: 'renewed' } });
    await adapter.refreshToken();
    await clock.tickAsync(118000);
    const command = lock();
    await status.sent;
    await clock.tickAsync(2000);
    status.respond({ data: { response: { state: 'asleep' } } });
    await command;
    expect(request.callCount).to.equal(4);
    await lock();
    expect(request.callCount).to.equal(6);
    expect(request.lastCall.args[0].url).to.match(/\/command\/door_lock$/);
  });

  it('drops a command on a late status 401 without disabling the renewed session', async () => {
    const status = pauseRequest(0);
    const command = lock();
    await status.sent;
    adapter.session.refresh_token = tokens.refresh_token;
    request.onSecondCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    await adapter.refreshToken();
    status.fail(failure(401));
    await command;
    await clock.tickAsync(30000);
    expect(request.callCount).to.equal(2);
    await adapter.updateDrive('A');
    expect(request.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
  });

  it('waits for persistence during uninterrupted rotation and sends the command only once', async () => {
    adapter.session.refresh_token = tokens.refresh_token;
    request.onFirstCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    const { writing, release } = pauseSessionWrite(adapter);
    const renewal = adapter.refreshToken();
    await writing;
    const command = lock();
    await clock.tickAsync(10);
    expect(request.callCount).to.equal(1);
    release();
    await Promise.all([renewal, command]);
    expect(request.callCount).to.equal(3);
    expect(request.lastCall.args[0].url).to.match(/\/command\/door_lock$/);
    expect(request.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
  });

  it('does not send a waiting command if unload interrupts persistence', async () => {
    adapter.session.refresh_token = tokens.refresh_token;
    request.onFirstCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    const { writing, release } = pauseSessionWrite(adapter);
    const renewal = adapter.refreshToken();
    await writing;
    const command = lock();
    const stopping = adapter.onUnload(() => {});
    release();
    await Promise.all([renewal, command, stopping]);
    expect(request.callCount).to.equal(1);
    expect(clock.countTimers()).to.equal(0);
    expect(JSON.parse((await adapter.getStateAsync('info.fleetSession')).val).access_token).to.equal('renewed');
  });

  for (const state of ['online', 'asleep']) {
    it(`does not wake or command a vehicle when the ${state} response arrives after expiry`, async () => {
      const status = pauseRequest(0);
      const command = lock();
      await status.sent;
      await clock.tickAsync(60000);
      status.respond({ data: { response: { state } } });
      await command;
      expect(request.callCount).to.equal(1);
      expect(clock.countTimers()).to.equal(0);
    });
  }

  it('rechecks access after preparing a direct command payload asynchronously', async () => {
    const reading = Promise.withResolvers();
    const value = Promise.withResolvers();
    adapter.getStateAsync = () => {
      reading.resolve();
      return value.promise;
    };
    const command = adapter.sendCommand('A', 'set_temps', 'driver_temp', 20, false);
    await reading.promise;
    await clock.tickAsync(60000);
    value.resolve({ val: 21, ack: true });
    await command;
    expect(request.callCount).to.equal(0);
  });

  it('does not create another follow-up when the command completes after unload', async () => {
    const post = pauseRequest(1);
    const command = lock();
    await post.sent;
    expect(request.secondCall.args[0].url).to.match(/\/command\/door_lock$/);
    await adapter.onUnload(() => {});
    post.respond(online);
    await command;
    expect(clock.countTimers()).to.equal(0);
    await clock.tickAsync(5001);
    await lock();
    await adapter.updateDrive('A');
    await adapter.updateDevices(true);
    expect(request.callCount).to.equal(2);
  });

  it('does not start drive polling or charge history for a late vehicle data response', async () => {
    const data = pauseRequest(1);
    const poll = adapter.updateDevices(true);
    await data.sent;
    await adapter.onUnload(() => {});
    data.respond({ data: { response: { drive_state: { shift_state: 'D' } } } });
    await poll;
    expect(clock.countTimers()).to.equal(0);
    expect(request.callCount).to.equal(2);
  });

  it('cancels a pending wake retry and its command on unload', async () => {
    request.resolves({ data: { response: { state: 'asleep' } } });
    const command = lock();
    await clock.tickAsync(1);
    expect(request.secondCall.args[0].url).to.match(/\/wake_up$/);
    await adapter.onUnload(() => {});
    expect(clock.countTimers()).to.equal(0);
    await clock.tickAsync(60000);
    await command;
    expect(request.callCount).to.equal(2);
    expect(clock.countTimers()).to.equal(0);
  });

  it('stops a multi-vehicle telemetry lookup after expiry', async () => {
    const proxy = sinon.stub().callsFake(async () => {
      await clock.tickAsync(60000);
      return { data: { response: {} } };
    });
    adapter.telemetryConfigurationManager.proxyClient = { request: proxy };
    await adapter.telemetryConfigurationManager.refreshConfigurationStates(['A', 'B']);
    expect(proxy.callCount).to.equal(1);
  });

  it('stops the telemetry batch on a proxy 401 without disabling direct Fleet access', async () => {
    const proxy = sinon.stub().rejects(failure(401));
    adapter.telemetryConfigurationManager.proxyClient = { request: proxy };
    await adapter.telemetryConfigurationManager.refreshConfigurationStates(['A', 'B']);
    expect(proxy.callCount).to.equal(1);
    await adapter.updateDrive('A');
    expect(request.callCount).to.equal(1);
  });

  it('does not publish an old telemetry admin error after a session gap', async () => {
    const response = Promise.withResolvers();
    adapter.telemetryConfigurationManager.handleAdminCommand = () => response.promise;
    adapter.sendTo = sinon.spy();
    const command = adapter.onMessage({ command: 'configureFleetTelemetry', message: {} });
    await clock.tickAsync(60000);
    await adapter.acceptSession({ ...tokens });
    adapter.setStateAsync = sinon.spy();
    response.reject(new Error('previous operation failed'));
    await command;
    expect(adapter.setStateAsync.callCount).to.equal(0);
    expect(adapter.sendTo.firstCall.args[2].ok).to.equal(false);
  });

  it('uses the renewed session for the next request of a running poll', async () => {
    const status = pauseRequest(0);
    const poll = adapter.updateDevices(true);
    await status.sent;
    adapter.session.refresh_token = tokens.refresh_token;
    request.onSecondCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    await adapter.refreshToken();
    status.respond(online);
    await poll;
    expect(request.thirdCall.args[0].url).to.include('/vehicle_data?');
    expect(request.thirdCall.args[0].headers.Authorization).to.equal('Bearer renewed');
  });

  it('does not invalidate a renewed session on a late 401 for the old token', async () => {
    const status = pauseRequest(0);
    const poll = adapter.updateDevices(true);
    await status.sent;
    adapter.session.refresh_token = tokens.refresh_token;
    request.onSecondCall().resolves({ data: { ...tokens, access_token: 'renewed' } });
    await adapter.refreshToken();
    status.fail(failure(401));
    await poll;
    await clock.tickAsync(30000);
    expect(request.callCount).to.equal(2);
    await adapter.updateDrive('A');
    expect(request.lastCall.args[0].headers.Authorization).to.equal('Bearer renewed');
  });

  it('still sends the command once and follows up after five seconds with a valid session', async () => {
    await lock();
    await clock.tickAsync(4999);
    expect(request.callCount).to.equal(2);
    await clock.tickAsync(1);
    const urls = request.getCalls().map(({ args }) => new URL(args[0].url).pathname);
    expect(urls.filter(url => url.includes('/command/'))).to.deep.equal(['/api/1/vehicles/A/command/door_lock']);
    expect(urls.filter(url => url.endsWith('/vehicle_data'))).to.have.length(1);
  });
});
