'use strict';

const { expect } = require('chai');
const protobuf = require('protobufjs');
const { TeslaCommandSigner } = require('./lib/teslaSign');
const createTestAdapter = require('./test/createAdapter');

describe('Separate driver and passenger climate setpoints', () => {
  const actionType = protobuf.loadSync(require.resolve('./lib/proto/car_server.proto')).lookupType('CarServer.Action');

  for (const signed of [true, false]) {
    describe(signed ? 'signed protocol' : 'direct Fleet API', () => {
      let adapter;
      let messages;
      let payloads;
      let states;

      beforeEach(() => {
        ({ adapter, messages } = createTestAdapter());
        payloads = [];
        states = {
          'CAR.climate_state.driver_temp_setting': { val: 21, ack: true },
          'CAR.climate_state.passenger_temp_setting': { val: 22.5, ack: true },
        };
        adapter.getStateAsync = async id => states[id];
        adapter.vehicleCommandProtocolRequired.CAR = signed;
        const signer = new TeslaCommandSigner({ vin: 'CAR' });
        signer._executeCarServerAction = async (vehicleAction) => {
          const bytes = actionType.encode({ vehicleAction }).finish();
          const action = actionType.decode(bytes).vehicleAction.hvacTemperatureAdjustmentAction;
          payloads.push([action.driverTempCelsius, action.passengerTempCelsius]);
          return { actionStatus: { result: 0 } };
        };
        adapter.commandSigners.CAR = signer;
        adapter.requestClient = async ({ data }) => {
          payloads.push([data.driver_temp, data.passenger_temp]);
          return { data: { response: { result: true } } };
        };
      });

      it('keeps the passenger setting when changing the driver temperature', async () => {
        await adapter.sendCommand('CAR', 'set_temps', 'driver_temp', 20, false);
        expect(payloads).to.deep.equal([[20, 22.5]]);
      });

      it('keeps the driver setting when changing the passenger temperature', async () => {
        await adapter.sendCommand('CAR', 'set_temps', 'passenger_temp', '19.5', false);
        expect(payloads).to.deep.equal([[21, 19.5]]);
      });

      it('only needs the opposite zone to be known', async () => {
        delete states['CAR.climate_state.driver_temp_setting'];
        await adapter.sendCommand('CAR', 'set_temps', 'driver_temp', 20.5, false);
        expect(payloads).to.deep.equal([[20.5, 22.5]]);
      });

      it('does not use a zone read that spans a gap in Fleet access', async () => {
        const reading = Promise.withResolvers();
        const value = Promise.withResolvers();
        adapter.getStateAsync = () => {
          reading.resolve();
          return value.promise;
        };
        adapter.setState = () => {};
        adapter.setStateAsync = async () => {};
        const command = adapter.sendCommand('CAR', 'set_temps', 'driver_temp', 20, false);
        await reading.promise;
        adapter.expireAccessToken();
        await adapter.acceptSession({ access_token: 'offline-renewed', expires_in: 60 });
        value.resolve({ val: 22.5, ack: true });
        await command;
        expect(payloads).to.be.empty;
      });

      it('does not guess an unavailable, unconfirmed or invalid opposite setpoint', async () => {
        for (const state of [
          null, { val: '', ack: true }, { val: null, ack: true }, { val: 0, ack: true },
          { val: 21 }, { val: 21, ack: false }, { val: 21, ack: true, q: 1 },
        ]) {
          states['CAR.climate_state.driver_temp_setting'] = state;
          await adapter.sendCommand('CAR', 'set_temps', 'passenger_temp', 19.5, false);
          expect(payloads).to.be.empty;
        }
        expect([...messages.warn, ...messages.error].join(' ')).to.include('driver_temp_setting');
      });

      it('rejects invalid requests instead of substituting a default temperature', async () => {
        for (const value of [null, true, '', 0, '21 C', Infinity, NaN]) {
          await adapter.sendCommand('CAR', 'set_temps', 'driver_temp', value, false);
        }
        await adapter.sendCommand('CAR', 'set_temps', 'unknown', 21, false);
        expect(payloads).to.be.empty;
      });
    });
  }
});
