'use strict';

const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const sinon = require('sinon');

// Load the real adapter without starting a controller or connecting to a database.
function loadAdapterFactory() {
  const core = require.resolve('@iobroker/adapter-core');
  const main = require.resolve('./main');
  const previous = [core, main].map((id) => [id, require.cache[id]]);
  try {
    require.cache[core] = { loaded: true, exports: { Adapter: EventEmitter } };
    delete require.cache[main];
    return require('./main');
  } finally {
    for (const [id, entry] of previous) {
      if (entry) require.cache[id] = entry;
      else delete require.cache[id];
    }
  }
}

const createAdapter = loadAdapterFactory();

describe('Fleet API polling', () => {
  let adapter;
  let clock;
  let requests;
  let states;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
    adapter = createAdapter();
    Object.assign(adapter, { setTimeout, clearTimeout, setInterval, clearInterval });
    adapter.log = { debug() {}, info() {}, warn() {}, error: sinon.spy() };
    adapter.json2iob.parse = sinon.spy();
    adapter.config = { intervalNormal: 60, excludeElementList: 'charge_history', wakeup: false };
    adapter.scopes = ['vehicle_location'];
    adapter.idArray = [
      { type: 'vehicle', id: 'A', vin: 'A' },
      { type: 'vehicle', id: 'B', vin: 'B' },
      { type: 'battery', id: 'battery-id', energy_site_id: 12 },
      { type: 'wall_connector', id: 'wall-id', energy_site_id: 34 },
    ];
    adapter.vin2id = { A: 'A', B: 'B', site: 'battery-id', wall: 'wall-id' };
    adapter.getStateAsync = async (id) => (id === 'site.energy_site_id' ? { val: 12 } : null);
    adapter.setState = sinon.spy();
    adapter.setStateAsync = sinon.stub().resolves();
    adapter.checkWaitForSleepState = async () => false;
    adapter.sendCommand = sinon.stub().resolves();
    adapter.wakeUpVehicle = sinon.stub().resolves('online');
    requests = [];
    states = { A: 'online', B: 'asleep' };
    adapter.requestClient = async ({ url }) => {
      const { pathname, searchParams } = new URL(url);
      const path = pathname.slice('/api/1/'.length);
      requests.push({ path, endpoints: searchParams.get('endpoints') });
      if (path.startsWith('energy_sites/')) return { data: { response: { time_series: [] } } };
      const [, vin] = path.split('/');
      return { data: { response: { state: states[vin] } } };
    };
  });

  afterEach(() => {
    clock.restore();
    expect(adapter.log.error).not.to.have.been.called;
  });

  function remote(target, command) {
    return adapter.onStateChange(`tesla-motors.0.${target}.remote.${command}`, { ack: false, val: true });
  }

  function paths() {
    return requests.map(({ path }) => path);
  }

  it('forces just one vehicle update, including allowed location data in the same request', async () => {
    await remote('A', 'force_update');
    expect(paths()).to.deep.equal(['vehicles/A', 'vehicles/A/vehicle_data']);
    expect(requests[1].endpoints.split(';')).to.include.members(['drive_state', 'location_data']);
    expect(adapter.wakeUpVehicle).not.to.have.been.called;
  });

  it('can wake the selected vehicle without overriding location exclusions', async () => {
    adapter.config.excludeElementList += ',location_data';
    await remote('B', 'force_update');
    expect(paths()).to.deep.equal(['vehicles/B', 'vehicles/B/vehicle_data']);
    expect(adapter.wakeUpVehicle).to.have.been.calledOnceWith('B');
    expect(requests[1].endpoints).not.to.include('location_data');
  });

  it('does not turn a stale remote target into an account-wide refresh', async () => {
    await remote('removed', 'force_update');
    await remote('removed', 'door_lock');
    await clock.tickAsync(5000);
    expect(requests).to.be.empty;
    expect(adapter.sendCommand).not.to.have.been.called;
  });

  it('preserves the telemetry sync and wakeup rules for the selected vehicle', async () => {
    adapter.config.telemetryEnabled = true;
    await remote('B', 'force_update');
    expect(paths()).to.deep.equal(['vehicles/B']);
    expect(adapter.wakeUpVehicle).not.to.have.been.called;
    adapter.config.telemetryFallbackPollEnabled = false;
    await remote('A', 'force_update');
    expect(paths()).to.deep.equal(['vehicles/B']);
  });

  it('debounces follow-ups per product and keeps an energy command separate from vehicle commands', async () => {
    await remote('A', 'door_lock');
    await clock.tickAsync(1000);
    await remote('site', 'operation-backup');
    await clock.tickAsync(1000);
    await remote('A', 'door_unlock');
    expect(adapter.sendCommand).to.have.been.calledWith(12, 'operation', 'backup', true, true);
    requests.length = 0;
    await clock.tickAsync(3000);
    expect(requests).to.be.empty;
    await clock.tickAsync(1000);
    expect(paths()).to.include('energy_sites/12/live_status');
    expect(paths().every((path) => path.startsWith('energy_sites/12/'))).to.equal(true);
    requests.length = 0;
    await clock.tickAsync(1000);
    expect(paths()).to.deep.equal(['vehicles/A', 'vehicles/A/vehicle_data']);
    expect(adapter.wakeUpVehicle).not.to.have.been.called;
  });

  it('cancels every pending follow-up on unload', async () => {
    await remote('A', 'door_lock');
    await remote('site', 'operation-backup');
    requests.length = 0;
    await adapter.onUnload(() => {});
    await clock.tickAsync(5000);
    expect(requests).to.be.empty;
  });

  it('does not refresh a product that disappeared before its follow-up', async () => {
    await remote('A', 'door_lock');
    adapter.idArray = adapter.idArray.filter(({ id }) => id !== 'A');
    requests.length = 0;
    await clock.tickAsync(5000);
    expect(requests).to.be.empty;
  });

  it('skips energy sites and wall connectors only for dedicated location polls', async () => {
    await adapter.updateDevices(false, true);
    expect(paths()).to.deep.equal(['vehicles/A', 'vehicles/A/vehicle_data', 'vehicles/B']);
    expect(requests[1].endpoints).to.equal('location_data');
    requests.length = 0;
    await adapter.updateDevices();
    expect(paths()).to.include.members(['vehicles/A/vehicle_data', 'vehicles/B', 'energy_sites/12/live_status', 'energy_sites/34/live_status']);
  });
});
