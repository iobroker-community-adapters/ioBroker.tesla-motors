'use strict';

const { expect } = require('chai');
const createTestAdapter = require('./test/createAdapter');

describe('Remote state writes', () => {
  let adapter;
  let calls;
  let roles;
  const write = (command, val, id = 'CAR') => adapter.onStateChange(`tesla-motors.0.${id}.remote.${command}`, { val, ack: false });

  beforeEach(async () => {
    ({ adapter } = createTestAdapter());
    adapter.session.access_token = 'offline-test';
    roles = {};
    calls = [];
    adapter.requestClient = async () => ({
      data: { response: [{ vin: 'CAR', vehicle_id: 1 }, { id: 'SITE', energy_site_id: 2, resource_type: 'battery' }] },
    });
    adapter.setObjectNotExistsAsync = async (id, obj) => {
      roles[id] = obj.common.role;
    };
    adapter.delObjectAsync = async () => {};
    adapter.json2iob.parse = async () => {};
    adapter.getObjectAsync = async () => null;
    adapter.setStateAsync = async () => {};
    adapter.setState = () => {};
    await adapter.getDeviceList();

    adapter.requestClient = async ({ method, data }) => {
      calls.push([method, data]);
      return { data: { response: { state: 'online', result: true } } };
    };
    adapter.updateDevices = async () => calls.push(['update']);
    adapter.setTimeout = () => calls.push(['refresh']);
    adapter.getStateAsync = async () => ({ val: 2 });
  });

  it('ignores button releases before polling, waking, dispatching or scheduling a refresh', async () => {
    for (const [id, role] of Object.entries(roles)) {
      if (role !== 'button') continue;
      const [device, command] = id.split('.remote.');
      for (const value of [false, null, 0, 'true', 1]) {
        await write(command, value, device);
        expect(calls, id).to.be.empty;
      }
    }
    expect(roles['CAR.remote.charge_start']).to.equal('button');
    expect(roles['SITE.remote.operation-backup']).to.equal('button');
    await write('actuate_trunk', false);
    expect(calls).to.be.empty;
  });

  it('does not turn a string false into a switch-on command or resend acknowledged writes', async () => {
    await write('set_sentry_mode', 'false');
    await adapter.onStateChange('tesla-motors.0.CAR.remote.charge_start', { val: true, ack: true });
    expect(calls).to.be.empty;
  });

  it('still sends true button presses, false switch settings and zero heater levels', async () => {
    const sent = [];
    adapter.sendCommand = async (...args) => sent.push(args);
    await write('charge_start', true);
    await write('operation-backup', true, 'SITE');
    expect(sent[0]).to.deep.equal(['CAR', 'charge_start', undefined, true, false]);
    expect(sent[1]).to.deep.equal([2, 'operation', 'backup', true, true]);
    for (const command of [
      'set_sentry_mode', 'set_bioweapon_mode', 'set_preconditioning_max',
      'remote_steering_wheel_heater_request', 'remote_auto_seat_climate_request-1',
    ]) {
      await write(command, false);
      expect(sent.at(-1)).to.deep.equal(['CAR', command.split('-')[0], command.split('-')[1], false, false]);
    }
    await write('remote_seat_heater_request-0', 0);
    expect(sent.at(-1)).to.deep.equal(['CAR', 'remote_seat_heater_request', '0', 0, false]);
  });

  it('rejects invalid current and charge limits before either transport can wake the car', async () => {
    for (const signed of [true, false]) {
      adapter.vehicleCommandProtocolRequired.CAR = signed;
      for (const command of ['set_charging_amps-charging_amps', 'set_charge_limit']) {
        for (const value of [0, '0', -1, 5.5, '5A', '1e2', '', null, true, NaN, Infinity, 2147483648]) {
          await write(command, value);
          expect(calls, `${command}: ${value}`).to.be.empty;
        }
      }
      await write('set_charge_limit', 101);
      expect(calls).to.be.empty;
    }
  });

  it('passes valid charging setpoints unchanged to signed and direct Fleet commands', async () => {
    adapter.commandSigners.CAR = {
      setChargingAmps: async amps => calls.push(['amps', amps]),
      setChargeLimit: async limit => calls.push(['limit', limit]),
    };
    await write('set_charging_amps-charging_amps', ' 6 ');
    await write('set_charge_limit', 100);
    expect(calls).to.deep.include(['amps', 6]);
    expect(calls).to.deep.include(['limit', 100]);
    adapter.vehicleCommandProtocolRequired.CAR = false;
    await write('set_charging_amps-charging_amps', 1);
    await write('set_charge_limit', '75');
    expect(calls).to.deep.include(['post', { charging_amps: 1 }]);
    expect(calls).to.deep.include(['post', { percent: 75 }]);
  });
});
