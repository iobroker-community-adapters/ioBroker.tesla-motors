'use strict';

const { expect } = require('chai');
const { aggregateEnergy, isExcluded } = require('./lib/energy');

describe('energy products', () => {
  it('compares whole product IDs regardless of the API type', () => {
    expect(isExcluded('VIN, 2345', 2345)).to.equal(true);
    expect(isExcluded('VIN, 2345', 'VIN')).to.equal(true);
    expect(isExcluded('VIN, 2345', 234)).to.equal(false);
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
