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
  removeVehicleTokens(data);
  delete data.charging_history_graph;
  delete data.charging_tips;
  if (data.gas_savings) delete data.gas_savings.card;
  if (data.energy_cost_breakdown) delete data.energy_cost_breakdown.card;
  for (const [key, value] of Object.entries(data)) {
    if (value == null || (typeof value === 'object' && !Object.keys(value).length)) {
      delete data[key];
    }
  }
  return Object.keys(data).length ? data : null;
}

module.exports = {
  getChargeHistoryAggregates,
  removeVehicleTokens,
};
