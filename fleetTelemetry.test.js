'use strict';

const { expect } = require('chai');
const {
  FleetTelemetryManager,
  buildFleetTelemetryProxyPayload,
  getTelemetryRawStateUpdate,
  getTelemetryStateUpdates,
  normalizeCableType,
  normalizeChargeState,
  normalizeMqttBrokerUrl,
  parseTelemetryFieldsConfig,
  parseTelemetryFieldsFromAdapterConfig,
  parseTelemetryFieldsGroupedTableConfig,
  parseTelemetryFieldsTableConfig,
  parseTelemetryTopic,
} = require('./lib/fleetTelemetry');
const {
  FleetTelemetryConfigurationManager,
  getVirtualKeyStatus,
  isTelemetryFirmwareSupported,
  normalizeFleetStatusResponse,
} = require('./lib/fleetTelemetryConfig');

describe('Fleet Telemetry helper', () => {
  it('normalizes a bare MQTT host to mqtt://', () => {
    expect(normalizeMqttBrokerUrl('127.0.0.1:1883')).to.equal('mqtt://127.0.0.1:1883');
  });

  it('keeps a fully qualified MQTT URL unchanged', () => {
    expect(normalizeMqttBrokerUrl('mqtts://broker.example.com:8883')).to.equal('mqtts://broker.example.com:8883');
  });

  it('parses metric and connectivity topics', () => {
    expect(parseTelemetryTopic('tesla-telemetry', 'tesla-telemetry/LRW123/v/Soc')).to.deep.equal({
      kind: 'metric',
      vin: 'LRW123',
      fieldName: 'Soc',
    });
    expect(parseTelemetryTopic('tesla-telemetry', 'tesla-telemetry/LRW123/connectivity')).to.deep.equal({
      kind: 'connectivity',
      vin: 'LRW123',
    });
  });

  it('normalizes telemetry enum names to the existing adapter values', () => {
    expect(normalizeChargeState('ChargeStateCharging')).to.equal('Charging');
    expect(normalizeCableType('CableTypeIEC')).to.equal('IEC');
    expect(normalizeCableType('CableTypeUnknown')).to.equal('<invalid>');
  });

  it('maps telemetry metrics into the existing Tesla state tree', () => {
    expect(getTelemetryStateUpdates('VIN123', 'Soc', '57.5')).to.deep.equal([
      { id: 'VIN123.charge_state.battery_level', value: 57.5 },
    ]);

    expect(getTelemetryStateUpdates('VIN123', 'ChargeState', 'ChargeStateCharging')).to.deep.equal([
      { id: 'VIN123.charge_state.telemetry_charge_state', value: 'Charging' },
    ]);

    expect(getTelemetryStateUpdates('VIN123', 'ChargingCableType', 'CableTypeIEC')).to.deep.equal([
      { id: 'VIN123.charge_state.conn_charge_cable', value: 'IEC' },
    ]);

    expect(getTelemetryStateUpdates('VIN123', 'ChargePortDoorOpen', 'true')).to.deep.equal([
      { id: 'VIN123.charge_state.charge_port_door_open', value: true },
    ]);

    expect(getTelemetryStateUpdates('VIN123', 'Location', { latitude: '1.23', longitude: 4.56 })).to.deep.equal([
      { id: 'VIN123.drive_state.latitude', value: 1.23 },
      { id: 'VIN123.drive_state.longitude', value: 4.56 },
    ]);

    expect(getTelemetryStateUpdates('VIN123', 'DetailedChargeState', 'DetailedChargeStateCharging')).to.deep.equal([
      { id: 'VIN123.charge_state.charging_state', value: 'Charging' },
      { id: 'VIN123.charge_state.detailed_charge_state', value: 'Charging' },
    ]);
  });

  it('ignores invalid telemetry datums', () => {
    expect(getTelemetryStateUpdates('VIN123', 'Soc', { invalid: true })).to.deep.equal([]);
  });

  function createTelemetryReceiver(blockedId) {
    const states = new Map();
    const writes = [];
    const topics = [];
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let blocked = false;
    const delayFirst = async (id) => {
      if (id === blockedId && !blocked) {
        blocked = true;
        started.resolve();
        await release.promise;
      }
    };
    const manager = new FleetTelemetryManager({
      setObjectNotExistsAsync: delayFirst,
      getStateAsync: async (id) => states.get(id),
      setStateAsync: async (id, state) => {
        if (id === 'info.telemetryLastMessage') {
          await delayFirst(id);
          topics.push(JSON.parse(state).topic);
          return;
        }
        writes.push({ id, value: state.val });
        states.set(id, state);
      },
    });
    return { manager, states, writes, topics, started, release };
  }

  const currentIds = ['VIN123.charge_state.charge_amps', 'VIN123.charge_state.charger_actual_current'];
  for (const blockedId of ['info.telemetryLastMessage', ...currentIds]) {
    it(`preserves MQTT arrival order for both ChargeAmps states when ${blockedId} is delayed`, async () => {
      const { manager, states, writes, topics, started, release } = createTelemetryReceiver(blockedId);
      for (const id of currentIds) states.set(id, { val: 0 });

      const topic = 'tesla/VIN123/v/ChargeAmps';
      const charging = manager.handleMessage('tesla', topic, Buffer.from('10'));
      await started.promise;
      const stopped = manager.handleMessage('tesla', topic, Buffer.from('0'));
      const other = manager.handleMessage('tesla', 'tesla/VIN456/v/Soc', Buffer.from('56'));
      // Let all unblocked, in-memory operations finish before releasing the first message.
      await new Promise((resolve) => setImmediate(resolve));
      const otherLevel = states.get('VIN456.charge_state.battery_level')?.val;
      release.resolve();
      await Promise.all([charging, stopped, other]);

      expect(otherLevel).to.equal(56);
      for (const id of currentIds) {
        expect(writes.filter((write) => write.id === id).map((write) => write.value)).to.deep.equal([10, 0]);
        expect(states.get(id).val).to.equal(0);
      }
      expect(topics).to.deep.equal([topic, topic, 'tesla/VIN456/v/Soc']);
    });
  }

  it('orders different MQTT alert topics that write the same last_alert state', async () => {
    const id = 'VIN123.telemetry.last_alert';
    const { manager, writes, started, release } = createTelemetryReceiver(id);

    const first = manager.handleMessage('tesla', 'tesla/VIN123/alerts/A/current', Buffer.from('{"value":1}'));
    await started.promise;
    const second = manager.handleMessage('tesla', 'tesla/VIN123/alerts/B/current', Buffer.from('{"value":2}'));
    await new Promise((resolve) => setImmediate(resolve));
    release.resolve();
    await Promise.all([first, second]);

    expect(writes).to.deep.equal([{ id, value: '{"value":1}' }, { id, value: '{"value":2}' }]);
  });

  it('deduplicates adjacent queued MQTT values even if the state cannot be read back', async () => {
    const { manager, states, writes, started, release } = createTelemetryReceiver();
    for (const key of currentIds) states.set(key, { val: 0 });
    const id = 'VIN123.charge_state.charger_actual_current';
    const write = manager.adapter.setStateAsync;
    manager.adapter.setStateAsync = async (key, state) => {
      if (key === id && state.val === 10) {
        started.resolve();
        await release.promise;
      }
      await write(key, state);
    };
    manager.adapter.log = { debug: () => {} };
    let reads = 0;
    manager.adapter.getStateAsync = async (key) => {
      if (key === id && ++reads === 2) throw new Error('state temporarily unavailable');
      return states.get(key);
    };

    const send = (value) => manager.handleMessage('tesla', 'tesla/VIN123/v/ChargeAmps', Buffer.from(value));
    const first = send('10');
    await started.promise;
    const duplicate = send('10');
    release.resolve();
    await Promise.all([first, duplicate]);
    await send('0');

    expect(writes.filter((write) => write.id === id).map((write) => write.value)).to.deep.equal([10, 0]);
  });

  it('retries an identical queued value if the preceding write failed', async () => {
    let attempts = 0;
    const manager = new FleetTelemetryManager({
      getStateAsync: async () => ({ val: 0 }),
      setStateAsync: async () => {
        if (++attempts === 1) throw new Error('write failed');
      },
    });
    const first = manager.setStateIfChanged('VIN123.drive_state.speed', 10);
    const retry = manager.setStateIfChanged('VIN123.drive_state.speed', 10);

    await expect(first).to.be.rejectedWith('write failed');
    expect(await retry).to.equal(true);
    expect(attempts).to.equal(2);
  });

  it('keeps raw, connectivity and error state mappings and skips invalid MQTT metrics', async () => {
    const { manager, writes } = createTelemetryReceiver();
    for (const [suffix, payload] of [
      ['v/InsideTemp', '21.5'],
      ['connectivity', '{"connected":true}'],
      ['errors/stream', '{"code":1}'],
      ['v/Soc', '{"invalid":true}'],
    ]) {
      await manager.handleMessage('tesla', `tesla/VIN123/${suffix}`, Buffer.from(payload));
    }

    expect(writes).to.deep.equal([
      { id: 'VIN123.telemetry.fields.InsideTemp', value: 21.5 },
      { id: 'VIN123.telemetry.connectivity', value: '{"connected":true}' },
      { id: 'VIN123.telemetry.last_error', value: '{"code":1}' },
    ]);
  });

  it('skips unchanged telemetry state writes', async () => {
    const writes = [];
    const adapter = {
      getStateAsync: async () => ({ val: 'Stopped' }),
      setStateAsync: async (id, value, ack) => writes.push({ id, value, ack }),
      log: { debug: () => {} },
    };
    const manager = new FleetTelemetryManager(adapter);

    const changed = await manager.setStateIfChanged('VIN123.charge_state.charging_state', 'Stopped');

    expect(changed).to.equal(false);
    expect(writes).to.deep.equal([]);
  });

  it('deduplicates concurrent telemetry writes for the same value', async () => {
    const writes = [];
    const states = new Map([['VIN123.charge_state.charging_state', { val: 'Charging' }]]);
    const adapter = {
      getStateAsync: async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return states.get(id);
      },
      setStateAsync: async (id, state) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        writes.push({ id, state });
        states.set(id, { val: state.val });
      },
      log: { debug: () => {} },
    };
    const manager = new FleetTelemetryManager(adapter);

    const results = await Promise.all([
      manager.setStateIfChanged('VIN123.charge_state.charging_state', 'Stopped'),
      manager.setStateIfChanged('VIN123.charge_state.charging_state', 'Stopped'),
    ]);

    expect(results.filter(Boolean)).to.have.length(1);
    expect(writes).to.have.length(1);
    expect(writes[0].id).to.equal('VIN123.charge_state.charging_state');
    expect(writes[0].state).to.include({ val: 'Stopped', ack: true });
    expect(writes[0].state.ts).to.be.a('number');
  });

  it('keeps a return to zero while the previous telemetry write is still pending', async () => {
    const id = 'VIN123.charge_state.charger_actual_current';
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writes = [];
    let stored = 0;
    const manager = new FleetTelemetryManager({
      getStateAsync: async () => ({ val: stored }),
      setStateAsync: async (_id, state) => {
        if (state.val === 10) {
          started.resolve();
          await release.promise;
        }
        stored = state.val;
        writes.push(state);
      },
    });

    const charging = manager.setStateIfChanged(id, 10);
    await started.promise;
    const stopped = manager.setStateIfChanged(id, 0);
    const duplicate = manager.setStateIfChanged(id, 0);
    release.resolve();

    expect(await Promise.all([charging, stopped, duplicate])).to.deep.equal([true, true, false]);
    expect(writes.map((state) => state.val)).to.deep.equal([10, 0]);
    expect(writes[1].ts).to.be.greaterThan(writes[0].ts);
    expect(stored).to.equal(0);
  });

  it('keeps other states independent and processes queued updates after a failed write', async () => {
    const id = 'VIN123.drive_state.speed';
    const blocked = Promise.withResolvers();
    const writes = [];
    const manager = new FleetTelemetryManager({
      getStateAsync: async () => null,
      setStateAsync: async (key, state) => {
        if (state.val === 10) {
          await blocked.promise;
        }
        writes.push([key, state.val]);
      },
    });

    const failed = manager.setStateIfChanged(id, 10);
    const next = manager.setStateIfChanged(id, 20);
    await manager.setStateIfChanged('VIN456.drive_state.speed', 30);
    expect(writes).to.deep.equal([['VIN456.drive_state.speed', 30]]);
    blocked.reject(new Error('write failed'));
    await expect(failed).to.be.rejectedWith('write failed');
    expect(await next).to.equal(true);
    expect(writes[1]).to.deep.equal([id, 20]);
  });

  it('uses monotonic timestamps for rapid changed telemetry writes', async () => {
    const originalNow = Date.now;
    const writes = [];
    const states = new Map([['VIN123.charge_state.charger_actual_current', { val: 0 }]]);
    const adapter = {
      getStateAsync: async (id) => states.get(id),
      setStateAsync: async (id, state) => {
        writes.push({ id, state });
        states.set(id, { val: state.val });
      },
      log: { debug: () => {} },
    };
    const manager = new FleetTelemetryManager(adapter);

    Date.now = () => 1779033473482;
    try {
      await manager.setStateIfChanged('VIN123.charge_state.charger_actual_current', 1);
      await manager.setStateIfChanged('VIN123.charge_state.charger_actual_current', 2);
      await manager.setStateIfChanged('VIN123.charge_state.charger_actual_current', 3);
    } finally {
      Date.now = originalNow;
    }

    expect(writes.map((write) => write.state)).to.deep.equal([
      { val: 1, ack: true, ts: 1779033473482 },
      { val: 2, ack: true, ts: 1779033473483 },
      { val: 3, ack: true, ts: 1779033473484 },
    ]);
  });

  it('creates raw states for telemetry fields without an explicit adapter mapping', () => {
    expect(getTelemetryRawStateUpdate('VIN123', 'InsideTemp', 21.5)).to.deep.equal({
      id: 'VIN123.telemetry.fields.InsideTemp',
      value: 21.5,
    });

    expect(getTelemetryRawStateUpdate('VIN123', 'DestinationLocation', { latitude: 1, longitude: 2 })).to.deep.equal({
      id: 'VIN123.telemetry.fields.DestinationLocation',
      value: JSON.stringify({ latitude: 1, longitude: 2 }),
      forcedType: 'json',
    });
  });

  it('builds the proxy payload for fleet_telemetry_config', () => {
    const payload = buildFleetTelemetryProxyPayload(['VIN123'], {
      hostname: 'telemetry.example.com',
      port: 4443,
      ca: '-----BEGIN CERTIFICATE-----',
    });

    expect(payload.vins).to.deep.equal(['VIN123']);
    expect(payload.config.hostname).to.equal('telemetry.example.com');
    expect(payload.config.port).to.equal(4443);
    expect(payload.config.ca).to.equal('-----BEGIN CERTIFICATE-----');
    expect(payload.config.delivery_policy).to.equal('latest');
    expect(payload.config.fields).to.have.property('Soc').that.deep.equals({ interval_seconds: 1, minimum_delta: 1 });
    expect(payload.config.fields).to.have.property('Location').that.deep.equals({ interval_seconds: 10, minimum_delta: 100 });
  });

  it('parses custom telemetry field intervals from JSON', () => {
    const fields = parseTelemetryFieldsConfig(
      JSON.stringify({
        Soc: 300,
        Locked: { interval_seconds: '2' },
        VehicleName: false,
        Location: { interval_seconds: 10, minimum_delta: 25 },
      }),
    );

    expect(fields).to.deep.equal({
      Soc: { interval_seconds: 300, minimum_delta: 1 },
      Locked: { interval_seconds: 2 },
      Location: { interval_seconds: 10, minimum_delta: 25 },
    });
  });

  it('applies default telemetry minimum_delta values when omitted', () => {
    const fields = parseTelemetryFieldsConfig({
      Soc: { interval_seconds: 60 },
      EstBatteryRange: { interval_seconds: 300 },
      DestinationLocation: { interval_seconds: 10 },
      Location: { interval_seconds: 10, minimum_delta: '' },
    });

    expect(fields).to.deep.equal({
      Soc: { interval_seconds: 60, minimum_delta: 1 },
      EstBatteryRange: { interval_seconds: 300, minimum_delta: 1 },
      DestinationLocation: { interval_seconds: 10, minimum_delta: 100 },
      Location: { interval_seconds: 10 },
    });
  });

  it('supports array based telemetry field selection', () => {
    const fields = parseTelemetryFieldsConfig(['Soc', 'Locked', 'UnknownFutureField']);

    expect(fields).to.deep.equal({
      Soc: { interval_seconds: 1, minimum_delta: 1 },
      Locked: { interval_seconds: 1 },
      UnknownFutureField: { interval_seconds: 60 },
    });
  });

  it('parses the jsonConfig telemetry field table', () => {
    const fields = parseTelemetryFieldsTableConfig([
      { enabled: true, field: 'Soc', interval_seconds: 30, minimum_delta: '' },
      { enabled: true, field: 'Location', interval_seconds: 10, minimum_delta: 250 },
      { enabled: false, field: 'Locked', interval_seconds: 1 },
      { enabled: true, field: 'FutureField', interval_seconds: 120 },
    ]);

    expect(fields).to.deep.equal({
      Soc: { interval_seconds: 30, minimum_delta: 1 },
      Location: { interval_seconds: 10, minimum_delta: 250 },
      FutureField: { interval_seconds: 120 },
    });
  });

  it('prefers the jsonConfig table over the legacy telemetry JSON when saved', () => {
    const fields = parseTelemetryFieldsFromAdapterConfig({
      telemetryFieldsJson: JSON.stringify({ Locked: { interval_seconds: 1 } }),
      telemetryFields: [{ enabled: true, field: 'VehicleSpeed', interval_seconds: 15 }],
    });

    expect(fields).to.deep.equal({
      VehicleSpeed: { interval_seconds: 15, minimum_delta: 1 },
    });
  });

  it('parses grouped jsonConfig telemetry field tables', () => {
    const fields = parseTelemetryFieldsGroupedTableConfig({
      telemetryFieldsCharging: [
        { enabled: true, field: 'Soc', interval_seconds: 30, minimum_delta: '' },
        { enabled: false, field: 'ChargeState', interval_seconds: 1 },
      ],
      telemetryFieldsLocation: [
        { enabled: true, field: 'Location', interval_seconds: 10, minimum_delta: 250 },
      ],
    });

    expect(fields).to.deep.equal({
      Soc: { interval_seconds: 30, minimum_delta: 1 },
      Location: { interval_seconds: 10, minimum_delta: 250 },
    });
  });

  it('prefers grouped jsonConfig tables over old table and legacy JSON when saved', () => {
    const fields = parseTelemetryFieldsFromAdapterConfig({
      telemetryFieldsJson: JSON.stringify({ Locked: { interval_seconds: 1 } }),
      telemetryFields: [{ enabled: true, field: 'VehicleSpeed', interval_seconds: 15 }],
      telemetryFieldsCharging: [{ enabled: true, field: 'Soc', interval_seconds: 60 }],
    });

    expect(fields).to.deep.equal({
      Soc: { interval_seconds: 60, minimum_delta: 1 },
    });
  });

  it('rejects invalid telemetry field intervals', () => {
    expect(() => parseTelemetryFieldsConfig({ Soc: 0 })).to.throw(/greater than 0/);
    expect(() => parseTelemetryFieldsConfig({ Soc: { interval_seconds: 60, minimum_delta: 0 } })).to.throw(/minimum_delta greater than 0/);
    expect(() => parseTelemetryFieldsConfig('{')).to.throw(/Invalid telemetry fields JSON/);
  });

  it('normalizes fleet_status variants used by telemetry configuration checks', () => {
    const normalized = normalizeFleetStatusResponse({
      response: {
        vehicle_info: {
          LRWTESTVIN1234567: { firmware_version: '2025.2.6' },
          LRWTESTVIN7654321: { firmware_version: '2024.20.1' },
        },
        key_paired_vins: ['LRWTESTVIN1234567'],
        unpaired_vins: ['LRWTESTVIN7654321'],
      },
    });

    expect(normalized.LRWTESTVIN1234567.key_paired).to.equal(true);
    expect(normalized.LRWTESTVIN7654321.key_paired).to.equal(false);
    expect(isTelemetryFirmwareSupported(normalized.LRWTESTVIN1234567.firmware_version)).to.equal(true);
    expect(isTelemetryFirmwareSupported(normalized.LRWTESTVIN7654321.firmware_version)).to.equal(false);
    expect(getVirtualKeyStatus(normalized.LRWTESTVIN1234567)).to.equal(true);
    expect(getVirtualKeyStatus(normalized.LRWTESTVIN7654321)).to.equal(false);
  });

  it('keeps location-scoped telemetry fields out of config payloads without vehicle_location scope', () => {
    const logMessages = [];
    const manager = new FleetTelemetryConfigurationManager({
      config: {
        telemetryServerHost: 'telemetry.example.com',
        telemetryServerPort: 443,
        telemetryServerCaPem: 'CA',
        telemetryFieldsJson: JSON.stringify({
          Soc: { interval_seconds: 60 },
          Location: { interval_seconds: 10 },
          DestinationLocation: { interval_seconds: 10 },
          Locked: { interval_seconds: 1 },
        }),
      },
      scopes: [],
      log: { info: (message) => logMessages.push(message) },
    });

    const payload = manager.buildConfigPayload(['VIN123']);

    expect(payload.config.fields).to.deep.equal({
      Soc: { interval_seconds: 60, minimum_delta: 1 },
      Locked: { interval_seconds: 1 },
    });
    expect(logMessages[0]).to.include('vehicle_location scope missing');
  });
});
