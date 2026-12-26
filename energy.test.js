'use strict';

const { EventEmitter } = require('node:events');
const { Module } = require('node:module');
const { expect } = require('chai');
const { aggregateEnergy, isExcluded } = require('./lib/energy');

function createOfflineAdapter() {
  // Replace only the controller base class, without changing the shared require cache.
  const entry = new Module(require.resolve('./main'));
  const load = entry.require.bind(entry);
  entry.require = (name) => (name === '@iobroker/adapter-core' ? { Adapter: EventEmitter } : load(name));
  entry.load(entry.id);
  return entry.exports();
}

describe('energy products', () => {
  it('compares whole product IDs regardless of the API type', () => {
    expect(isExcluded('VIN, 2345', 2345)).to.equal(true);
    expect(isExcluded('VIN, 2345', 'VIN')).to.equal(true);
    expect(isExcluded('VIN, 2345', 234)).to.equal(false);
  });

  it('registers numeric products as strings and respects exact id_s exclusions beyond Number precision', async () => {
    const adapter = createOfflineAdapter();
    adapter.session.access_token = 'offline-test';
    adapter.accessTokenExpiresAt = Infinity;
    const products = [
      { id: 2345, energy_site_id: 1, resource_type: 'battery' },
      { id: 234, energy_site_id: 2, resource_type: 'battery' },
      { id: Number('9007199254740993'), id_s: '9007199254740993', energy_site_id: 3, resource_type: 'battery' },
      { id: Number('9007199254740995'), id_s: '9007199254740995', energy_site_id: 4, resource_type: 'battery' },
    ];
    const devices = [];
    const parsed = [];
    adapter.config = { excludeDeviceList: '2345,9007199254740993' };
    adapter.requestClient = async () => ({ data: { response: products } });
    adapter.log = { debug: () => {}, info: () => {}, error: () => {} };
    adapter.delObjectAsync = async () => {};
    adapter.setObjectNotExistsAsync = async (id, object) => {
      if (object.type === 'device') devices.push(id);
    };
    adapter.json2iob.parse = (id) => parsed.push(id);

    await adapter.getDeviceList({ throwOnError: true });

    expect(devices).to.deep.equal(['234', '9007199254740995']);
    expect(parsed).to.deep.equal(devices);
    expect(adapter.idArray).to.deep.equal([
      { id: '234', energy_site_id: 2, type: 'battery' },
      { id: '9007199254740995', energy_site_id: 4, type: 'battery' },
    ]);
  });

  it('keeps annual state indices chronological but daily groups in API order', () => {
    const newest = { timestamp: '2026-01-01T00:30:00+02:00', a: 2 };
    const oldest = { timestamp: '2025-12-31T23:30:00-03:00', a: 1 };
    const annual = { time_series: [newest, oldest] };
    const daily = { time_series: [newest, oldest] };

    aggregateEnergy(annual, '.energy_history_lifetime');
    aggregateEnergy(daily, '.energy_history');

    expect(annual.time_series).to.deep.equal([oldest, newest]);
    expect(daily.time_series).to.deep.equal([newest, oldest]);
  });

  for (const lifetime of [false, true]) {
    it(`aggregates sparse counters by ${lifetime ? 'year' : 'day'}`, () => {
      const data = {
        time_series: [
          null,
          { timestamp: '2025-12-30T23:00:00-03:00', a: 1 },
          { timestamp: '2025-12-30T23:30:00-03:00', a: 2, b: 3 },
          { timestamp: '2025-12-31', a: null, b: -1 },
          { timestamp: '2026-01-01', a: 0, b: Infinity },
          { a: 100 },
        ],
      };
      aggregateEnergy(data, lifetime ? '.energy_history_lifetime' : '.energy_history');
      expect(data.time_series).to.have.length(lifetime ? 2 : 3);
      expect(data.time_series[0]).to.include({ a: 3, b: lifetime ? 2 : 3 });
      expect(data.time_series.at(-1)).to.deep.equal({ timestamp: '2026-01-01', a: 0 });
      if (lifetime) expect(data.total).to.include({ a: 3, b: 2 });
      else expect(data).not.to.have.property('total');
    });
  }

  it('leaves self-consumption samples intact and recomputes totals without double counting', () => {
    const rows = [{ a: 1 }, { b: 3 }];
    const data = { time_series: rows, total: { a: 1 } };
    aggregateEnergy(data, '.self_consumption_history_lifetime');
    expect(data.time_series).to.equal(rows);
    expect(data.total).to.deep.equal({ a: 1, b: 3 });
  });
});
