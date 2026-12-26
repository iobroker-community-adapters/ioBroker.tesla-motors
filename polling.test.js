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
  let vehicleData;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
    adapter = createAdapter();
    adapter.session.access_token = 'offline-test';
    adapter.accessTokenExpiresAt = Infinity;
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
    adapter.sendCommand = sinon.stub().resolves({ result: true });
    adapter.wakeUpVehicle = sinon.stub().resolves('online');
    requests = [];
    states = { A: 'online', B: 'asleep' };
    vehicleData = { A: {}, B: {} };
    adapter.requestClient = async ({ url }) => {
      const { pathname, searchParams } = new URL(url);
      const path = pathname.slice('/api/1/'.length);
      requests.push({ path, endpoints: searchParams.get('endpoints') });
      if (path.startsWith('energy_sites/')) return { data: { response: { time_series: [] } } };
      const [, vin, endpoint] = path.split('/');
      if (endpoint === 'vehicle_data') return { data: { response: vehicleData[vin] } };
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

  for (const cachedSite of [null, { val: 34 }]) {
    it(`uses the discovered site for both POST and follow-up with ${cachedSite ? 'stale' : 'missing'} state`, async () => {
      delete adapter.sendCommand;
      adapter.getStateAsync = async () => cachedSite;
      await remote('site', 'operation-backup');
      expect(paths()).to.deep.equal(['energy_sites/12/operation']);
      await clock.tickAsync(5000);
      expect(paths()).to.include('energy_sites/12/site_info');
      expect(paths().every(path => path.startsWith('energy_sites/12/'))).to.equal(true);
    });
  }

  it('does not send an energy command without a discovered site or follow a remapped site', async () => {
    const index = adapter.idArray.findIndex(product => product.id === 'battery-id');
    const site = adapter.idArray[index];
    adapter.idArray[index] = { ...site, energy_site_id: null };
    await remote('site', 'operation-backup');
    expect(adapter.sendCommand).not.to.have.been.called;
    adapter.idArray[index] = site;
    await remote('site', 'operation-backup');
    adapter.idArray[index] = { ...site, energy_site_id: 99 };
    await clock.tickAsync(5000);
    expect(requests).to.be.empty;
  });

  it('does not schedule a paid follow-up for a rejected or unprepared command', async () => {
    adapter.sendCommand.onFirstCall().resolves(null);
    adapter.sendCommand.onSecondCall().resolves({ result: false });
    await remote('A', 'door_lock');
    await remote('site', 'operation-backup');
    requests.length = 0;
    await clock.tickAsync(5000);
    expect(requests).to.be.empty;
  });

  for (const reason of ['expiry', 'unload']) {
    it(`clears per-product follow-ups and ignores late command results on ${reason}`, async () => {
      await remote('A', 'door_lock');
      await remote('site', 'operation-backup');
      expect(adapter.refreshTimeouts.size).to.equal(2);
      const sent = Promise.withResolvers();
      const result = Promise.withResolvers();
      adapter.sendCommand.onThirdCall().callsFake(() => {
        sent.resolve();
        return result.promise;
      });
      const command = remote('B', 'door_unlock');
      await sent.promise;
      requests.length = 0;
      if (reason === 'expiry') adapter.expireAccessToken();
      else await adapter.onUnload(() => {});
      result.resolve();
      await command;
      expect(adapter.refreshTimeouts.size).to.equal(0);
      expect(clock.countTimers()).to.equal(0);
      await clock.tickAsync(6000);
      expect(requests).to.be.empty;
    });
  }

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

  describe('driving interval', () => {
    beforeEach(() => {
      adapter.config.intervalDrive = 1;
      vehicleData.A = { drive_state: { shift_state: 'D' } };
    });

    async function normalPoll(vin = 'A') {
      await adapter.updateVehicle({ vin }, false, false);
      requests.length = 0;
    }

    it('never starts in Park or when disabled', async () => {
      vehicleData.A.drive_state.shift_state = 'P';
      await normalPoll();
      await clock.tickAsync(2000);
      expect(requests).to.be.empty;
      adapter.config.intervalDrive = 0;
      vehicleData.A.drive_state.shift_state = 'D';
      await normalPoll();
      await clock.tickAsync(2000);
      expect(requests).to.be.empty;
    });

    for (const gear of ['P', '', null, undefined]) {
      it(`stops on a fast response with gear ${JSON.stringify(gear)} and can restart on a later trip`, async () => {
        await normalPoll();
        vehicleData.A = { drive_state: { shift_state: gear } };
        await clock.tickAsync(3000);
        expect(requests).to.deep.equal([{ path: 'vehicles/A/vehicle_data', endpoints: 'drive_state' }]);
        expect(adapter.json2iob.parse).to.have.been.calledWith('A', vehicleData.A);
        vehicleData.A.drive_state.shift_state = 'R';
        await normalPoll();
        await clock.tickAsync(2000);
        expect(paths()).to.deep.equal(['vehicles/A/vehicle_data', 'vehicles/A/vehicle_data']);
      });
    }

    it('stops an existing timer on a regular Park update', async () => {
      await normalPoll();
      vehicleData.A.drive_state.shift_state = 'P';
      await normalPoll();
      await clock.tickAsync(2000);
      expect(requests).to.be.empty;
    });

    for (const state of ['asleep', 'offline']) {
      it(`stops only the ${state} vehicle when a state check skips vehicle_data`, async () => {
        states.B = 'online';
        vehicleData.B = { drive_state: { shift_state: 'R' } };
        await normalPoll('A');
        await normalPoll('B');
        states.A = state;
        await normalPoll('A');
        await clock.tickAsync(2000);
        expect(paths()).to.deep.equal(['vehicles/B/vehicle_data', 'vehicles/B/vehicle_data']);
        expect(adapter.wakeUpVehicle).not.to.have.been.called;
      });
    }

    it('stops if the fast poll reports sleep even with stale drive data', async () => {
      await normalPoll();
      vehicleData.A.state = 'asleep';
      await clock.tickAsync(3000);
      expect(paths()).to.deep.equal(['vehicles/A/vehicle_data']);
    });

    it('backs off until the next regular poll when the fast endpoint reports unavailable', async () => {
      await normalPoll();
      adapter.requestClient = sinon.stub().rejects({ response: { status: 408 } });
      await clock.tickAsync(3000);
      expect(adapter.requestClient).to.have.been.calledOnce;
    });

    for (const stale of ['Park', 'HTTP 408']) {
      it(`ignores a late ${stale} from the previous drive interval`, async () => {
        await normalPoll();
        const response = Promise.withResolvers();
        const request = adapter.requestClient;
        adapter.requestClient = () => response.promise;
        const old = adapter.updateDrive('A');
        adapter.requestClient = request;
        vehicleData.A.drive_state.shift_state = 'P';
        await normalPoll();
        vehicleData.A.drive_state.shift_state = 'D';
        await normalPoll();
        adapter.json2iob.parse.resetHistory();
        if (stale === 'Park') response.resolve({ data: { response: { drive_state: { shift_state: 'P' } } } });
        else response.reject({ response: { status: 408 } });
        await old;
        expect(adapter.json2iob.parse).not.to.have.been.called;
        await clock.tickAsync(1000);
        expect(paths()).to.deep.equal(['vehicles/A/vehicle_data']);
      });
    }

    it('keeps one timer across normal polls and location responses without gear information', async () => {
      await normalPoll();
      await normalPoll();
      vehicleData.A = { drive_state: { latitude: 12 } };
      await adapter.updateVehicle({ vin: 'A' }, false, true);
      requests.length = 0;
      vehicleData.A = { drive_state: { shift_state: 'D' } };
      await clock.tickAsync(2000);
      expect(paths()).to.deep.equal(['vehicles/A/vehicle_data', 'vehicles/A/vehicle_data']);
      await adapter.onUnload(() => {});
      requests.length = 0;
      await clock.tickAsync(2000);
      expect(requests).to.be.empty;
    });
  });
});
