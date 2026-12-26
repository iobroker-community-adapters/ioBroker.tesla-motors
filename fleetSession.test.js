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

describe('Fleet OAuth session', () => {
  let adapter;
  let clock;

  beforeEach(() => {
    clock = createClock();
    setupAdapter(sinon.stub().resolves({ data: { ...tokens } }));
  });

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

  function pauseSessionWrite() {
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
    const { writing, release } = pauseSessionWrite();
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
    const { writing, release } = pauseSessionWrite();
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
    const { writing, release } = pauseSessionWrite();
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
