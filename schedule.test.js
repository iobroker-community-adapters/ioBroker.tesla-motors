'use strict';

const { expect } = require('chai');
const { initializeSchedule, initializeRemote } = require('./lib/schedule');

describe('Schedule discovery', () => {
  it('migrates only legacy button roles of actual on/off switches', async () => {
    const updates = [];
    const adapter = {
      setObjectNotExistsAsync: async () => {},
      getObjectAsync: async id => ({ common: { role: id.endsWith('custom') ? 'state' : 'button' } }),
      extendObjectAsync: async (...args) => updates.push(args),
    };
    for (const command of ['set_sentry_mode', 'custom']) {
      await initializeRemote(adapter, `car.remote.${command}`, { command, role: 'switch' });
    }
    expect(updates).to.deep.equal([['car.remote.set_sentry_mode', { common: { role: 'switch' } }]]);
  });

  it('skips a failed read without writing defaults or losing subsequent remotes', async () => {
    const warnings = [];
    const created = [];
    const writes = [];
    const adapter = {
      log: { warn: message => warnings.push(message) },
      setObjectNotExistsAsync: async id => created.push(id),
      getObjectAsync: async () => ({ common: { type: 'string', role: 'json' } }),
      getStateAsync: async () => {
        throw new Error('read failed');
      },
      setStateAsync: async id => writes.push(id),
    };
    await initializeRemote(adapter, 'first.remote.set_scheduled_charging', {
      command: 'set_scheduled_charging',
      type: 'string',
      role: 'json',
    });
    await initializeRemote(adapter, 'second.remote.charge_start', { command: 'charge_start' });
    expect(created).to.deep.equal(['first.remote.set_scheduled_charging', 'second.remote.charge_start']);
    expect(writes).to.be.empty;
    expect(warnings).to.deep.equal(['Failed to initialize remote set_scheduled_charging: read failed']);
  });

  for (const command of ['set_scheduled_charging', 'set_scheduled_departure']) {
    const id = `car.remote.${command}`;
    it(`preserves ${command} even when unacknowledged`, async () => {
      const updates = [];
      await initializeSchedule(
        {
          getObjectAsync: async () => ({ common: { type: 'json', role: 'state' } }),
          extendObjectAsync: async (...args) => updates.push(args),
          getStateAsync: async () => ({ val: '{"time":90,"enable":false}', ack: false }),
        },
        id,
        command,
      );
      expect(updates).to.deep.equal([[id, { common: { type: 'string', role: 'json' } }]]);
    });

    it(`initializes ${command} once with an acknowledged template`, async () => {
      const writes = [];
      const adapter = {
        getObjectAsync: async () => ({ common: { type: 'string', role: 'json' } }),
        getStateAsync: async () => (writes.length ? { val: writes[0][1] } : null),
        setStateAsync: async (...args) => writes.push(args),
      };
      await initializeSchedule(adapter, id, command);
      await initializeSchedule(adapter, id, command);
      expect(writes).to.have.length(1);
      expect(writes[0][0]).to.equal(id);
      expect(writes[0][2]).to.equal(true);
      const value = JSON.parse(writes[0][1]);
      expect(value.enable).to.equal(true);
      expect(command === 'set_scheduled_charging' ? value.time : value.departure_time).to.equal(
        command === 'set_scheduled_charging' ? 0 : 375,
      );
    });
  }
});
