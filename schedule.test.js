'use strict';

const { expect } = require('chai');
const { initializeSchedule } = require('./lib/schedule');

describe('Schedule discovery', () => {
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
