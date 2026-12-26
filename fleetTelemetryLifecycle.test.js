'use strict';

const { expect } = require('chai');
const { EventEmitter, captureRejectionSymbol } = require('node:events');
const { Socket } = require('node:net');
const mqtt = require('mqtt');
const sinon = require('sinon');
const { FleetTelemetryManager } = require('./lib/fleetTelemetry');
const { FleetTelemetryConfigurationManager } = require('./lib/fleetTelemetryConfig');

function pauseCall(stub, index = 0) {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  stub.onCall(index).callsFake(() => {
    started.resolve();
    return response.promise;
  });
  return { started: started.promise, respond: response.resolve, fail: response.reject };
}

describe('Fleet Telemetry configuration lifecycle', () => {
  const vehicles = [{ type: 'vehicle', vin: 'A' }, { type: 'vehicle', vin: 'B' }];
  const status = { data: { response: vehicles } };
  const synced = { data: { response: { config: {}, synced: true } } };
  let adapter;
  let manager;
  let fleet;
  let proxy;

  beforeEach(() => {
    fleet = sinon.stub().resolves(status);
    proxy = sinon.stub().resolves(synced);
    adapter = {
      idArray: vehicles,
      config: { telemetryServerHost: 'telemetry.example.com', telemetryServerCaPem: 'CA' },
      scopes: ['vehicle_location'],
      fleetGeneration: 0,
      session: { access_token: 'initial' },
      accessTokenExpiresAt: Infinity,
      canUseFleet(generation = this.fleetGeneration) {
        return !this.unloading && generation === this.fleetGeneration && Date.now() < this.accessTokenExpiresAt;
      },
      getFleetApiBaseUrl: () => 'https://fleet.example.com',
      // Like the adapter, guard individual dispatches, not the caller's multi-request operation.
      async requestFleet(config, send = fleet) {
        if (!this.canUseFleet()) throw new Error('Fleet API session is not available');
        return send({ ...config, headers: { Authorization: `Bearer ${this.session.access_token}` } });
      },
      setStateAsync: sinon.stub().resolves(),
    };
    manager = new FleetTelemetryConfigurationManager(adapter);
    manager.proxyClient = { request: proxy };
  });

  it('does not start a delete if discovery finishes in a new Fleet generation', async () => {
    adapter.idArray = [];
    adapter.getDeviceList = sinon.stub();
    const discovery = pauseCall(adapter.getDeviceList);
    const action = manager.handleAdminCommand('deleteFleetTelemetryConfig');
    await discovery.started;
    adapter.fleetGeneration++;
    adapter.idArray = vehicles;
    discovery.respond();

    await expect(action).to.be.rejectedWith(/Fleet API session/);
    expect(proxy.callCount).to.equal(0);
    expect(adapter.setStateAsync.callCount).to.equal(0);
  });

  for (const command of ['checkFleetStatus', 'configureFleetTelemetry']) {
    it(`discards fleet_status responses crossing an access gap during ${command}`, async () => {
      const check = pauseCall(fleet);
      const action = manager.handleAdminCommand(command);
      await check.started;
      adapter.fleetGeneration++;
      check.respond(status);

      await expect(action).to.be.rejectedWith(/Fleet API session/);
      expect(proxy.callCount).to.equal(0);
      expect(adapter.setStateAsync.callCount).to.equal(0);
    });
  }

  for (const [command, methods] of [
    ['configureFleetTelemetry', ['post']],
    ['configureFleetTelemetry', ['post', 'get']],
    ['getFleetTelemetryConfig', ['get']],
    ['deleteFleetTelemetryConfig', ['delete']],
  ]) {
    it(`stops ${command} without publishing late ${methods.at(-1)} results across an access gap`, async () => {
      const request = pauseCall(proxy, methods.length - 1);
      const action = manager.handleAdminCommand(command);
      await request.started;
      adapter.fleetGeneration++;
      request.respond(synced);

      await expect(action).to.be.rejectedWith(/Fleet API session/);
      expect(proxy.args.map(([config]) => config.method)).to.deep.equal(methods);
      expect(adapter.setStateAsync.callCount).to.equal(0);
    });
  }

  it('stops between diagnostic writes when unloading during a delete', async () => {
    const write = pauseCall(adapter.setStateAsync);
    const action = manager.handleAdminCommand('deleteFleetTelemetryConfig');
    await write.started;
    adapter.unloading = true;
    write.respond();

    await expect(action).to.be.rejectedWith(/Fleet API session/);
    expect(adapter.setStateAsync.callCount).to.equal(1);
    expect(proxy.callCount).to.equal(1);
  });

  it('stops publishing startup diagnostics if the session changes between the two summary writes', async () => {
    const write = pauseCall(adapter.setStateAsync);
    const refresh = manager.refreshConfigurationStates([]);
    await write.started;
    adapter.fleetGeneration++;
    write.respond();

    await refresh;
    expect(adapter.setStateAsync.callCount).to.equal(1);
  });

  for (const interruption of ['access gap', 'expiry', 'unload', 'late failure']) {
    it(`discards startup results without further reads or diagnostics on ${interruption}`, async () => {
      const request = pauseCall(proxy);
      const refresh = manager.refreshConfigurationStates();
      await request.started;
      if (interruption === 'expiry') adapter.accessTokenExpiresAt = 0;
      else if (interruption === 'unload') adapter.unloading = true;
      else adapter.fleetGeneration++;
      if (interruption === 'late failure') request.fail(new Error('proxy unavailable'));
      else request.respond(synced);

      await refresh;
      expect(proxy.callCount).to.equal(1);
      expect(adapter.setStateAsync.callCount).to.equal(0);
    });
  }

  it('uses the renewed token for configuration and verification after seamless rotation', async () => {
    const check = pauseCall(fleet);
    const action = manager.handleAdminCommand('configureFleetTelemetry');
    await check.started;
    adapter.session = { access_token: 'renewed' };
    check.respond(status);

    const result = await action;
    expect(Object.keys(result.configs)).to.deep.equal(['A', 'B']);
    expect(proxy.args.map(([config]) => [config.method, config.headers.Authorization])).to.deep.equal([
      ['post', 'Bearer renewed'], ['get', 'Bearer renewed'], ['get', 'Bearer renewed'],
    ]);
    expect(adapter.setStateAsync.args.slice(-3)).to.deep.equal([
      ['info.telemetryConfigured', true, true],
      ['info.telemetrySynced', true, true],
      ['info.telemetryLastError', '', true],
    ]);
  });

  it('only requires configured vehicles to be synced at startup', async () => {
    proxy.onSecondCall().resolves({ data: { response: { synced: false } } });
    await manager.refreshConfigurationStates();
    expect(adapter.setStateAsync.args.slice(-2)).to.deep.equal([
      ['info.telemetryConfigured', true, true],
      ['info.telemetrySynced', true, true],
    ]);
  });

  it('stops verification on a proxy 401 but allows another direct Fleet request', async () => {
    proxy.onSecondCall().rejects({ response: { status: 401 }, message: 'proxy rejected' });
    const result = await manager.handleAdminCommand('configureFleetTelemetry');
    expect(result.configs).to.deep.equal({ A: { error: 'proxy rejected' } });
    expect(proxy.callCount).to.equal(2);
    expect(adapter.setStateAsync.calledWith('info.telemetrySynced', false, true)).to.equal(true);
    await manager.handleAdminCommand('checkFleetStatus');
    expect(fleet.callCount).to.equal(2);
  });
});

describe('Fleet Telemetry MQTT listeners', () => {
  const sandbox = sinon.createSandbox();
  let tcp;
  let client;
  let escaped;
  let log;
  let setStateAsync;

  beforeEach(async () => {
    tcp = sandbox.stub(Socket.prototype, 'connect').throws('Unexpected TCP connection');
    // Capture escaped listener rejections without turning them into process-level failures.
    client = new EventEmitter({ captureRejections: true });
    escaped = [];
    client[captureRejectionSymbol] = error => escaped.push(error);
    client.subscribe = sinon.stub().callsArg(2);
    const connect = sandbox.stub(mqtt.default, 'connect').returns(client);
    expect(mqtt.connect).to.equal(connect);
    log = { info: sinon.spy(), warn: sinon.spy() };
    setStateAsync = sinon.stub().resolves();
    const manager = new FleetTelemetryManager({
      config: { telemetryEnabled: true, telemetryMqttBroker: 'private-broker.invalid', telemetryMqttTopicBase: 'tesla' },
      log,
      getStateAsync: async () => null,
      setObjectNotExistsAsync: async () => {},
      setStateAsync,
    });
    await manager.start();
  });

  afterEach(() => {
    sandbox.restore();
    expect(tcp.callCount).to.equal(0);
  });

  const connected = ['info.telemetryConnected', true, true];
  const clearError = ['info.telemetryLastError', '', true];
  for (const [event, write] of [
    ['connect', connected],
    ['connect', clearError],
    ['close', ['info.telemetryConnected', false, true]],
    ['error', ['info.telemetryLastError', 'private-client-error', true]],
    ['subscribe', ['info.telemetryLastError', 'private-subscription-error', true]],
  ]) {
    it(`contains a failed ${write[0]} write on ${event} without interrupting subscriptions`, async () => {
      setStateAsync.withArgs(...write).rejects(new Error('private-write-error'));
      if (event === 'subscribe') client.subscribe.onFirstCall().callsArgWith(2, new Error('private-subscription-error'));
      if (event === 'error') client.emit('error', new Error('private-client-error'));
      else client.emit(event === 'subscribe' ? 'connect' : event);
      await new Promise(resolve => setImmediate(resolve));

      expect(setStateAsync.calledWithExactly(...write)).to.equal(true);
      expect(escaped).to.deep.equal([]);
      if (event === 'connect' || event === 'subscribe') {
        expect(setStateAsync.args.slice(0, 2)).to.deep.equal([connected, clearError]);
        expect(client.subscribe.args.map(([topic]) => topic)).to.deep.equal([
          'tesla/+/v/+', 'tesla/+/connectivity', 'tesla/+/errors/+', 'tesla/+/alerts/+/current',
        ]);
      }
      expect(log.warn.args.flat().join(' ')).to.match(/diagnostic/i);
      expect([...log.info.args, ...log.warn.args].flat().join(' ')).not.to.include('private-');
    });
  }

  it('contains failed writes without logging secrets and processes the next queued messages', async () => {
    const write = sinon.stub().resolves();
    const first = pauseCall(write);
    setStateAsync.callsFake(async (id, state) => {
      if (id === 'private-vin.vehicle_state.vehicle_name') await write(state.val);
    });
    const send = value => client.emit('message', 'tesla/private-vin/v/VehicleName', Buffer.from(JSON.stringify(value)));
    send('private-value');
    await first.started;
    send('private-value');
    send('next');
    await new Promise(resolve => setImmediate(resolve));
    expect(write.callCount).to.equal(1);
    first.fail(new Error('private-error'));
    await new Promise(resolve => setImmediate(resolve));

    expect(escaped).to.deep.equal([]);
    expect(log.warn.callCount).to.equal(1);
    expect(log.warn.firstCall.args).to.have.length(1);
    expect(log.warn.firstCall.args[0]).to.match(/telemetry/i).and.not.include('private-');
    expect(write.args).to.deep.equal([['private-value'], ['private-value'], ['next']]);
  });
});
