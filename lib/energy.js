'use strict';

/**
 * @param {string} list Comma-separated product IDs from admin.
 * @param {number|string} id VIN or product ID from Fleet API.
 */
function isExcluded(list, id) {
  return (list || '').replace(/\s/g, '').split(',').includes(String(id));
}

/**
 * Each meter can first appear in any sample. Missing readings do not reset it.
 *
 * @param {Record<string, any>} total Accumulated sample.
 * @param {Record<string, any>} row New sample.
 */
function addReading(total, row) {
  for (const [key, value] of Object.entries(row)) {
    if (Number.isFinite(value)) {
      total[key] = (Number.isFinite(total[key]) ? total[key] : 0) + value;
    } else if (typeof value === 'string' && !Number.isFinite(total[key])) {
      total[key] = value;
    }
  }
}

/**
 * Group by the local date in the API timestamp, without a timezone conversion.
 *
 * @param {Record<string, any>} data Fleet response to prepare for json2iob.
 * @param {string} path Energy endpoint path.
 */
function aggregateEnergy(data, path) {
  if (!Array.isArray(data?.time_series)) return;
  const lifetime = path.includes('lifetime');
  const grouped = path.includes('energy_history');
  const buckets = new Map();
  const total = Object.create(null);
  for (const row of data.time_series) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (grouped) {
      if (typeof row.timestamp !== 'string' || !/^\d{4}-\d{2}-\d{2}(T|$)/.test(row.timestamp)) continue;
      const period = row.timestamp.slice(0, lifetime ? 4 : 10);
      if (!buckets.has(period)) buckets.set(period, Object.create(null));
      addReading(buckets.get(period), row);
    }
    if (lifetime) addReading(total, row);
  }
  if (lifetime && Object.keys(total).length) data.total = total;
  if (grouped) {
    // json2iob indexes history by position. The old object keys put years in ascending order.
    data.time_series = lifetime
      ? [...buckets.keys()].sort().map((year) => buckets.get(year))
      : [...buckets.values()];
  }
}

module.exports = { aggregateEnergy, isExcluded };
