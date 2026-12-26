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
      { type: 'battery', id: 'site', energy_site_id: 12 },
      { type: 'wall_connector', id: 'wall', energy_site_id: 34 },
    ];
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

  async function discover(products) {
    adapter.setObjectNotExistsAsync = async () => {};
    adapter.delObjectAsync = async () => {};
    const request = adapter.requestClient;
    adapter.requestClient = async () => ({ data: { response: products } });
    await adapter.getDeviceList({ throwOnError: true });
    adapter.requestClient = request;
    delete adapter.sendCommand;
    adapter.json2iob.parse.resetHistory();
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
    const index = adapter.idArray.findIndex(product => product.id === 'site');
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

  for (const id of [undefined, 456]) {
    it(`uses separate state roots for sites with unique VINs and ${id ? 'a shared' : 'no'} numeric ID`, async () => {
      await discover([
        { vin: 'PW1', id, energy_site_id: 12, resource_type: 'battery' },
        { vin: 'PW2', id, energy_site_id: 34, resource_type: 'battery' },
      ]);
      await remote('PW2', 'operation-backup');
      expect(paths()).to.deep.equal(['energy_sites/34/operation']);
      await clock.tickAsync(5000);
      expect(paths()).to.include('energy_sites/34/site_info');
      expect(paths().every(path => path.startsWith('energy_sites/34/'))).to.equal(true);
      expect(adapter.json2iob.parse.firstCall.args[0]).to.equal('PW2');
      requests.length = 0;
      await remote('PW1', 'operation-backup');
      expect(paths()).to.deep.equal(['energy_sites/12/operation']);
    });
  }

  it('rejects ambiguous state roots and cannot redirect a removed remote after rediscovery', async () => {
    await discover([{ vin: 'old', id: 123, energy_site_id: 10 }]);
    await discover([
      { vin: 'new', id: 123, energy_site_id: 11 },
      { vin: 'duplicate', id: 234, energy_site_id: 12 },
      { vin: 'duplicate', id: 345, energy_site_id: 34 },
      { id: 456, energy_site_id: 13 },
      { id_s: '456', energy_site_id: 35 },
    ]);
    for (const key of ['old', 'duplicate', '456']) {
      await remote(key, 'operation-backup');
      await remote(key, 'force_update');
    }
    await clock.tickAsync(5000);
    expect(requests).to.be.empty;
    await remote('new', 'operation-backup');
    expect(paths()).to.deep.equal(['energy_sites/11/operation']);
  });

  it('refuses rounded numeric sites and keeps an exact decimal string site unchanged', async () => {
    const site = '9007199254740993';
    await discover([
      { vin: 'rounded', energy_site_id: Number(site) },
      { vin: 'exact', energy_site_id: site },
    ]);
    await remote('rounded', 'operation-backup');
    await remote('exact', 'operation-backup');
    expect(paths()).to.deep.equal([`energy_sites/${site}/operation`]);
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
      for (const latest of ['fast', 'regular']) {
        it(`ignores an older ${stale} after a newer ${latest} driving response in the same interval`, async () => {
          await normalPoll();
          const response = Promise.withResolvers();
          const request = adapter.requestClient;
          adapter.requestClient = () => response.promise;
          const old = adapter.updateDrive('A');
          adapter.requestClient = request;
          if (latest === 'fast') await clock.tickAsync(1000);
          else await normalPoll();
          expect(adapter.json2iob.parse).to.have.been.calledWith('A', vehicleData.A);
          adapter.json2iob.parse.resetHistory();
          requests.length = 0;
          if (stale === 'Park') response.resolve({ data: { response: { drive_state: { shift_state: 'P' } } } });
          else response.reject({ response: { status: 408 } });
          await old;
          expect(adapter.json2iob.parse).not.to.have.been.called;
          await clock.tickAsync(1000);
          expect(paths()).to.deep.equal(['vehicles/A/vehicle_data']);
        });
      }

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

    it('still accepts the first completed drive response when the next request is pending', async () => {
      await normalPoll();
      const responses = [Promise.withResolvers(), Promise.withResolvers()];
      adapter.requestClient = sinon.stub();
      adapter.requestClient.onFirstCall().returns(responses[0].promise);
      adapter.requestClient.onSecondCall().returns(responses[1].promise);
      adapter.json2iob.parse.resetHistory();
      const first = adapter.updateDrive('A');
      const second = adapter.updateDrive('A');
      for (const [i, pending] of [first, second].entries()) {
        responses[i].resolve({ data: { response: { drive_state: { shift_state: 'D', speed: i } } } });
        await pending;
        expect(adapter.json2iob.parse.callCount).to.equal(i + 1);
      }
    });

    for (const blocked of ['charge_state.battery_level', 'drive_state.shift_state', 'drive_state.timestamp']) {
      it(`persists the latest gear and timestamp when a real parser write to ${blocked} is slow`, async () => {
        await normalPoll();
        const Json2iob = require('./lib/json2iob');
        adapter.json2iob = new Json2iob(adapter);
        adapter.setObjectNotExistsAsync = async () => {};
        adapter.extendObjectAsync = async () => {};
        const writes = new Map();
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        let paused = false;
        adapter.setStateAsync = async (id, value) => {
          if (!paused && id === `A.${blocked}`) {
            paused = true;
            started.resolve();
            await release.promise;
          }
          writes.set(id, value);
        };
        vehicleData.A = { charge_state: { battery_level: 52 }, drive_state: { shift_state: 'D', timestamp: 10900 } };
        const regular = adapter.updateVehicle({ vin: 'A' }, false, false);
        await started.promise;
        vehicleData.A = { drive_state: { shift_state: 'P', timestamp: 11000 } };
        await clock.tickAsync(1000);
        expect(adapter.updateIntervalDrive.A).to.equal(undefined);
        // A slow unrelated reading must not delay the drive-only update.
        if (blocked.startsWith('charge_state')) expect(writes.get('A.drive_state.shift_state')).to.equal('P');
        release.resolve();
        await regular;
        await clock.tickAsync(300);
        expect(writes.get('A.drive_state.shift_state')).to.equal('P');
        expect(writes.get('A.drive_state.timestamp')).to.equal(11000);
        expect(writes.get('A.charge_state.battery_level')).to.equal(52);
        expect(adapter.updateIntervalDrive.A).to.equal(undefined);
        expect(adapter.pendingDriveWrites.size).to.equal(0);
      });
    }

    it('does not block a second VIN or start queued drive writes after unload', async () => {
      const release = Promise.withResolvers();
      const started = Promise.withResolvers();
      const writes = [];
      adapter.json2iob.parse = async (vin, data) => {
        writes.push([vin, data.drive_state.shift_state]);
        if (writes.length === 1) {
          started.resolve();
          await release.promise;
        }
      };
      const first = adapter.updateDrive('A');
      await started.promise;
      vehicleData.A = { drive_state: { shift_state: 'P' } };
      vehicleData.B = { drive_state: { shift_state: 'R' } };
      const queued = adapter.updateDrive('A');
      await adapter.updateDrive('B');
      await adapter.onUnload(() => {});
      release.resolve();
      await Promise.all([first, queued]);
      expect(writes).to.deep.equal([['A', 'D'], ['B', 'R']]);
      expect(adapter.pendingDriveWrites.size).to.equal(0);
    });

    for (const newer of ['fast gear', 'sleep status']) {
      it(`keeps unrelated data from a late regular poll without overriding a newer ${newer}`, async () => {
        await normalPoll();
        const sent = Promise.withResolvers();
        const response = Promise.withResolvers();
        const request = adapter.requestClient;
        adapter.requestClient = config => {
          if (!config.url.includes('/vehicle_data')) return request(config);
          sent.resolve();
          return response.promise;
        };
        const old = normalPoll();
        await sent.promise;
        adapter.requestClient = request;
        if (newer === 'fast gear') await clock.tickAsync(1000);
        else {
          states.A = 'asleep';
          await normalPoll();
        }
        adapter.json2iob.parse.resetHistory();
        const drive_state = { shift_state: newer === 'fast gear' ? 'P' : 'D' };
        response.resolve({ data: { response: { drive_state, charge_state: { battery_level: 52 } } } });
        await old;
        expect(adapter.json2iob.parse.firstCall.args[1]).to.deep.equal({ charge_state: { battery_level: 52 } });
        await clock.tickAsync(1000);
        expect(paths()).to.deep.equal(newer === 'fast gear' ? ['vehicles/A/vehicle_data'] : []);
      });
    }

    it('does not stop a newer drive on a late sleep check', async () => {
      await normalPoll();
      const response = Promise.withResolvers();
      const request = adapter.requestClient;
      adapter.requestClient = () => response.promise;
      const old = normalPoll();
      adapter.requestClient = request;
      await clock.tickAsync(1000);
      adapter.json2iob.parse.resetHistory();
      response.resolve({ data: { response: { state: 'asleep' } } });
      await old;
      expect(adapter.json2iob.parse).not.to.have.been.called;
      await clock.tickAsync(1000);
      expect(paths()).to.deep.equal(['vehicles/A/vehicle_data']);
    });

    it('does not wake or command based on a stale sleep status during an active drive', async () => {
      await normalPoll();
      const response = Promise.withResolvers();
      const request = adapter.requestClient;
      adapter.requestClient = () => response.promise;
      const command = remote('A', 'door_lock');
      adapter.requestClient = request;
      await clock.tickAsync(1000);
      response.resolve({ data: { response: { state: 'asleep' } } });
      await command;
      expect(adapter.wakeUpVehicle).not.to.have.been.called;
      expect(adapter.sendCommand).not.to.have.been.called;
      await clock.tickAsync(1000);
      expect(paths()).to.deep.equal(['vehicles/A/vehicle_data', 'vehicles/A/vehicle_data']);
    });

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
