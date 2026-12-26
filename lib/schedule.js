'use strict';

/**
 * Upgrade legacy metadata without replacing the user's last schedule.
 *
 * @param {ioBroker.Adapter} adapter Adapter instance
 * @param {string} id Local state ID
 * @param {string} command Schedule command
 */
async function initializeSchedule(adapter, id, command) {
  const object = await adapter.getObjectAsync(id);
  if (object && (object.common.type !== 'string' || object.common.role !== 'json')) {
    await adapter.extendObjectAsync(id, { common: { type: 'string', role: 'json' } });
  }
  const state = await adapter.getStateAsync(id);
  if (state?.val != null) {
    return;
  }
  const schedule =
    command === 'set_scheduled_charging'
      ? { time: 0, enable: true }
      : {
          departure_time: 375,
          preconditioning_weekdays_only: false,
          enable: true,
          off_peak_charging_enabled: true,
          preconditioning_enabled: false,
          end_off_peak_time: 420,
          off_peak_charging_weekdays_only: true,
        };
  await adapter.setStateAsync(id, JSON.stringify(schedule, null, 2), true);
}

/**
 * Keep a single failed remote from interrupting discovery of subsequent products.
 *
 * @param {ioBroker.Adapter} adapter Adapter instance
 * @param {string} id Local state ID
 * @param {{command: string, name?: string, type?: string, role?: string}} remote Remote metadata
 */
async function initializeRemote(adapter, id, remote) {
  try {
    await adapter.setObjectNotExistsAsync(id, {
      type: 'state',
      common: {
        name: remote.name || '',
        type: /** @type {ioBroker.CommonType} */ (remote.type || 'boolean'),
        role: remote.role || 'button',
        write: true,
        read: true,
      },
      native: {},
    });
    if (remote.role === 'json') {
      await initializeSchedule(adapter, id, remote.command);
    } else if (remote.role === 'switch') {
      const object = await adapter.getObjectAsync(id);
      if (object?.common.role === 'button') {
        await adapter.extendObjectAsync(id, { common: { role: 'switch' } });
      }
    }
  } catch (error) {
    adapter.log.warn(`Failed to initialize remote ${remote.command}: ${error.message}`);
  }
}

module.exports = { initializeSchedule, initializeRemote };
