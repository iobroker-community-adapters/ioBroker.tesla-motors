'use strict';

const { expect } = require('chai');
const createTestAdapter = require('./test/createAdapter');

const diagnostic = 'info.telemetryLastChargeHistorySync';

function createHistoryAdapter(response) {
  const { adapter, messages } = createTestAdapter();
  const states = new Map();
  adapter.namespace = 'tesla-motors.0';
  adapter.requestClient = async () => ({ data: { response } });
  adapter.setObjectNotExistsAsync = async () => {};
  adapter.extendObjectAsync = async () => {};
  adapter.getStateAsync = async (id) => ({ val: states.get(id) });
  adapter.setStateAsync = async (id, value) => states.set(id, value);
  return { adapter, messages, states };
}

describe('Charge history migration', () => {
  it('only removes the graph once per vehicle, keeping aggregates and existing migrations', async () => {
    const { adapter, states } = createHistoryAdapter();
    const root = 'tesla-motors.0.VIN1.charge_history';
    const graph = `${root}.charging_history_graph`;
    const deleted = [];
    states.set('info.migrations', JSON.stringify({ other: { done: true } }));
    adapter.getAdapterObjectsAsync = async () => ({
      [root]: {},
      [`${root}.total_charged.value`]: {},
      [`${root}.energy_cost_breakdown`]: {},
      [`${root}.charging_history_graph_extra`]: {},
      [graph]: {},
      [`${graph}.points.01`]: {},
      'tesla-motors.0.VIN2.charge_history.charging_history_graph': {},
      'tesla-motors.1.VIN3.charge_history.charging_history_graph': {},
    });
    adapter.delObjectAsync = async (id, options) => deleted.push({ id, options });

    await adapter.runOneShotMigrations();
    await adapter.runOneShotMigrations();

    expect(deleted).to.deep.equal([
      { id: 'VIN1.charge_history.charging_history_graph', options: { recursive: true } },
      { id: 'VIN2.charge_history.charging_history_graph', options: { recursive: true } },
    ]);
    const migrations = JSON.parse(states.get('info.migrations'));
    expect(migrations.other).to.deep.equal({ done: true });
    expect(migrations.dropChargeHistory_v1.removed).to.equal(2);
  });

  it('leaves a failed cleanup eligible for retry', async () => {
    const { adapter, messages, states } = createHistoryAdapter();
    adapter.getAdapterObjectsAsync = async () => ({ 'tesla-motors.0.VIN1.charge_history.charging_history_graph': {} });
    adapter.delObjectAsync = async () => {
      throw new Error('deletion failed');
    };

    await adapter.runOneShotMigrations();

    expect(states.has('info.migrations')).to.equal(false);
    expect(messages.warn[0]).to.include('deletion failed');
  });

  it('does not rerun or overwrite completed migrations after a transient marker read error', async () => {
    const { adapter, states, messages } = createHistoryAdapter();
    const saved = JSON.stringify({ other: { done: true }, dropChargeHistory_v1: { removed: 3 } });
    states.set('info.migrations', saved);
    const read = adapter.getStateAsync;
    adapter.getStateAsync = async () => {
      throw new Error('read failed');
    };
    const deleted = [];
    adapter.getAdapterObjectsAsync = async () => ({ 'VIN1.charge_history.charging_history_graph': {} });
    adapter.delObjectAsync = async (id) => deleted.push(id);

    await adapter.runOneShotMigrations();
    adapter.getStateAsync = read;
    await adapter.runOneShotMigrations();

    expect(messages.warn[0]).to.include('info.migrations');
    expect(deleted).to.be.empty;
    expect(states.get('info.migrations')).to.equal(saved);
  });

  it('leaves malformed migration maps untouched', async () => {
    for (const saved of ['not-json', '[]', 'null']) {
      const { adapter, states } = createHistoryAdapter();
      states.set('info.migrations', saved);
      adapter.getAdapterObjectsAsync = async () => ({});
      await adapter.runOneShotMigrations();
      expect(states.get('info.migrations')).to.equal(saved);
    }
  });
});

describe('Charge history sync', () => {
  for (const response of [
    {},
    '{}\n',
    null,
    { charging_history_graph: { points: [1] }, gas_savings: { card: {} } },
    { total_charged: { value: null } },
    { total_charged: { unit: 'kWh', value: null } },
    { energy_cost_breakdown: { items: [] } },
  ]) {
    it(`does not parse or report success for empty history: ${JSON.stringify(response)}`, async () => {
      const { adapter, states } = createHistoryAdapter(response);
      adapter.config.telemetryEnabled = true;
      const parsed = [];
      adapter.json2iob.parse = async (...args) => parsed.push(args);
      states.set('VIN1.charge_history.total_charged.value', 42);

      await adapter.updateVehicleChargeHistory('VIN1');

      expect(parsed).to.be.empty;
      expect(JSON.parse(states.get(diagnostic))).to.include({ vin: 'VIN1', status: 'empty' });
      expect(states.get('VIN1.charge_history.total_charged.value')).to.equal(42);
    });
  }

  it('keeps existing values and array indexes when only part of the history contains data', async () => {
    const { adapter, states } = createHistoryAdapter({
      total_charged: { value: null },
      energy_cost_breakdown: { items: [{ value: null }, { value: 0 }] },
    });
    states.set('VIN1.charge_history.total_charged.value', 42);
    states.set('VIN1.charge_history.energy_cost_breakdown.items01.value', 15);

    await adapter.updateVehicleChargeHistory('VIN1');

    expect(states.get('VIN1.charge_history.total_charged.value')).to.equal(42);
    expect(states.get('VIN1.charge_history.energy_cost_breakdown.items01.value')).to.equal(15);
    expect(states.get('VIN1.charge_history.energy_cost_breakdown.items02.value')).to.equal(0);
    expect(JSON.parse(states.get(diagnostic)).status).to.equal('success');
  });

  it('recreates aggregate states from JSON strings in ordinary polling mode without importing chart or UI data', async () => {
    const { adapter, states } = createHistoryAdapter(JSON.stringify({
      total_charged: { value: 0 },
      energy_cost_breakdown: { value: 12, card: { title: 'Cost' } },
      gas_savings: { value: 3, card: { title: 'Savings' } },
      charging_history_graph: { points: [1] },
      charging_tips: ['tip'],
      tokens: ['ignored'],
    }) + '\n');
    await adapter.updateVehicleChargeHistory('VIN1');

    expect(JSON.parse(states.get(diagnostic))).to.include({ vin: 'VIN1', status: 'success' });
    states.delete(diagnostic);
    expect(Object.fromEntries(states)).to.deep.equal({
      'VIN1.charge_history.total_charged.value': 0,
      'VIN1.charge_history.energy_cost_breakdown.value': 12,
      'VIN1.charge_history.gas_savings.value': 3,
    });
  });

  it('waits for the last aggregate write before reporting success', async () => {
    const { adapter, states } = createHistoryAdapter({ total_charged: { value: 42 } });
    adapter.config.telemetryEnabled = true;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter.setStateAsync = async (id, value) => {
      if (id === 'VIN1.charge_history.total_charged.value') {
        started.resolve();
        await release.promise;
      }
      states.set(id, value);
    };

    const sync = adapter.updateVehicleChargeHistory('VIN1');
    await started.promise;
    const premature = states.has(diagnostic);
    release.resolve();
    await sync;

    expect(premature).to.equal(false);
    expect(states.get('VIN1.charge_history.total_charged.value')).to.equal(42);
    expect(JSON.parse(states.get(diagnostic)).status).to.equal('success');
  });

  it('does not report success when an aggregate write fails', async () => {
    const { adapter, states } = createHistoryAdapter({ total_charged: { value: 42 } });
    adapter.config.telemetryEnabled = true;
    adapter.setStateAsync = async (id, value) => {
      if (id !== diagnostic) throw new Error('write failed');
      states.set(id, value);
    };

    await adapter.updateVehicleChargeHistory('VIN1');

    expect(JSON.parse(states.get(diagnostic))).to.include({ status: 'failed', error: 'write failed' });
  });

  it('propagates object creation errors from nested history arrays without changing other syncs', async () => {
    const { adapter, states, messages } = createHistoryAdapter({ energy_cost_breakdown: [{ value: 42 }] });
    adapter.extendObjectAsync = async () => {
      throw new Error('creation failed');
    };
    await adapter.updateVehicleChargeHistory('VIN1');
    expect(JSON.parse(states.get(diagnostic))).to.include({ status: 'failed', error: 'creation failed' });

    await adapter.json2iob.parse('VIN1.vehicle_state', { test: 1 });
    expect(messages.error).to.have.length(1);
    expect(messages.error[0].message).to.equal('creation failed');
  });

  it('keeps the exclude list and the per-vehicle hourly request limit even for empty results', async () => {
    const { adapter, states } = createHistoryAdapter();
    const requests = [];
    adapter.requestClient = async ({ url }) => {
      requests.push(url);
      return { data: { response: {} } };
    };
    adapter.config.excludeElementList = 'charge_history';
    await adapter.updateVehicleChargeHistory('VIN1');
    expect(JSON.parse(states.get(diagnostic))).to.include({ status: 'skipped', reason: 'excluded' });
    expect(requests).to.be.empty;

    adapter.config.excludeElementList = '';
    await adapter.updateVehicleChargeHistory('VIN1');
    await adapter.updateVehicleChargeHistory('VIN1');
    expect(JSON.parse(states.get(diagnostic))).to.include({ status: 'skipped', reason: 'rate_limited' });
    await adapter.updateVehicleChargeHistory('VIN2');
    expect(requests).to.have.length(2);
    expect(requests[0]).to.match(/\/VIN1\/charge_history$/);
    expect(requests[1]).to.match(/\/VIN2\/charge_history$/);
  });

  for (const response of ['not-json', { error: 'unavailable' }]) {
    it(`rejects ${typeof response === 'string' ? 'malformed JSON' : 'Fleet errors'} without exposing the response`, async () => {
      const { adapter, states } = createHistoryAdapter(response);
      adapter.config.telemetryEnabled = true;
      await adapter.updateVehicleChargeHistory('VIN1');

      expect(JSON.parse(states.get(diagnostic)).status).to.equal('failed');
      expect(states.get(diagnostic)).not.to.include('not-json');
      expect(states.get(diagnostic)).not.to.include('unavailable');
      expect([...states.keys()]).to.deep.equal([diagnostic]);
    });
  }
});
