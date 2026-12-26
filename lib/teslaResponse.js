'use strict';

/**
 * Tesla product and vehicle responses may contain a `tokens` property. These
 * values are deprecated vehicle tokens and must not be mirrored into ioBroker
 * states, because the adapter intentionally deletes the legacy token object.
 *
 * @param {unknown} payload Tesla response object or response array.
 * @returns {unknown} The same payload instance without shallow `tokens` keys.
 */
function removeVehicleTokens(payload) {
  if (Array.isArray(payload)) {
    for (const entry of payload) {
      removeVehicleTokens(entry);
    }
    return payload;
  }

  if (payload && typeof payload === 'object') {
    delete /** @type {{ tokens?: unknown }} */ (payload).tokens;
  }

  return payload;
}

/**
 * Json2iob would turn null into an empty string, overwriting known values.
 * Prune empty branches in place, keeping array indexes stable for forceIndex.
 *
 * @param {any} value
 * @returns {boolean} Whether a usable value remains.
 */
function pruneEmptyHistoryValues(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value !== 'object') return true;

  for (const [key, child] of Object.entries(value)) {
    if (!pruneEmptyHistoryValues(child)) delete value[key];
  }
  // A unit alone is metadata, not evidence that a reading was returned.
  return Object.keys(value).some(key => key !== 'unit' && key !== 'units');
}

/**
 * Fleet may return charge history as an object or a JSON-encoded string.
 * Never pass a string to Json2iob: it would turn the history channel into a
 * single state. Remove the Tesla app's presentation data before checking for
 * usable aggregates, including valid zero values.
 *
 * @param {unknown} response
 * @returns {Record<string, any> | null}
 */
function getChargeHistoryAggregates(response) {
  if (typeof response === 'string') {
    try {
      response = response.trim() ? JSON.parse(response) : null;
    } catch {
      // JSON.parse error messages can include parts of the response.
      throw new Error('Invalid charge history JSON');
    }
  }
  if (response == null) return null;
  if (typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Invalid charge history response');
  }

  const data = /** @type {Record<string, any>} */ (response);
  if (data.error) throw new Error('Fleet returned a charge history error');
  removeVehicleTokens(data);
  delete data.charging_history_graph;
  delete data.charging_tips;
  if (data.gas_savings) delete data.gas_savings.card;
  if (data.energy_cost_breakdown) delete data.energy_cost_breakdown.card;
  return pruneEmptyHistoryValues(data) ? data : null;
}

module.exports = {
  getChargeHistoryAggregates,
  removeVehicleTokens,
};
