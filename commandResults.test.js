'use strict';

const { expect } = require('chai');
const createTestAdapter = require('./test/createAdapter');

describe('Vehicle command results', () => {
  let adapter;
  let messages;

  beforeEach(() => {
    ({ adapter, messages } = createTestAdapter());
    adapter.commandSigners.CAR = {};
  });

  it('does not report unsupported or unknown signed commands as successful', async () => {
    for (const command of ['share', 'unknown_command']) {
      expect(await adapter.sendCommand('CAR', command, undefined, 'test', false)).to.equal(null);
    }
    expect(messages.warn).to.have.length(2);
    expect(messages.info.join(' ')).not.to.include('successful');
  });

  it('requires an explicit success status from either signed command domain', async () => {
    for (const result of [{}, { commandStatus: { operationStatus: 1 } }]) {
      adapter.commandSigners.CAR.doorLock = async () => result;
      expect(await adapter.sendCommand('CAR', 'door_lock', undefined, true, false)).to.equal(null);
    }
    expect(messages.info.join(' ')).not.to.include('successful');
    expect(messages.warn).to.have.length(2);
    for (const [command, method, result] of [
      ['door_lock', 'doorLock', { commandStatus: { operationStatus: 0 } }],
      ['charge_start', 'chargeStart', { actionStatus: { result: 0 } }],
    ]) {
      adapter.commandSigners.CAR[method] = async () => result;
      expect(await adapter.sendCommand('CAR', command, undefined, true, false)).to.equal(result);
      expect(messages.info.at(-1)).to.include(`${command} successful`);
    }
  });

  for (const useFallback of [false, true]) {
    it(`reports Fleet rejection reasons without retrying (${useFallback ? 'compatibility fallback' : 'direct'})`, async () => {
      adapter.vehicleCommandProtocolRequired.CAR = useFallback;
      let attempts = 0;
      adapter.commandSigners.CAR.chargeStart = async () => {
        throw new Error('vehicle does not support the Tesla Vehicle Command Protocol');
      };
      adapter.requestClient = async () => {
        attempts++;
        return { data: { response: { result: false, reason: 'charging_unavailable' } } };
      };
      expect(await adapter.sendCommand('CAR', 'charge_start', undefined, true, false)).to.equal(null);
      expect(attempts).to.equal(1);
      expect(messages.warn.join(' ')).to.include('charging_unavailable');
      expect(messages.info.join(' ')).not.to.include('successful');
    });
  }

  it('distinguishes missing Fleet confirmation from accepted commands', async () => {
    adapter.vehicleCommandProtocolRequired.CAR = false;
    adapter.requestClient = async () => ({ data: { response: {} } });
    expect(await adapter.sendCommand('CAR', 'charge_start', undefined, true, false)).to.equal(null);
    expect(messages.warn).to.have.length(1);
    const accepted = { result: true };
    adapter.requestClient = async () => ({ data: { response: accepted } });
    expect(await adapter.sendCommand('CAR', 'charge_start', undefined, true, false)).to.equal(accepted);
    expect(messages.warn).to.have.length(1);
  });
});
