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

module.exports = { initializeSchedule };
