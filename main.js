'use strict';

const utils = require('@iobroker/adapter-core');
const axios = require('axios').default;
const qs = require('qs');
const { initializeRemote } = require('./lib/schedule');
const Json2iob = require('./lib/json2iob');
const { aggregateEnergy, isExcluded } = require('./lib/energy');
const FleetPollOrder = require('./lib/fleetPolling');
const { loadProtos, TeslaCommandSigner, parseECKeyFromPem } = require('./lib/teslaSign');
const { FleetTelemetryManager } = require('./lib/fleetTelemetry');
const {
  FleetTelemetryConfigurationManager,
  isFleetTelemetryAdminCommand,
} = require('./lib/fleetTelemetryConfig');
const { getChargeHistoryAggregates, removeVehicleTokens } = require('./lib/teslaResponse');
const { getMissingScopesHint, getRefreshRetryDelay, isMissingScopesError } = require('./lib/oauthError');
const {
  buildFleetVehicleCommandPayload,
  buildScheduledDepartureAction,
  getVehicleCommandProtocolRequiredFromProduct,
  isVehicleCommandProtocolUnsupportedError,
} = require('./lib/vehicleCommand');

// Fleet API regional endpoints (like HA const.py:17-18)
const FLEET_API_REGIONS = {
  eu: 'https://fleet-api.prd.eu.vn.cloud.tesla.com',
  na: 'https://fleet-api.prd.na.vn.cloud.tesla.com',
  cn: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn',
};
const FLEET_AUTH_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com';
const REAUTHORIZE = 'Enable "Reset Login/Token Information", save once, then use a new Auth Link and grant offline_access.';

function hasToken(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Vehicle data endpoints to request (like HA coordinator.py:40-47)
const VEHICLE_ENDPOINTS = ['charge_state', 'climate_state', 'drive_state', 'vehicle_state', 'vehicle_config'];

// Keep object creation and input handling in sync. Existing installations may
// still have some on/off controls stored with the old "button" role.
const VEHICLE_BUTTONS = [
  'force_update', 'wake_up', 'honk_horn', 'flash_lights', 'remote_start_drive', 'trigger_homelink',
  'door_unlock', 'door_lock', 'actuate_trunk-rear', 'actuate_trunk-front', 'window_control-vent',
  'window_control-close', 'sun_roof_control-vent', 'sun_roof_control-close', 'charge_port_door_open',
  'charge_port_door_close', 'charge_start', 'charge_stop', 'charge_standard', 'charge_max_range',
  'auto_conditioning_start', 'auto_conditioning_stop', 'media_toggle_playback', 'media_next_track',
  'media_prev_track', 'media_volume_up', 'media_volume_down',
];
const ENERGY_BUTTONS = ['operation-self_consumption', 'operation-backup'];
const VEHICLE_SWITCHES = [
  { command: 'set_sentry_mode' },
  { command: 'set_bioweapon_mode' },
  { command: 'set_preconditioning_max' },
  { command: 'remote_steering_wheel_heater_request' },
  { command: 'remote_auto_seat_climate_request-0', name: 'Auto seat climate front left (requires active climate)' },
  { command: 'remote_auto_seat_climate_request-1', name: 'Auto seat climate front right (requires active climate)' },
];
// Dispatch uses the command before the '-' suffix, even for older state IDs.
const BUTTON_COMMANDS = new Set([...VEHICLE_BUTTONS, ...ENERGY_BUTTONS].map((name) => name.split('-')[0]));
const SWITCH_COMMANDS = new Set(VEHICLE_SWITCHES.map(({ command }) => command.split('-')[0]));

class Teslamotors extends utils.Adapter {
  /**
   * @param {Partial<utils.AdapterOptions>} [options={}]
   */
  constructor(options) {
    super({
      ...options,
      name: 'tesla-motors',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('message', this.onMessage.bind(this));
    this.on('unload', this.onUnload.bind(this));

    this.session = {};
    this.sessionSavePending = false;
    this.grantInProgress = null;
    this.refreshTokenTimeout = null;
    this.tokenExpiry = null;
    this.accessTokenExpiresAt = 0;
    this.fleetGeneration = 0;
    this.pendingSessionSave = null;
    this.fleetStartup = 'discovering';
    this.discoveryAttempts = 0;
    this.discoveryRetry = null;
    this.unloading = false;
    this.wakeDelays = new Map();
    this.updateInterval = null;
    this.sleepTimes = {};
    this.lastStates = {};
    this.lastActive = {};
    this.lastChargeHistory = {};
    this.updateIntervalDrive = {};
    this.drivePollSequence = 0;
    this.lastDrivePoll = new Map();
    this.pendingDriveWrites = new Map();
    this.refreshTimeouts = new Map();
    this.pollOrder = new FleetPollOrder();
    this.idArray = [];

    // Per-energy-site set of URL paths Tesla rejected with 403/missing scopes.
    // Once a path lands here we stop calling it for the lifetime of this
    // session to keep the log clean (e.g. accounts that have an
    // energy_site_id but no Powerwall/wall connector permissions).
    // Cleared on adapter restart so a re-authorized token gets a fresh try.
    this.energyDisabledPaths = {};

    this.json2iob = new Json2iob(this);
    this.commandSigners = {}; // Per-VIN TeslaCommandSigner instances
    this.vehicleCommandProtocolRequired = {}; // Per-VIN command signing requirement

    // Region and scopes derived from JWT (like HA __init__.py:81-84)
    this.region = null;
    this.scopes = [];

    this.requestClient = axios.create();
    this.telemetryManager = null;
    this.telemetryConfigurationManager = new FleetTelemetryConfigurationManager(this);
  }

  /**
   * Returns the Fleet API base URL for the current region.
   */
  getFleetApiBaseUrl() {
    const region = this.region || this.config.fleetApiRegion || 'eu';
    return FLEET_API_REGIONS[region] || FLEET_API_REGIONS.eu;
  }

  fleetStopped() {
    return this.unloading || this.fleetStartup === 'failed';
  }

  canUseFleet(generation = this.fleetGeneration) {
    return !this.fleetStopped() && generation === this.fleetGeneration &&
      hasToken(this.session.access_token) && Date.now() < this.accessTokenExpiresAt;
  }

  /**
   * Bind the current session at dispatch, not before a status check, wake-up
   * or payload lookup. OAuth grants use requestClient directly and may finish
   * persisting a rotated token during unload. Never replay a command here.
   *
   * @param {import('axios').AxiosRequestConfig & {pollId?: string}} config
   * @param {(config: import('axios').AxiosRequestConfig) => Promise<import('axios').AxiosResponse>} [proxy]
   */
  async requestFleet({ pollId, ...config }, proxy) {
    const generation = this.fleetGeneration;
    if (this.pendingSessionSave) await (this.grantInProgress || this.pendingSessionSave);
    if (!this.canUseFleet(generation)) throw new Error('Fleet API session is not available');
    const session = this.session;
    const request = {
      ...config,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...config.headers,
        Authorization: 'Bearer ' + session.access_token,
      },
    };
    if (proxy) return proxy(request);
    try {
      const response = await this.requestClient(request);
      if (pollId && this.canUseFleet(generation)) this.pollOrder.accept(pollId, config.url);
      return response;
    } catch (error) {
      // An old request can finish after a successful renewal.
      if (error?.response?.status === 401 && session === this.session && this.canUseFleet(generation)) {
        if (pollId) {
          this.stopDriveInterval(pollId);
          if (this.pollOrder.reject(pollId, config.url)) {
            this.log.warn(`Repeated Fleet authorization failure for ${pollId}. Pausing scheduled polls for this product for 15 minutes.`);
          }
        }
        this.accessTokenExpiresAt = 0;
        if (hasToken(session.refresh_token)) this.setState('info.connection', false, true);
        this.scheduleTokenRefresh();
      }
      throw error;
    }
  }

  /**
   * Returns true when vehicle telemetry should replace regular vehicle_data polling.
   */
  isTelemetryEnabled() {
    return !!this.config.telemetryEnabled;
  }

  /**
   * Returns true when telemetry mode should run its periodic Fleet API
   * synchronization in addition to MQTT updates.
   *
   * `telemetryFallbackPollEnabled` is kept as a backwards-compatible alias for
   * instances that already stored the earlier setting name.
   *
   * @returns {boolean}
   */
  isTelemetryApiSyncEnabled() {
    const config = /** @type {Record<string, any>} */ (this.config);
    if (config.telemetryApiSyncEnabled !== undefined) {
      return !!config.telemetryApiSyncEnabled;
    }
    return this.config.telemetryFallbackPollEnabled !== false;
  }

  /**
   * Normal update interval in seconds.
   *
   * ioBroker stores native config values as strings in some situations. This
   * helper normalizes the value and treats 0 as an explicit opt-out for
   * scheduled API polling. Positive values below 10 seconds are raised to 10
   * seconds to prevent accidental API floods.
   *
   * @returns {number}
   */
  getNormalUpdateIntervalSeconds() {
    const configuredInterval = Number(this.config.intervalNormal);
    if (!Number.isFinite(configuredInterval)) {
      return 60;
    }
    if (configuredInterval <= 0) {
      return 0;
    }
    return Math.max(10, Math.round(configuredInterval));
  }

  /**
   * Returns true when regular/scheduled API polling is enabled.
   *
   * @returns {boolean}
   */
  isRegularPollingEnabled() {
    return this.getNormalUpdateIntervalSeconds() > 0;
  }

  /**
   * Normalizes an update element path used in the comma-separated exclude list.
   *
   * @param {string} path
   * @returns {string}
   */
  normalizeUpdateElementPath(path) {
    return String(path || '').trim().replace(/^\./, '').toLowerCase();
  }

  /**
   * Parses the comma-separated update exclude list.
   *
   * @returns {string[]}
   */
  getUpdateExcludeList() {
    return String(this.config.excludeElementList || '')
      .split(',')
      .map((entry) => this.normalizeUpdateElementPath(entry))
      .filter(Boolean);
  }

  /**
   * Returns true when a Fleet/API endpoint or update object should be skipped.
   *
   * Supported values include vehicle_data endpoints such as `charge_state`,
   * `climate_state`, `drive_state`, `vehicle_state`, `vehicle_config`,
   * `location_data`, plus dedicated endpoints such as `charge_history`.
   *
   * @param {string} path
   * @returns {boolean}
   */
  isUpdateElementExcluded(path) {
    return this.getUpdateExcludeList().includes(this.normalizeUpdateElementPath(path));
  }

  /**
   * Writes a JSON diagnostic payload to a telemetry info state.
   *
   * @param {string} id
   * @param {Record<string, any>} payload
   */
  async setTelemetryDiagnosticState(id, payload) {
    // Charge history comes from the same Fleet endpoint in both polling modes.
    if (!this.isTelemetryEnabled() && id !== 'info.telemetryLastChargeHistorySync') {
      return;
    }
    await this.setStateAsync(
      id,
      JSON.stringify({
        ...payload,
        updatedAt: new Date().toISOString(),
      }),
      true,
    );
  }





  /**
   * Builds a user-facing error message and appends Tesla/Fleet API details when
   * they are present in an Axios error response.
   *
   * @param {any} error
   * @returns {string}
   */
  extractErrorMessage(error) {
    if (!error) {
      return 'Unknown error';
    }

    let message = error.message || String(error);
    const responseData = error.response && error.response.data;
    const responseError =
      (responseData && responseData.error) ||
      (responseData && responseData.error_description) ||
      (responseData && responseData.response && responseData.response.reason);

    if (responseError && !message.includes(responseError)) {
      message += `: ${responseError}`;
    }

    if (isMissingScopesError(error)) {
      message += ` (${getMissingScopesHint()})`;
    }

    return message;
  }

  /**
   * Logs a user-facing hint when a Fleet API request fails because the current
   * OAuth token was authorized before all required scopes were enabled.
   *
   * @param {any} error
   * @param {string} context
   * @returns {boolean}
   */
  logMissingScopesHint(error, context) {
    if (!isMissingScopesError(error)) {
      return false;
    }

    this.log.error(`${context}: ${getMissingScopesHint()}`);
    return true;
  }


  /**
   * Decode JWT token without signature verification (like HA __init__.py:81).
   * Extracts region (ou_code) and scopes (scp).
   */
  parseJwtToken(token) {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return;
      const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf-8'));

      // Region from JWT (like HA __init__.py:83)
      if (payload.ou_code) {
        const regionCode = payload.ou_code.toLowerCase();
        if (FLEET_API_REGIONS[regionCode]) {
          this.region = regionCode;
          this.log.info('Region from JWT: ' + regionCode);
        }
      }

      // Scopes from JWT (like HA __init__.py:82)
      if (payload.scp) {
        this.scopes = payload.scp;
      }
    } catch {
      this.log.warn('Failed to parse JWT token');
    }
  }

  async saveSession() {
    try {
      const state = Object.keys(this.session).length ? JSON.stringify(this.session) : '';
      await this.setStateAsync('info.fleetSession', state, true);
      this.sessionSavePending = false;
      return true;
    } catch {
      this.log.error('Failed to save Fleet session');
      this.sessionSavePending = true;
      return false;
    }
  }

  /**
   * Runs one-shot migrations on adapter startup. Each migration writes a
   * marker into `info.migrations` (JSON map) so it never executes twice.
   *
   * Keep the original `dropChargeHistory_v1` marker, but remove only Tesla's
   * chart data. The API may not return the existing aggregates again.
   */
  async runOneShotMigrations() {
    await this.setObjectNotExistsAsync('info.migrations', {
      type: 'state',
      common: { name: 'Completed one-shot migrations (JSON map)', type: 'string', role: 'json', read: true, write: false, def: '{}' },
      native: {},
    });
    let done = {};
    try {
      const cur = await this.getStateAsync('info.migrations');
      if (cur?.val != null) {
        const parsed = typeof cur.val === 'string' ? JSON.parse(cur.val) : null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected a JSON map');
        }
        done = parsed;
      }
    } catch (/** @type {any} */ e) {
      this.log.warn('info.migrations state unreadable, skipping migrations until the next start: ' + e.message);
      return;
    }

    if (!done.dropChargeHistory_v1) {
      try {
        const objects = await this.getAdapterObjectsAsync();
        const graphs = new Set();
        const prefix = `${this.namespace}.`;
        for (const id of Object.keys(objects)) {
          const path = id.startsWith(prefix) ? id.slice(prefix.length) : id;
          const graph = /^[^.]+\.charge_history\.charging_history_graph(?=\.|$)/.exec(path);
          if (graph) graphs.add(graph[0]);
        }
        for (const graph of graphs) {
          await this.delObjectAsync(graph, { recursive: true });
        }
        this.log.info(`Migration dropChargeHistory_v1: removed ${graphs.size} charge history graphs`);
        done.dropChargeHistory_v1 = { ts: new Date().toISOString(), removed: graphs.size };
        await this.setStateAsync('info.migrations', JSON.stringify(done), true);
      } catch (/** @type {any} */ e) {
        this.log.warn('Migration dropChargeHistory_v1 failed (will retry next start): ' + e.message);
      }
    }
  }

  async onReady() {
    this.setState('info.connection', false, true);
    await this.telemetryConfigurationManager.createInfoStates();
    await this.telemetryConfigurationManager.resetInfoStates();
    await this.runOneShotMigrations();

    // Load protobuf definitions for command signing
    try {
      await loadProtos();
      this.log.debug('Protobuf definitions loaded');
    } catch (/** @type {any} */ e) {
      this.log.error('Failed to load protobuf definitions: ' + e.message);
    }

    const adapterConfigId = 'system.adapter.' + this.name + '.' + this.instance;

    // Create state for fleet session storage (avoids adapter restart on save)
    await this.setObjectNotExistsAsync('info.fleetSession', {
      type: 'state',
      common: { name: 'Fleet API Session', type: 'string', role: 'json', read: true, write: false },
      native: {},
    });

    if (this.config.reset) {
      const obj = await this.getForeignObjectAsync(adapterConfigId);
      if (obj) {
        obj.native.reset = false;
        obj.native.codeUrl = '';
        obj.native.fleetSession = {};
        await this.setForeignObjectAsync(adapterConfigId, obj);
        await this.setStateAsync('info.fleetSession', '', true);
        this.log.info('Login Token resetted');
        this.terminate();
      }
      return;
    }

    if (await this.startSession(adapterConfigId)) await this.initializeFleet();
  }

  // A token may expire during startup, or /products may reject it. Resume
  // discovery once after renewal, before subscribing or installing intervals.
  async initializeFleet() {
    // Bind discovery to the durable session, not to the generation that may
    // expire while a proactive renewal is still being stored.
    const renewal = this.grantInProgress || this.pendingSessionSave;
    if (renewal) await renewal;
    if (this.fleetStopped()) return;
    // A discovery timer can fire during OAuth backoff. Preserve the pending
    // renewal and count only attempts that actually reach discovery.
    if (!this.canUseFleet()) {
      this.fleetStartup = 'waitingForToken';
      return;
    }
    this.fleetStartup = 'discovering';
    this.discoveryAttempts++;
    const generation = this.fleetGeneration;
    let failure;
    this.log.info('Receive device list');
    try {
      await this.getDeviceList({ throwOnError: true });
    } catch (error) {
      failure = error;
    }
    // A previous token can return 401 while its replacement is still being
    // persisted. Wait before deciding whether the one retry can be dispatched.
    if (this.pendingSessionSave) await (this.grantInProgress || this.pendingSessionSave);
    if (this.fleetStopped()) return;
    if (failure || !this.canUseFleet(generation)) {
      this.setState('info.connection', false, true);
      const delay = failure && failure.response?.status !== 401 && this.canUseFleet(generation)
        ? getRefreshRetryDelay(failure) : undefined;
      if (this.discoveryAttempts >= 2 || delay === 0) {
        // A concurrent grant may still finish saving a rotated refresh token,
        // but must not reconnect or install new timers after terminal failure.
        this.fleetStartup = 'failed';
        this.clearTokenTimers();
        this.log.error('Fleet discovery failed. Check permissions and connectivity, then restart the adapter.');
      } else if (delay) {
        this.discoveryRetry = this.setTimeout(() => {
          this.discoveryRetry = null;
          return this.initializeFleet();
        }, delay);
      } else if (this.canUseFleet()) {
        // The rejected request used the previous token. No new grant needed.
        await this.initializeFleet();
      } else {
        this.fleetStartup = 'waitingForToken';
      }
      return;
    }

    this.fleetStartup = 'ready';
    this.setState('info.connection', true, true);
    this.subscribeStates('*');
    if (this.isTelemetryEnabled()) {
      this.telemetryManager = new FleetTelemetryManager(this);
      await this.telemetryManager.start();
      if (this.unloading) return;
      try {
        await this.telemetryConfigurationManager.refreshConfigurationStates();
      } catch (error) {
        if (this.canUseFleet(generation)) {
          this.log.warn('Could not refresh Fleet Telemetry configuration state: ' + error.message);
          await this.setStateAsync('info.telemetryLastError', error.message, true);
        }
      }
    }

    if (this.fleetStopped() || !hasToken(this.session.access_token)) return;
    const normalUpdateInterval = this.getNormalUpdateIntervalSeconds();
    if (normalUpdateInterval > 0) {
      this.log.info('Device list received, ' + this.idArray.length + ' devices found. Starting first update (forceUpdate=true)');
      await this.updateDevices(true);
      // A renewable 401 pauses requests, but still needs the regular
      // interval to resume polling after the scheduled refresh.
      if (this.fleetStopped() || !hasToken(this.session.access_token)) return;
      this.updateInterval = this.setInterval(async () => {
        await this.updateDevices();
      }, normalUpdateInterval * 1000);
      this.log.info('Update interval set to ' + normalUpdateInterval + 's');
    } else {
      this.log.info('Device list received, ' + this.idArray.length + ' devices found. Regular update polling is disabled (intervalNormal=0)');
    }
    if (this.isTelemetryEnabled()) {
      this.log.info('Telemetry mode enabled, skip dedicated location polling');
    } else if (normalUpdateInterval === 0) {
      this.log.info('Location interval skipped because regular update polling is disabled (intervalNormal=0)');
    } else if (this.config.locationInterval > 10 && this.config.locationInterval < normalUpdateInterval) {
      this.updateDevices(false, true);
      this.locationInterval = this.setInterval(async () => {
        await this.updateDevices(false, true);
      }, this.config.locationInterval * 1000);
      this.log.info('Location interval set to ' + this.config.locationInterval + 's (faster than normal interval)');
    } else if (this.config.locationInterval >= normalUpdateInterval) {
      this.log.info('Location interval (' + this.config.locationInterval + 's) >= normal interval (' + normalUpdateInterval + 's), location_data included in normal poll');
    } else {
      this.log.info('Location interval is less than 10s. Skip location update');
    }
  }

  /**
   * Choose exactly one grant. Older versions could write "{}" on unload,
   * even before the user had supplied the first Code URL.
   *
   * @param {string} adapterConfigId
   */
  async startSession(adapterConfigId) {
    const state = await this.getStateAsync('info.fleetSession');
    if (state?.val) {
      try {
        const saved = JSON.parse(String(state.val));
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid Fleet session');
        this.session = saved;
      } catch {
        this.log.error('Cannot read the stored Fleet session. ' + REAUTHORIZE);
        return false;
      }
    } else {
      const obj = await this.getForeignObjectAsync(adapterConfigId);
      if (hasToken(obj?.native.fleetSession?.refresh_token)) {
        this.session = obj.native.fleetSession;
        if (!(await this.saveSession())) return false;
        this.log.info('Fleet session migrated from native config');
      }
    }

    if (hasToken(this.session.refresh_token)) {
      return this.refreshToken(true);
    }
    return this.login();
  }

  /**
   * Fleet API OAuth login (no PKCE, uses client_id + client_secret).
   */
  async login() {
    if (this.unloading) return false;
    if (Object.keys(this.session).length) {
      this.log.error('No usable Fleet refresh token. ' + REAUTHORIZE);
      return false;
    }
    if (!hasToken(this.config.codeUrl)) {
      this.log.info('Waiting for codeURL please visit instance settings and copy url after login');
      return false;
    }
    if (!this.config.clientId || !this.config.clientSecret) {
      this.log.error('clientId and clientSecret are required for Fleet API login');
      return false;
    }

    const code = qs.parse(this.config.codeUrl.split('?')[1]).code;
    if (!hasToken(code)) {
      this.log.error('Invalid Code URL. Generate a new Auth Link and copy the complete callback URL.');
      return false;
    }
    return this.runTokenGrant(() => this.exchangeCode(code));
  }

  async exchangeCode(code) {
    // The provider may consume the code even if the response never reaches
    // us. Persist a non-secret marker before sending it, also across restarts.
    this.session = { reauthorizationRequired: true };
    const reserved = await this.saveSession();
    if (!reserved || this.unloading) {
      // No request was sent. Undo a completed reservation, and never retry
      // a failed reservation as a pending session write during unload.
      this.session = {};
      this.sessionSavePending = false;
      if (reserved) await this.saveSession();
      return false;
    }

    let data;
    try {
      data = await this.requestToken({
        grant_type: 'authorization_code',
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code,
        audience: this.getFleetApiBaseUrl(),
        redirect_uri: 'https://auth.tesla.com/void/callback',
      });
    } catch (error) {
      if (!this.logMissingScopesHint(error, 'Fleet API login failed')) {
        this.log.error('Fleet API login failed. ' + REAUTHORIZE);
      }
      return false;
    }
    this.log.info('Login successful');
    return this.acceptSession(data);
  }

  async requestToken(grant) {
    const { data } = await this.requestClient({
      method: 'post',
      url: FLEET_AUTH_URL + '/oauth2/v3/token',
      timeout: 30000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: qs.stringify(grant),
    });
    if (!hasToken(data?.access_token)) throw new Error('Missing Fleet access token');
    return data;
  }

  async acceptSession(session) {
    const lifetime = Number(session.expires_in);
    const knownLifetime = Number.isFinite(lifetime) && lifetime > 0;
    const issuedAt = Date.now();
    this.session = session;
    // Work arriving during a seamless rotation waits at the dispatch boundary.
    // A real gap, however, must invalidate pre-expiry checks and commands.
    // Retry storage, not the grant: the provider may already have rotated the
    // refresh token. Keep dispatch blocked until the replacement is durable.
    this.pendingSessionSave = this.saveSession().then(saved => saved || this.saveSession());
    const saved = await this.pendingSessionSave;
    this.pendingSessionSave = null;
    if (this.fleetStopped()) return false;
    if (!saved) {
      this.fleetStartup = 'failed';
      this.accessTokenExpiresAt = 0;
      this.clearTokenTimers();
      this.stopFleetPolling();
      this.setState('info.connection', false, true);
      this.log.error('Fleet access paused: session storage failed. Check ioBroker state storage and restart the adapter.');
      return false;
    }
    if (Date.now() >= this.accessTokenExpiresAt) this.fleetGeneration++;
    // Keep an absolute deadline even if proactive renewal fails and its
    // retry is scheduled beyond the remaining lifetime of the old token.
    this.accessTokenExpiresAt = issuedAt + (knownLifetime ? lifetime : 3000) * 1000;
    const renewable = hasToken(session.refresh_token);
    if (!renewable && !this.canUseFleet()) {
      this.expireAccessToken();
      return false;
    }
    this.parseJwtToken(session.access_token);
    this.setState('info.connection', this.fleetStartup === 'ready' && this.canUseFleet(), true);
    if (!renewable) {
      this.log.warn('Tesla did not return a refresh token. Automatic renewal is disabled. ' + REAUTHORIZE);
    }
    // An access-only session expires even if polling is disabled and no 401 arrives.
    const seconds = renewable && knownLifetime ? Math.max(10, lifetime / 2, lifetime - 200) : 3000;
    const next = renewable ? issuedAt + seconds * 1000 : this.accessTokenExpiresAt;
    this.tokenExpiry = this.setTimeout(() => {
      this.tokenExpiry = null;
      if (renewable) this.refreshToken();
      else this.expireAccessToken();
    }, Math.min(2147483647, Math.max(0, next - Date.now())));
    return true;
  }

  /**
   * Load device list via Fleet API /products endpoint (like HA __init__.py:109).
   * Returns vehicles (by VIN) and energy sites (by energy_site_id).
   *
   * @param {{ throwOnError?: boolean }} [options]
   */
  async getDeviceList(options = {}) {
    const generation = this.fleetGeneration;
    const checkDiscovery = () => {
      if (!this.canUseFleet(generation)) throw new Error('Fleet session ended during discovery');
    };
    await this.requestFleet({
      method: 'get',
      url: this.getFleetApiBaseUrl() + '/api/1/products',
    })
      .then(async (res) => {
        checkDiscovery();
        if (!Array.isArray(res.data?.response)) throw new Error('Invalid Fleet products response');
        removeVehicleTokens(res.data && res.data.response);
        this.log.debug(JSON.stringify(res.data));

        // The ioBroker state root is the identity for commands, polling and
        // parsing. Two energy devices can share (or omit) the numeric API ID.
        // Reject both sides of a collision before making either controllable.
        const byId = new Map();
        for (const device of res.data.response) {
          const raw = device?.vin || device?.id_s || device?.id;
          if (!(typeof raw === 'string' && raw.trim()) && !Number.isSafeInteger(raw)) {
            this.log.warn('Ignoring product without a reliable identifier');
            continue;
          }
          const id = String(raw);
          byId.set(id, byId.has(id) ? null : device);
        }
        const products = [];
        this.log.info(`Found ${res.data.response.length} devices`);
        for (const [id, device] of byId) {
          checkDiscovery();
          if (!device) {
            this.log.warn('Ignoring duplicate device identifier ' + id);
            continue;
          }
          if (isExcluded(this.config.excludeDeviceList, id)) {
            this.log.info('Skip device ' + id);
            continue;
          }
          this.log.info(`Found device ${id} from type ${device.vehicle_id ? 'vehicle' : device.resource_type}`);

          // Remove cached_data to save memory (like HA __init__.py:133)
          delete device.cached_data;

          if (device.vehicle_id) {
            // Fleet API uses VIN directly as identifier
            const vehicleCommandProtocolRequired = getVehicleCommandProtocolRequiredFromProduct(device);
            if (vehicleCommandProtocolRequired !== undefined) {
              this.vehicleCommandProtocolRequired[id] = vehicleCommandProtocolRequired;
            }
            products.push({
              id: id,
              type: 'vehicle',
              vehicle_id: device.vehicle_id,
              vin: id,
              signing: vehicleCommandProtocolRequired === true,
              vehicleCommandProtocolRequired,
            });

            // Initialize command signer for this vehicle
            if (this.config.privateKey) {
              try {
                const keys = parseECKeyFromPem(this.config.privateKey);
                this.log.debug(`Parsed EC key: privateKey=${keys.privateKey.length}B, publicKey=${keys.publicKey.length}B (${keys.publicKey.toString('hex').substring(0, 10)}...)`);
                const self = this;
                this.commandSigners[id] = new TeslaCommandSigner({
                  vin: id,
                  privateKey: keys.privateKey,
                  publicKey: keys.publicKey,
                  sendSignedCommand: async (vin, buffer) => {
                    const generation = self.fleetGeneration;
                    const b64 = buffer.toString('base64');
                    self.log.debug('[SignedCmd] POST /signed_command for ' + vin + ', payload size=' + buffer.length + 'B, base64 length=' + b64.length);
                    self.log.debug('[SignedCmd] routable_message: ' + b64);
                    try {
                      const url = self.getFleetApiBaseUrl() + '/api/1/vehicles/' + vin + '/signed_command';
                      self.log.debug('[SignedCmd] URL: ' + url);
                      const res = await self.requestFleet({
                        method: 'post',
                        url: url,
                        data: { routable_message: b64 },
                      });
                      if (!self.canUseFleet(generation)) throw new Error('Fleet session ended during signed command');
                      self.log.debug('[SignedCmd] Response status: ' + res.status);
                      self.log.debug('[SignedCmd] Response data: ' + JSON.stringify(res.data));
                      if (!res.data || !res.data.response) throw new Error('Invalid signed_command response: ' + JSON.stringify(res.data));
                      const respBuf = Buffer.from(res.data.response, 'base64');
                      self.log.debug('[SignedCmd] Decoded response size: ' + respBuf.length + 'B');
                      return respBuf;
                    } catch (/** @type {any} */ e) {
                      if (e.response) {
                        self.log.error('signed_command HTTP ' + e.response.status + ': ' + JSON.stringify(e.response.data));
                      }
                      throw e;
                    }
                  },
                  log: self.log,
                });
                this.log.info(`Command signer initialized for ${id} (signing=${device.command_signing === 'required'})`);
              } catch (/** @type {any} */ e) {
                this.log.warn(`Failed to init command signer for ${id}: ${e.message}`);
              }
            } else {
              this.log.info(`No private key configured - vehicle commands requiring signing will not work for ${id}`);
            }
          } else {
            const site = device.energy_site_id;
            if (!(typeof site === 'string' && /^[1-9]\d*$/.test(site)) && !(Number.isSafeInteger(site) && site > 0)) {
              this.log.warn('No reliable energy_site_id found for device ' + id);
              continue;
            }
            products.push({
              id,
              type: device.resource_type || 'unknown',
              energy_site_id: device.energy_site_id,
            });
          }
          await this.setObjectNotExistsAsync(id, {
            type: 'device',
            common: {
              name: device.display_name || device.site_name || device.resource_type,
            },
            native: {},
          });

          checkDiscovery();
          await this.json2iob.parse(id, device);
          checkDiscovery();

          await this.setObjectNotExistsAsync(id + '.remote', {
            type: 'channel',
            common: {
              name: 'Remote Controls',
            },
            native: {},
          });

          /** @type {Array<{command: string, name?: string, type?: string, role?: string}>} */
          let remoteArray = [
            ...VEHICLE_BUTTONS.map((command) => ({ command })),
            ...VEHICLE_SWITCHES.map((remote) => ({ ...remote, role: 'switch' })),
            { command: 'set_charge_limit', type: 'number', role: 'level' },
            { command: 'set_temps-driver_temp', type: 'number', role: 'level' },
            { command: 'set_temps-passenger_temp', type: 'number', role: 'level' },
            {
              command: 'set_scheduled_charging',
              name: 'Number of minutes from midnight in intervals of 15',
              type: 'string',
              role: 'json',
            },
            { command: 'set_scheduled_departure', name: 'Change default json to modify', type: 'string', role: 'json' },
            { command: 'set_charging_amps-charging_amps', type: 'number', role: 'level' },
            { command: 'remote_seat_heater_request-0', type: 'number', role: 'level' },
            { command: 'remote_seat_heater_request-1', type: 'number', role: 'level' },
            { command: 'remote_seat_heater_request-2', type: 'number', role: 'level' },
            { command: 'remote_seat_heater_request-3', type: 'number', role: 'level' },
            { command: 'remote_seat_heater_request-4', type: 'number', role: 'level' },
            { command: 'remote_seat_heater_request-5', type: 'number', role: 'level' },
            { command: 'schedule_software_update-offset_sec', type: 'number', role: 'level' },
            { command: 'share', type: 'string', role: 'text' },
          ];
          if (!device.vehicle_id) {
            remoteArray = [
              { command: 'backup-backup_reserve_percent', type: 'number', role: 'level' },
              ...ENERGY_BUTTONS.map((command) => ({ command })),
              {
                command: 'off_grid_vehicle_charging_reserve-off_grid_vehicle_charging_reserve_percent',
                type: 'number',
                role: 'level',
              },
            ];
          }
          for (const remote of remoteArray) {
            checkDiscovery();
            await initializeRemote(this, id + '.remote.' + remote.command, remote);
          }
          checkDiscovery();
          this.delObjectAsync(
            this.name + '.' + this.instance + '.' + id + '.remote.set_scheduled_charging-scheduled_charging',
          );
          this.delObjectAsync(
            this.name + '.' + this.instance + '.' + id + '.remote.set_scheduled_departure-scheduled_departure',
          );
          // Clean up the legacy token object once, but never recreate it from
          // the current Fleet API response. Otherwise js-controller reports
          // "State ...tokens has no existing object" on later updates.
          await this.delObjectAsync(id + '.tokens', { recursive: true }).catch(() => {});
        }
        checkDiscovery();
        this.idArray = products;
      })
      .catch(async (error) => {
        if (error?.response?.status === 401 || !this.canUseFleet(generation)) {
          if (options.throwOnError) throw error;
          return;
        }
        if (error.response && error.response.status === 412) {
          this.log.info('Partner account not registered. Registering automatically...');
          const registered = await this.registerPartnerAccount();
          if (registered && this.canUseFleet(generation)) {
            this.log.info('Partner registration successful. Retrying device list...');
            return this.getDeviceList(options);
          }
        }
        // 421 = wrong region, extract correct region from error and retry
        if (error.response && error.response.status === 421) {
          const errorMsg = error.response.data && error.response.data.error || '';
          const match = errorMsg.match(/fleet-api\.prd\.(\w+)\./);
          if (match && match[1] && FLEET_API_REGIONS[match[1]] && match[1] !== this.region) {
            this.log.info(`Region mismatch: switching from ${this.region} to ${match[1]}`);
            this.region = match[1];
            return this.getDeviceList(options);
          }
        }
        const status = error.response?.status;
        this.log.error('Fleet discovery failed' + (Number.isInteger(status) ? ` (HTTP ${status})` : ''));
        if (options.throwOnError) {
          throw error;
        }
      });
  }

  /**
   * Register partner account in all regions (like HA config_flow.py).
   * Tesla requires this before /products can be called.
   */
  async registerPartnerAccount() {
    const generation = this.fleetGeneration;
    if (!this.config.clientId || !this.config.clientSecret || !this.config.fleetkeyDomain) {
      this.log.error('clientId, clientSecret and fleetkeyDomain are required for partner registration');
      return false;
    }
    let anySuccess = false;
    for (const [region, baseUrl] of Object.entries(FLEET_API_REGIONS)) {
      if (!this.canUseFleet(generation)) return false;
      if (region === 'cn') continue;
      try {
        this.log.info(`Partner registration ${region}: requesting client_credentials token...`);
        const tokenRes = await this.requestClient({
          method: 'post',
          url: FLEET_AUTH_URL + '/oauth2/v3/token',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          data: qs.stringify({
            grant_type: 'client_credentials',
            client_id: this.config.clientId,
            client_secret: this.config.clientSecret,
            scope: 'openid vehicle_device_data vehicle_cmds vehicle_charging_cmds energy_device_data energy_cmds',
            audience: baseUrl,
          }),
        });
        if (!this.canUseFleet(generation)) return false;
        const partnerToken = tokenRes.data.access_token;
        this.log.info(`Partner registration ${region}: token obtained, registering domain ${this.config.fleetkeyDomain}...`);

        const regRes = await this.requestClient({
          method: 'post',
          url: baseUrl + '/api/1/partner_accounts',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + partnerToken,
          },
          data: { domain: this.config.fleetkeyDomain },
        });
        this.log.info(`Partner registered in ${region}: ${JSON.stringify(regRes.data)}`);
        anySuccess = true;
      } catch (/** @type {any} */ error) {
        this.log.warn(`Partner registration failed for ${region}: ${error.message}`);
        if (error.response) {
          this.log.warn(`Partner registration ${region} response ${error.response.status}: ${JSON.stringify(error.response.data)}`);
        }
      }
    }
    return anySuccess;
  }












  /**
   * Update all devices or a single remote command target via Fleet API.
   * Vehicles: Free state check before expensive vehicle_data call (like HA coordinator.py:101-107).
   * Energy Sites: live_status, site_info, calendar_history (like HA coordinator.py:175-181).
   */
  async updateDevices(forceUpdate, location = false, target) {
    const generation = this.fleetGeneration;
    if (!this.canUseFleet()) return;
    const products = this.pollOrder.select(this.idArray, target);
    this.log.debug('updateDevices start (forceUpdate=' + forceUpdate + ', location=' + location + ', devices=' + products.length + ')');
    const fleetBase = this.getFleetApiBaseUrl();

    const energySiteArray = [
      { path: '', url: fleetBase + '/api/1/energy_sites/{energy_site_id}/site_info' },
      {
        path: '.live_status',
        url: fleetBase + '/api/1/energy_sites/{energy_site_id}/live_status',
      },
      {
        path: '.backup_history',
        url: fleetBase + '/api/1/energy_sites/{energy_site_id}/calendar_history?kind=backup&period=day&time_zone=Europe%2FBerlin',
      },
      {
        path: '.energy_history',
        url: fleetBase + '/api/1/energy_sites/{energy_site_id}/calendar_history?kind=energy&period=day&time_zone=Europe%2FBerlin',
      },
      {
        path: '.self_consumption_history',
        url:
          fleetBase + '/api/1/energy_sites/{energy_site_id}/calendar_history?kind=self_consumption&period=day&start_date=2016-01-01T00%3A00%3A00%2B01%3A00&time_zone=Europe%2FBerlin&end_date=' +
          this.getDate(),
      },
      {
        path: '.self_consumption_history_lifetime',
        url:
          fleetBase + '/api/1/energy_sites/{energy_site_id}/calendar_history?kind=self_consumption&period=lifetime&time_zone=Europe%2FBerlin&end_date=' +
          this.getDate(),
      },
      {
        path: '.energy_history_lifetime',
        url:
          fleetBase + '/api/1/energy_sites/{energy_site_id}/calendar_history?kind=energy&time_zone=Europe%2FBerlin&period=lifetime&end_date=' +
          this.getDate(),
      },
    ];
    const wallboxArray = [
      { path: '', url: fleetBase + '/api/1/energy_sites/{energy_site_id}/site_info' },
      {
        path: '.live_status',
        url: fleetBase + '/api/1/energy_sites/{energy_site_id}/live_status',
      },
      {
        path: '.telemetry_history',
        url:
          fleetBase + '/api/1/energy_sites/{energy_site_id}/telemetry_history?period=month&time_zone=Europe%2FBerlin&kind=charge&start_date=2016-01-01T00%3A00%3A00%2B01%3A00&end_date=' +
          this.getDate(),
      },
    ];

    for (const product of products) {
      if (!this.canUseFleet(generation)) return;
      try {
        if (product.type === 'vehicle') {
          if (this.isTelemetryEnabled()) {
            await this.updateTelemetryVehicle(product, forceUpdate, location);
          } else {
            await this.updateVehicle(product, forceUpdate, location);
          }
        } else if (!location) {
          const currentArray = product.type === 'wall_connector' ? wallboxArray : energySiteArray;
          await this.updateEnergyDevice(product, currentArray);
        }
      } catch (/** @type {any} */ e) {
        this.log.error('Update failed for ' + (product.vin || product.id) + ': ' + e.message);
      }
    }
  }

  /**
   * Telemetry mode keeps MQTT as the primary live data source. The regular
   * periodic Fleet API sync still polls the non-live data on the configured
   * normal update interval, unless API sync is disabled or the interval is set
   * to 0.
   *
   * @param {{ vin: string }} product
   * @param {boolean} forceUpdate
   * @param {boolean} location
   */
  async updateTelemetryVehicle(product, forceUpdate = false, location = false) {
    const generation = this.fleetGeneration;
    const vin = product.vin;

    if (location) {
      return;
    }

    if (!this.isTelemetryApiSyncEnabled()) {
      await this.setTelemetryDiagnosticState('info.telemetryLastApiSync', {
        vin,
        status: 'skipped',
        reason: 'api_sync_disabled',
      });
      return;
    }

    const normalUpdateInterval = this.getNormalUpdateIntervalSeconds();
    if (normalUpdateInterval <= 0) {
      await this.setTelemetryDiagnosticState('info.telemetryLastApiSync', {
        vin,
        status: 'skipped',
        reason: 'intervalNormal=0',
      });
      return;
    }

    await this.setTelemetryDiagnosticState('info.telemetryLastApiSync', {
      vin,
      status: 'started',
      interval_seconds: normalUpdateInterval,
      forceUpdate: !!forceUpdate,
    });

    // In telemetry mode the periodic API sync must not wake a sleeping vehicle just
    // because the adapter was restarted. The explicit `wakeup` setting remains
    // honored inside updateVehicle when a user really wants that behavior.
    if (!this.canUseFleet(generation)) return;
    await this.updateVehicle(product, false, false, { telemetryApiSync: true, adapterForceUpdate: !!forceUpdate });
    if (!this.canUseFleet(generation)) return;

    // charge_history is not part of vehicle_data and does not require the car
    // to be online. Run it independently so it keeps updating even when
    // vehicle_data was skipped because the car is asleep/offline.
    await this.updateVehicleChargeHistory(vin);
    if (!this.canUseFleet(generation)) return;

    await this.setTelemetryDiagnosticState('info.telemetryLastApiSync', {
      vin,
      status: 'completed',
      interval_seconds: normalUpdateInterval,
      forceUpdate: !!forceUpdate,
    });
  }

  /**
   * Charge history is still retrieved via the Fleet API because Fleet Telemetry
   * does not provide a compatible replacement for that endpoint.
   *
   * @param {string} vin
   */
  async updateVehicleChargeHistory(vin) {
    const generation = this.fleetGeneration;
    if (!this.canUseFleet()) return;
    if (this.isUpdateElementExcluded('charge_history')) {
      await this.setTelemetryDiagnosticState('info.telemetryLastChargeHistorySync', {
        vin,
        endpoint: 'charge_history',
        status: 'skipped',
        reason: 'excluded',
      });
      return;
    }

    const diff = 60 * 60 * 1000;
    const lastChargeHistory = this.lastChargeHistory[vin] || 0;
    if (lastChargeHistory && Date.now() - lastChargeHistory <= diff) {
      await this.setTelemetryDiagnosticState('info.telemetryLastChargeHistorySync', {
        vin,
        endpoint: 'charge_history',
        status: 'skipped',
        reason: 'rate_limited',
        nextAfter: new Date(lastChargeHistory + diff).toISOString(),
      });
      return;
    }

    this.lastChargeHistory[vin] = Date.now();
    try {
      const url = this.getFleetApiBaseUrl() + '/api/1/vehicles/' + vin + '/charge_history';
      const res = await this.requestFleet({ method: 'post', url, pollId: vin });
      if (!this.canUseFleet(generation)) return;
      if (res.data?.error) throw new Error('Fleet returned a charge history error');
      const data = getChargeHistoryAggregates(res.data?.response);
      if (data) {
        await this.json2iob.parse(vin + '.charge_history', data, {
          preferedArrayName: 'title',
          forceIndex: true,
          throwOnError: true,
        });
      } else {
        this.log.debug(`Charge history returned no aggregate data for ${vin}`);
      }
      if (!this.canUseFleet(generation)) return;
      await this.setTelemetryDiagnosticState('info.telemetryLastChargeHistorySync', {
        vin,
        endpoint: 'charge_history',
        status: data ? 'success' : 'empty',
      });
    } catch (/** @type {any} */ error) {
      if (!this.canUseFleet(generation)) return;
      await this.setTelemetryDiagnosticState('info.telemetryLastChargeHistorySync', {
        vin,
        endpoint: 'charge_history',
        status: 'failed',
        error: error.response ? error.response.status : error.message,
      });
      this.log.debug('Charge history failed for ' + vin + ': ' + (error.response ? error.response.status : error.message));
    }
  }

  /**
   * Update a single vehicle via Fleet API.
   * Uses free API call to check state before expensive vehicle_data (like HA coordinator.py:101-107).
   */
  async updateVehicle(product, forceUpdate, location, options = {}) {
    const generation = this.fleetGeneration;
    if (!this.canUseFleet()) return;
    const vin = product.vin;
    const fleetBase = this.getFleetApiBaseUrl();

    this.log.debug(vin + ' updateVehicle start (forceUpdate=' + forceUpdate + ', location=' + location + ')');

    // Free API call - check vehicle state without using quota (like HA coordinator.py:103)
    let state;
    const statusPoll = ++this.drivePollSequence;
    try {
      const stateRes = await this.requestFleet({
        pollId: vin,
        method: 'get',
        url: fleetBase + '/api/1/vehicles/' + vin,
      });
      if (!this.canUseFleet(generation)) return;
      removeVehicleTokens(stateRes.data && stateRes.data.response);
      state = stateRes.data.response.state;
      if (state !== 'online' && !this.acceptDrivePoll(vin, statusPoll)) return;
      this.json2iob.parse(vin, stateRes.data.response, { preferedArrayName: 'timestamp' });
      this.log.debug(vin + ' state check response keys: ' + Object.keys(stateRes.data.response || {}).join(', '));
    } catch (/** @type {any} */ error) {
      if (!this.canUseFleet(generation)) return;
      if (error.response && error.response.status === 429) {
        this.log.warn(vin + ' rate limited on state check, skip this refresh');
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'skipped',
          reason: 'state_check_rate_limited',
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      if (this.logMissingScopesHint(error, vin + ' state check failed')) {
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'skipped',
          reason: 'state_check_missing_scopes',
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      if (error.response && error.response.status === 401) {
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'skipped',
          reason: 'state_check_unauthorized',
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      if (error.response && (error.response.status >= 500 || error.response.status === 408)) {
        this.log.debug(vin + ' server error on state check: ' + error.response.status);
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'skipped',
          reason: 'state_check_server_error',
          httpStatus: error.response.status,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      this.log.error('Vehicle state check failed for ' + vin);
      this.log.error(error);
      error.response && this.log.error(JSON.stringify(error.response.data));
      return;
    }

    this.log.debug(vin + ' vehicle state: ' + state);

    // If not online, skip expensive call (like HA coordinator.py:106-107)
    if (state !== 'online') {
      this.stopDriveInterval(vin);
      if (forceUpdate || this.config.wakeup) {
        // Wake up on first poll after start (forceUpdate) or if wakeup is configured
        this.log.debug(vin + ' is ' + state + ', waking up (forceUpdate=' + forceUpdate + ', wakeup=' + this.config.wakeup + ')');
        if ((await this.wakeUpVehicle(vin, true)) === null) return;
        if (!this.canUseFleet(generation)) return;
      } else {
        this.log.debug(vin + ' is ' + state + ', skip vehicle_data call (wakeup=' + this.config.wakeup + ')');
        this.lastStates[vin] = state;
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'skipped',
          reason: 'vehicle_not_online',
          vehicleState: state,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
    }
    this.lastStates[vin] = state;

    // Sleep management (like HA coordinator.py:130-146)
    if (!forceUpdate && this.lastStates[vin] !== 'asleep') {
      const waitForSleep = await this.checkWaitForSleepState(vin);
      if (!this.canUseFleet(generation)) return;
      if (waitForSleep && !this.config.wakeup) {
        if (!this.sleepTimes[vin]) {
          this.sleepTimes[vin] = Date.now();
        }
        if (Date.now() - this.sleepTimes[vin] >= 900000) {
          this.log.debug(vin + ' wait for sleep was not successful after 15min, resuming updates');
          this.sleepTimes[vin] = null;
        } else {
          this.log.debug(vin + ' skip update, waiting for sleep (' + Math.round((Date.now() - this.sleepTimes[vin]) / 1000) + 's)');
          await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
            vin,
            endpoint: 'vehicle_data',
            status: 'skipped',
            reason: 'waiting_for_sleep',
            telemetryApiSync: !!options.telemetryApiSync,
          });
          return;
        }
      }
    }

    // Build endpoints with scope check (like HA coordinator.py:92-96)
    let endpoints;
    if (location) {
      endpoints = this.scopes.includes('vehicle_location') && !this.isUpdateElementExcluded('location_data') ? ['location_data'] : [];
      if (endpoints.length === 0) {
        this.log.debug(vin + ' no vehicle_location scope, skip location update');
        return;
      }
    } else {
      endpoints = VEHICLE_ENDPOINTS.filter((endpoint) => !this.isUpdateElementExcluded(endpoint));
      if (this.scopes.includes('vehicle_location') && !this.isUpdateElementExcluded('location_data')) {
        endpoints.push('location_data');
      }
    }

    if (endpoints.length === 0) {
      this.log.debug(vin + ' no vehicle_data endpoints enabled after exclude list, skip vehicle_data call');
      await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
        vin,
        endpoint: 'vehicle_data',
        status: 'skipped',
        reason: 'all_endpoints_excluded',
        telemetryApiSync: !!options.telemetryApiSync,
      });
      return;
    }

    // Vehicle data call (quota-consuming)
    if (!this.canUseFleet(generation)) return;
    try {
      const url = fleetBase + '/api/1/vehicles/' + vin + '/vehicle_data?endpoints=' + endpoints.join('%3B');
      this.log.debug(vin + ' fetching vehicle_data: ' + endpoints.join(';'));
      const drivePoll = endpoints.includes('drive_state') ? ++this.drivePollSequence : 0;
      const res = await this.requestFleet({ method: 'get', url, pollId: vin });
      if (!this.canUseFleet(generation)) return;

      if (!res.data || !res.data.response) {
        this.log.warn(vin + ' vehicle_data response is empty or malformed');
        this.log.debug(vin + ' raw response: ' + JSON.stringify(res.data));
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'empty',
          requestedEndpoints: endpoints,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      removeVehicleTokens(res.data && res.data.response);

      const data = res.data.response;
      if (drivePoll && !this.acceptDrivePoll(vin, drivePoll)) {
        // A faster drive-only request already supplied a newer gear. Keep
        // unrelated data (battery, climate, etc.) from the regular request.
        delete data.drive_state;
      }
      const dataKeys = Object.keys(data);
      this.log.debug(vin + ' vehicle_data received, keys: ' + dataKeys.join(', '));

      // Log which endpoints returned data vs null/error
      for (const ep of VEHICLE_ENDPOINTS) {
        if (data[ep] === null || data[ep] === undefined) {
          this.log.debug(vin + ' endpoint ' + ep + ' is null/missing');
        } else if (data[ep] && data[ep].error) {
          this.log.warn(vin + ' endpoint ' + ep + ' returned error: ' + data[ep].error);
        } else if (typeof data[ep] === 'object') {
          this.log.debug(vin + ' endpoint ' + ep + ' has ' + Object.keys(data[ep]).length + ' fields');
        }
      }

      // Apply the gear immediately: a slow unrelated state write must not
      // delay stopping the paid drive interval on Park.
      if (drivePoll && this.lastDrivePoll.get(vin) === drivePoll) {
        if (this.config.intervalDrive > 0 && this.isDriving(data)) {
          this.updateIntervalDrive[vin] ??= this.setInterval(() => this.updateDrive(vin), this.config.intervalDrive * 1000);
        } else {
          this.stopDriveInterval(vin);
        }
      }
      await this.parseVehicleData(vin, data, generation);
      if (!this.canUseFleet(generation)) return;
      this.log.debug(vin + ' vehicle_data parsed to ioBroker objects');
      await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
        vin,
        endpoint: 'vehicle_data',
        status: 'success',
        requestedEndpoints: endpoints,
        returnedKeys: dataKeys,
        telemetryApiSync: !!options.telemetryApiSync,
      });

      if (!this.canUseFleet(generation)) return;
      // Sleep management based on activity (like HA coordinator.py:130-146)
      if (data.charge_state && data.vehicle_state) {
        const isActive =
          data.charge_state.charging_state === 'Charging' ||
          data.vehicle_state.is_user_present ||
          data.vehicle_state.sentry_mode;
        if (isActive) {
          this.lastActive[vin] = Date.now();
          this.sleepTimes[vin] = null;
        }
      }
    } catch (/** @type {any} */ error) {
      if (!this.canUseFleet(generation)) return;
      if (error.response && error.response.status === 429) {
        this.log.warn(vin + ' rate limited on vehicle_data, skip this refresh');
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'failed',
          error: 'rate_limited',
          requestedEndpoints: endpoints,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      if (this.logMissingScopesHint(error, vin + ' vehicle_data failed')) {
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'failed',
          error: 'missing_scopes',
          requestedEndpoints: endpoints,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      if (error.response && error.response.status === 401) {
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'failed',
          error: 'unauthorized',
          requestedEndpoints: endpoints,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      if (error.response && (error.response.status >= 500 || error.response.status === 408)) {
        this.log.debug(vin + ' server error on vehicle_data: ' + error.response.status);
        await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
          vin,
          endpoint: 'vehicle_data',
          status: 'failed',
          error: 'server_error',
          httpStatus: error.response.status,
          requestedEndpoints: endpoints,
          telemetryApiSync: !!options.telemetryApiSync,
        });
        return;
      }
      this.log.error('Vehicle data failed for ' + vin);
      this.log.error(error);
      error.response && this.log.error(JSON.stringify(error.response.data));
      await this.setTelemetryDiagnosticState('info.telemetryLastVehicleDataSync', {
        vin,
        endpoint: 'vehicle_data',
        status: 'failed',
        error: error.response ? error.response.status : error.message,
        requestedEndpoints: endpoints,
        telemetryApiSync: !!options.telemetryApiSync,
      });
    }

    // Charge history (max once per hour)
    if (!location && !options.telemetryApiSync && this.canUseFleet(generation)) {
      await this.updateVehicleChargeHistory(vin);
    }
  }

  /**
   * Update energy device (powerwall/wallbox) via Fleet API.
   */
  async updateEnergyDevice(product, statusArray) {
    const generation = this.fleetGeneration;
    const id = product.id;
    const energy_site_id = product.energy_site_id;
    const disabledPaths = this.energyDisabledPaths[energy_site_id] || (this.energyDisabledPaths[energy_site_id] = new Set());

    for (const element of statusArray) {
      if (!this.canUseFleet(generation)) return;
      if (element.path && this.isUpdateElementExcluded(element.path)) {
        this.log.debug('Skip path ' + element.path);
        continue;
      }
      if (disabledPaths.has(element.path)) {
        // Tesla previously rejected this endpoint for this site (typically
        // 403 missing scopes on accounts without Powerwall/wallbox). Stay
        // quiet until the next adapter restart.
        continue;
      }
      const url = element.url.replace('{energy_site_id}', energy_site_id);
      this.log.debug(url);

      await this.requestFleet({
        pollId: id,
        method: element.method || 'GET',
        url: url,
      })
        .then((res) => {
          if (!this.canUseFleet(generation)) return;
          removeVehicleTokens(res.data && res.data.response);
          this.log.debug(JSON.stringify(res.data));
          if (!res.data) return;

          const data = res.data.response;
          const preferedArrayName = 'timestamp';
          let forceIndex = false;

          if (element.path.includes('lifetime') || element.path.includes('energy_history')) {
            aggregateEnergy(data, element.path);
          }
          if (element.path.includes('history')) {
            forceIndex = true;
          }

          this.json2iob.parse(id + element.path, data, {
            preferedArrayName: preferedArrayName,
            forceIndex: forceIndex,
          });
        })
        .catch((error) => {
          if (!this.canUseFleet(generation) || error.response?.status === 401) return;
          if (error.response && (error.response.status >= 500 || error.response.status === 408)) {
            this.log.debug(url);
            this.log.debug(error);
            return;
          }
          // 403 means this account/token cannot read this energy endpoint.
          // Disable it for the rest of the session to stop log spam — typical
          // for vehicle-only accounts that still get an energy_site_id back
          // from /products. Token refresh after re-authorization (adapter
          // restart) will give it another chance.
          if (error.response && error.response.status === 403) {
            disabledPaths.add(element.path);
            const hint = isMissingScopesError(error) ? ' (' + getMissingScopesHint() + ')' : '';
            this.log.warn(
              'Energy endpoint disabled for site ' + energy_site_id + ' after 403: ' +
                url + hint + '. Re-enable by restarting the adapter after re-authorization.',
            );
            return;
          }
          this.log.error('Energy device update failed');
          this.log.error(url);
          this.log.error(error);
          error.response && this.log.error(JSON.stringify(error.response.data));
        });
    }
  }

  isDriving(data) {
    // A drive_state-only response may omit the top-level vehicle state.
    return (!data?.state || data.state === 'online') && ['D', 'R', 'N'].includes(data?.drive_state?.shift_state);
  }

  // Compare completed responses, not starts: if the network is slower than
  // the interval, discarding every overlapping request would starve updates.
  acceptDrivePoll(vin, sequence) {
    if (sequence < (this.lastDrivePoll.get(vin) || 0)) return false;
    this.lastDrivePoll.set(vin, sequence);
    return true;
  }

  // Json2iob traverses each payload asynchronously. Reserve the drive branch
  // on receipt, so an older write cannot overtake the next accepted gear.
  // Other vehicles and unrelated fields must not wait on this queue.
  async parseVehicleData(vin, data, generation) {
    if (!Object.hasOwn(data, 'drive_state')) return this.json2iob.parse(vin, data);
    const { drive_state, ...other } = data;
    const write = () => {
      if (this.canUseFleet(generation)) return this.json2iob.parse(vin, { drive_state });
    };
    const previous = this.pendingDriveWrites.get(vin) || Promise.resolve();
    const pending = previous.then(write, write);
    this.pendingDriveWrites.set(vin, pending);
    const done = pending.finally(() => {
      if (this.pendingDriveWrites.get(vin) === pending) this.pendingDriveWrites.delete(vin);
    });
    if (!Object.keys(other).length) return done;
    await Promise.all([done, this.json2iob.parse(vin, other)]);
  }

  stopDriveInterval(vin) {
    const interval = this.updateIntervalDrive[vin];
    if (!interval) return;
    this.clearInterval(interval);
    delete this.updateIntervalDrive[vin];
  }

  /**
   * Update drive state for a vehicle via Fleet API.
   */
  async updateDrive(vin) {
    if (!this.canUseFleet()) return;
    const generation = this.fleetGeneration;
    const interval = this.updateIntervalDrive[vin];
    const sequence = ++this.drivePollSequence;
    const isCurrent = () => this.canUseFleet(generation) && this.updateIntervalDrive[vin] === interval;
    try {
      const res = await this.requestFleet({
        pollId: vin,
        method: 'get',
        url: this.getFleetApiBaseUrl() + '/api/1/vehicles/' + vin + '/vehicle_data?endpoints=drive_state',
      });
      if (!isCurrent() || !this.acceptDrivePoll(vin, sequence)) return;
      const data = res.data?.response;
      // A late fast-poll response must never restart an interval after sleep.
      if (!this.isDriving(data)) this.stopDriveInterval(vin);
      if (!data) return;
      removeVehicleTokens(data);
      await this.parseVehicleData(vin, data, generation);
    } catch (error) {
      if (!isCurrent() || error.response?.status === 401) return;
      if (error.response && (error.response.status >= 500 || error.response.status === 408)) {
        if (error.response.status === 408 && this.acceptDrivePoll(vin, sequence)) this.stopDriveInterval(vin);
        this.log.debug('Drive update error: ' + error.response.status);
        return;
      }
      this.log.error('Drive update failed for ' + vin);
      this.log.error(error);
      error.response && this.log.error(JSON.stringify(error.response.data));
    }
  }

  /**
   * Wake up vehicle via Fleet API (no signing required).
   */
  async wakeUpVehicle(vin, polling = false) {
    const generation = this.fleetGeneration;
    let state = 'asleep';
    let retries = 0;
    while (this.canUseFleet(generation) && state !== 'online' && retries < 5) {
      try {
        const res = await this.requestFleet({
          pollId: polling ? vin : undefined,
          method: 'post',
          url: this.getFleetApiBaseUrl() + '/api/1/vehicles/' + vin + '/wake_up',
        });
        state = res.data.response.state;
      } catch (error) {
        if (error.response?.status === 401) return null;
        if (error.response && error.response.status !== 408 && error.response.status !== 503) {
          break;
        }
      }
      if (state !== 'online' && this.canUseFleet(generation)) {
        await this.waitForWakeRetry();
      }
      retries++;
    }
    return state;
  }

  clearTokenTimers() {
    if (this.refreshTokenTimeout) this.clearTimeout(this.refreshTokenTimeout);
    if (this.tokenExpiry) this.clearTimeout(this.tokenExpiry);
    this.refreshTokenTimeout = null;
    this.tokenExpiry = null;
  }

  expireAccessToken() {
    this.clearTokenTimers();
    this.accessTokenExpiresAt = 0;
    this.session = { reauthorizationRequired: true };
    this.stopFleetPolling();
    this.setState('info.connection', false, true);
  }

  /**
   * Keep the whole grant, including persistence, in flight for both initial
   * login and refresh. Concurrent callers and unload await the same result.
   */
  async runTokenGrant(exchange) {
    if (this.grantInProgress) return this.grantInProgress;
    if (this.fleetStopped()) return false;
    this.clearTokenTimers();
    this.grantInProgress = exchange();
    try {
      return await this.grantInProgress;
    } finally {
      this.grantInProgress = null;
    }
  }

  async refreshToken(firstStart = false) {
    if (!hasToken(this.session.refresh_token) || this.sessionSavePending) return false;
    if (!this.config.clientId) {
      this.log.error('clientId is required for token refresh');
      return false;
    }
    const renewed = await this.runTokenGrant(() => this.refreshSession(firstStart));
    if (renewed && this.fleetStartup === 'waitingForToken') await this.initializeFleet();
    return renewed;
  }

  async refreshSession(firstStart) {
    let data;
    try {
      data = await this.requestToken({
        grant_type: 'refresh_token',
        client_id: this.config.clientId,
        refresh_token: this.session.refresh_token,
      });
    } catch (error) {
      if (this.fleetStopped()) return false;
      this.setState('info.connection', false, true);
      const delay = getRefreshRetryDelay(error);
      const status = error?.response?.status;
      const context = 'Fleet token refresh failed' + (Number.isInteger(status) ? ` (HTTP ${status})` : '');
      if (delay) {
        this.log.warn(`${context}. Retrying in ${Math.ceil(delay / 1000)} seconds.`);
        this.refreshTokenTimeout = this.setTimeout(() => {
          this.refreshTokenTimeout = null;
          // On startup discovery and polling have not yet been initialized.
          if (firstStart) this.restart();
          else this.refreshToken();
        }, delay);
      } else {
        if (!this.logMissingScopesHint(error, context)) this.log.error(`${context}. ${REAUTHORIZE}`);
        this.stopFleetPolling();
        // A bad client configuration is not proof the grant was revoked.
        // Stop using this session, but only invalidate known rejected grants on disk.
        if (['invalid_grant', 'invalid_refresh_token', 'invalid_token'].includes(error?.response?.data?.error)) {
          this.session = { reauthorizationRequired: true };
          await this.saveSession();
        } else {
          delete this.session.access_token;
        }
      }
      return false;
    }
    return this.acceptSession({
      ...this.session,
      ...data,
      refresh_token: hasToken(data.refresh_token) ? data.refresh_token : this.session.refresh_token,
    });
  }

  /**
   * Schedule a token refresh in 30 seconds (deduped).
   */
  scheduleTokenRefresh() {
    if (this.fleetStopped() || this.grantInProgress || this.refreshTokenTimeout) return;
    if (!hasToken(this.session.refresh_token)) {
      this.expireAccessToken();
      return;
    }
    this.log.info('Received 401 error. Refresh Token in 30 seconds');
    this.refreshTokenTimeout = this.setTimeout(() => {
      this.refreshTokenTimeout = null;
      this.log.info('Start refresh token');
      this.refreshToken();
    }, 1000 * 30);
  }

  async checkWaitForSleepState(vin) {
    const shift_state = await this.getStateAsync(vin + '.drive_state.shift_state');
    const chargeState = await this.getStateAsync(vin + '.charge_state.charging_state');

    if (
      (shift_state && shift_state.val !== null && shift_state.val !== 'P') ||
      (chargeState && !['Disconnected', 'Complete', 'NoPower', 'Stopped'].includes(String(chargeState.val)))
    ) {
      if (shift_state && chargeState) {
        this.log.debug(
          'Skip sleep waiting because shift state: ' + shift_state.val + ' or charge state: ' + chargeState.val,
        );
      }
      return false;
    }
    const checkStates = [
      '.drive_state.shift_state',
      '.drive_state.speed',
      '.climate_state.is_climate_on',
      '.charge_state.battery_level',
      '.vehicle_state.odometer',
      '.vehicle_state.locked',
      '.charge_state.charge_port_door_open',
      '.vehicle_state.df',
    ];
    for (const stateId of checkStates) {
      const curState = await this.getStateAsync(vin + stateId);
      this.log.debug('Check state: ' + vin + stateId);
      if (stateId === '.drive_state.shift_state' && curState && (curState.val === 'P' || curState.val === null)) {
        continue;
      }
      if (curState && Date.now() - curState.lc <= 1800000) {
        this.log.debug(
          `Skip sleep waiting because state ${vin + stateId} changed in last 30min TS: ${new Date(
            curState.ts,
          ).toLocaleString()} LC: ${new Date(curState.lc).toLocaleString()} value: ${curState.val}`,
        );
        return false;
      }
    }
    this.log.debug('Since 30 min no changes receiving. Start waiting for sleep');
    return true;
  }

  /**
   * Returns true when the adapter should use the signed Vehicle Command
   * Protocol for a vehicle command.
   *
   * Tesla reports the requirement via `/products.command_signing`. Pre-2021
   * Model S/X vehicles and some fleet/business vehicles can still use the
   * normal Fleet command endpoints and may fail when a signed command is sent.
   *
   * @param {string} vin
   * @returns {boolean}
   */
  shouldUseSignedVehicleCommand(vin) {
    if (Object.prototype.hasOwnProperty.call(this.vehicleCommandProtocolRequired, vin)) {
      return this.vehicleCommandProtocolRequired[vin] !== false;
    }

    const product = this.idArray.find((entry) => entry.vin === vin || entry.id === vin);
    if (product && product.vehicleCommandProtocolRequired !== undefined) {
      return product.vehicleCommandProtocolRequired !== false;
    }

    // Keep the modern/safe path as default when Tesla did not report a clear
    // value. If the vehicle rejects signed commands as unsupported, sendCommand
    // falls back to the direct Fleet command endpoint once and remembers it.
    return true;
  }

  /**
   * Sends a vehicle command through the normal Fleet command endpoint without
   * wrapping it in a Vehicle Command Protocol message.
   *
   * This path is required for older Model S/X vehicles which do not support the
   * signed command protocol, and for vehicles where Tesla reports command
   * signing as not required.
   *
   * @param {string} vin
   * @param {string} command
   * @param {string | undefined} action
   * @param {any} value
   * @returns {Promise<any>}
   */
  async sendFleetVehicleCommand(vin, command, action, value) {
    const generation = this.fleetGeneration;
    const url = this.getFleetApiBaseUrl() + '/api/1/vehicles/' + vin + '/command/' + command;
    const data = await buildFleetVehicleCommandPayload(command, action, value, {
      password: /** @type {Record<string, any>} */ (this.config).password,
      readState: (stateId) => this.getStateAsync(vin + '.' + stateId),
    }).catch((error) => {
      this.log.warn(`Cannot prepare Fleet command ${command} for ${vin}: ${error.message}`);
      return null;
    });
    if (!data || !this.canUseFleet(generation)) return null;

    this.log.info(`Sending Fleet command without Vehicle Command Protocol: ${command}${action ? '-' + action : ''} to ${vin}`);
    this.log.debug(url);
    this.log.debug(JSON.stringify(data));

    return await this.requestFleet({
      method: 'post',
      url: url,
      data: data,
    })
      .then((res) => {
        const response = res.data?.response;
        removeVehicleTokens(response);
        this.log.debug(JSON.stringify(res.data));
        // HTTP 200 confirms delivery to Fleet, not acceptance by the car.
        if (response?.result !== true) {
          const reason = response?.result === false ? response.reason || 'rejected' : 'no confirmation';
          this.log.warn(`Fleet command ${command} for ${vin}: ${reason}`);
          return null;
        }
        return response;
      })
      .catch((error) => {
        if (this.logMissingScopesHint(error, `Fleet command ${command} failed for ${vin}`)) {
          return;
        }
        if (error.response?.status === 401) return;
        this.log.error(`Fleet command ${command} failed for ${vin}`);
        this.log.error(error);
        error.response && this.log.error(JSON.stringify(error.response.data));
        throw error;
      });
  }

  /**
   * Send command via Fleet API.
   * Vehicle wake_up: No signing needed.
   * Modern vehicle commands: Signed via Vehicle Command Protocol.
   * Legacy/fleet vehicle commands: normal Fleet command endpoint.
   * Energy commands: Fleet API.
   */
  async sendCommand(id, command, action, value, nonVehicle) {
    const generation = this.fleetGeneration;
    if (!this.canUseFleet()) return null;
    const fleetBase = this.getFleetApiBaseUrl();

    // Energy site commands via Fleet API
    if (nonVehicle) {
      const url = fleetBase + '/api/1/energy_sites/' + id + '/' + command;
      const data = this.buildCommandData(id, command, action, value);
      this.log.debug(url);
      this.log.debug(JSON.stringify(data));
      return await this.requestFleet({ method: 'post', url, data })
        .then((res) => {
          removeVehicleTokens(res.data && res.data.response);
          this.log.debug(JSON.stringify(res.data));
          return res.data.response;
        })
        .catch((error) => {
          if (this.logMissingScopesHint(error, `Energy command ${command} failed for ${id}`)) {
            return;
          }
          if (error.response?.status === 401) return;
          this.log.error(url);
          this.log.error(error);
          error.response && this.log.error(JSON.stringify(error.response.data));
          throw error;
        });
    }

    // Vehicle commands
    const vin = id;

    // wake_up works without signing
    if (command === 'wake_up') {
      const url = fleetBase + '/api/1/vehicles/' + vin + '/wake_up';
      this.log.debug(url);
      return await this.requestFleet({ method: 'post', url })
        .then((res) => {
          removeVehicleTokens(res.data && res.data.response);
          this.log.debug(JSON.stringify(res.data));
          return res.data.response;
        })
        .catch((error) => {
          if (this.logMissingScopesHint(error, 'wake_up failed for ' + vin)) {
            return;
          }
          if (error.response?.status === 401) return;
          this.log.error('wake_up failed for ' + vin);
          this.log.error(error);
          error.response && this.log.error(JSON.stringify(error.response.data));
          throw error;
        });
    }

    if (!this.shouldUseSignedVehicleCommand(vin)) {
      return await this.sendFleetVehicleCommand(vin, command, action, value).catch(() => null);
    }

    // All other vehicle commands require signing
    const signer = this.commandSigners[vin];
    if (!signer) {
      this.log.warn(`No command signer for ${vin}. Check that a private key is configured and the virtual key is installed on the vehicle.`);
      return null;
    }

    this.log.info(`Sending signed command: ${command}${action ? '-' + action : ''} to ${vin}`);
    try {
      const result = await this.executeSignedCommand(signer, command, action, value);
      if (result === null) {
        // Unsupported commands already emitted a warning in executeSignedCommand.
        return null;
      }
      // CarServer and VCSEC both encode OPERATIONSTATUS_OK as 0. A missing
      // status or VCSEC's WAIT is not confirmation and must not trigger a retry.
      if (result?.actionStatus?.result !== 0 && result?.commandStatus?.operationStatus !== 0) {
        this.log.warn(`No success confirmation for signed command ${command} on ${vin}`);
        return null;
      }
      this.log.info(`Command ${command} successful for ${vin}`);
      return result;
    } catch (/** @type {any} */ error) {
      if (!this.canUseFleet(generation) || error.response?.status === 401) return null;
      if (this.logMissingScopesHint(error, `Command ${command} failed for ${vin}`)) {
        return null;
      }
      if (isVehicleCommandProtocolUnsupportedError(error)) {
        this.vehicleCommandProtocolRequired[vin] = false;
        this.log.warn(
          `Vehicle ${vin} does not support the Tesla Vehicle Command Protocol. Retrying ${command} via the normal Fleet command endpoint.`,
        );
        return await this.sendFleetVehicleCommand(vin, command, action, value).catch(() => null);
      } else if (error.message && error.message.includes('Key not on vehicle whitelist')) {
        this.log.error(`Virtual Key not installed on vehicle ${vin}. Open https://tesla.com/_ak/${this.config.fleetkeyDomain || 'your-domain'} on your phone to install it.`);
      } else {
        this.log.error(`Command ${command} failed for ${vin}: ${error.message}`);
      }
      return null;
    }
  }

  /**
   * Map ioBroker remote command to TeslaCommandSigner method call.
   */
  async executeSignedCommand(signer, command, action, value) {
    switch (command) {
      // VCSEC commands (Vehicle Security domain)
      case 'door_lock':
        return signer.doorLock();
      case 'door_unlock':
        return signer.doorUnlock();
      case 'remote_start_drive':
        return signer.remoteStartDrive();
      case 'actuate_trunk':
        return signer.actuateTrunk(action || 'rear');

      // Charging commands
      case 'charge_start':
        return signer.chargeStart();
      case 'charge_stop':
        return signer.chargeStop();
      case 'charge_standard':
        return signer.chargeStandard();
      case 'charge_max_range':
        return signer.chargeMaxRange();
      case 'set_charge_limit':
        return signer.setChargeLimit(value);
      case 'set_charging_amps':
        return signer.setChargingAmps(value);
      case 'charge_port_door_open':
        return signer.chargePortDoorOpen();
      case 'charge_port_door_close':
        return signer.chargePortDoorClose();
      case 'set_scheduled_charging': {
        const sc = typeof value === 'string' ? JSON.parse(value) : value;
        return signer.scheduledCharging(!!sc.enable, sc.time || 0);
      }
      case 'set_scheduled_departure': {
        return signer.scheduledDeparture(buildScheduledDepartureAction(value));
      }

      // HVAC / Climate commands
      case 'auto_conditioning_start':
        return signer.hvacAutoOn();
      case 'auto_conditioning_stop':
        return signer.hvacAutoOff();
      case 'set_temps': {
        const generation = this.fleetGeneration;
        const temperatures = await buildFleetVehicleCommandPayload(command, action, value, {
          readState: (stateId) => this.getStateAsync(`${signer.vin}.${stateId}`),
        });
        if (!this.canUseFleet(generation)) return null;
        return signer.setTemps(temperatures.driver_temp, temperatures.passenger_temp);
      }
      case 'set_preconditioning_max':
        return signer.setPreconditioningMax(!!value);
      case 'remote_steering_wheel_heater_request':
        return signer.steeringWheelHeater(!!value);
      case 'remote_seat_heater_request':
        return signer.seatHeater(parseInt(action) || 0, parseInt(value) || 0);
      case 'remote_auto_seat_climate_request':
        return signer.autoSeatClimate(parseInt(action) || 0, !!value);
      case 'set_bioweapon_mode':
        return signer.bioweaponMode(!!value);

      // Vehicle control commands
      case 'honk_horn':
        return signer.honkHorn();
      case 'flash_lights':
        return signer.flashLights();
      case 'set_sentry_mode':
        return signer.sentryMode(!!value);
      case 'window_control':
        return signer.windowControl(action || 'vent');
      case 'sun_roof_control':
        return signer.sunroofControl(action || 'vent');
      case 'trigger_homelink':
        // TODO: get lat/lon from drive_state
        return signer.triggerHomelink(0, 0);
      case 'schedule_software_update':
        return signer.scheduleSoftwareUpdate(parseInt(value) || 0);
      case 'set_valet_mode':
        return signer.setValetMode(!!value);

      // Media commands
      case 'media_toggle_playback':
        return signer.mediaTogglePlayback();
      case 'media_next_track':
        return signer.mediaNextTrack();
      case 'media_prev_track':
        return signer.mediaPreviousTrack();
      case 'media_volume_up':
        return signer.mediaVolumeUp();
      case 'media_volume_down':
        return signer.mediaVolumeDown();

      // Share (not supported via signed commands - would need different approach)
      case 'share':
        this.log.warn('Share command is not supported via signed commands');
        return null;

      default:
        this.log.warn(`Unknown vehicle command: ${command}`);
        return null;
    }
  }

  /**
   * Build command data payload for energy site commands.
   */
  buildCommandData(id, command, action, value) {
    const valueArray = ['backup', 'off_grid_vehicle_charging_reserve'];
    const default_real_modeArray = ['operation'];
    const data = {};
    if (valueArray.includes(command)) {
      data[action] = value;
    }
    if (default_real_modeArray.includes(command)) {
      data['default_real_mode'] = action;
    }
    return data;
  }

  waitForWakeRetry() {
    return new Promise((resolve) => {
      const timer = this.setTimeout(() => {
        this.wakeDelays.delete(timer);
        resolve();
      }, 10000);
      this.wakeDelays.set(timer, resolve);
    });
  }

  getDate() {
    return new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000).toISOString();
  }

  /**
   * Handle messages from admin UI (e.g. server-side key pair generation).
   * @param {ioBroker.Message} obj
   */
  async onMessage(obj) {
    if (!obj || !obj.command) {
      return;
    }

    if (obj.command === 'generateKeyPair') {
      try {
        // @ts-ignore - TS confuses Node.js crypto with browser global
        const nodeCrypto = require('node:crypto');
        const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', {
          namedCurve: 'prime256v1',
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'sec1', format: 'pem' },
        });
        this.sendTo(
          obj.from,
          obj.command,
          {
            publicKey,
            privateKey,
            native: { publicKey, privateKey },
            saveConfig: true,
          },
          obj.callback,
        );
      } catch (/** @type {any} */ e) {
        this.sendTo(obj.from, obj.command, { error: e.message }, obj.callback);
      }
      return;
    }

    if (obj.command === 'getVirtualKeyQr') {
      const domain = (obj.message && obj.message.fleetkeyDomain) || this.config.fleetkeyDomain || '';
      const url = domain ? `https://tesla.com/_ak/${domain}` : '';
      this.sendTo(obj.from, obj.command, url, obj.callback);
      return;
    }

    if (isFleetTelemetryAdminCommand(obj.command)) {
      const generation = this.fleetGeneration;
      try {
        const result = await this.telemetryConfigurationManager.handleAdminCommand(obj.command, obj.message || {});
        if (!this.canUseFleet(generation)) throw new Error('Fleet session ended during telemetry operation');
        this.sendTo(obj.from, obj.command, { ok: true, result }, obj.callback);
      } catch (/** @type {any} */ error) {
        if (this.unloading) return;
        const errorMessage = this.extractErrorMessage(error);
        if (this.canUseFleet(generation)) await this.setStateAsync('info.telemetryLastError', errorMessage, true);
        this.sendTo(obj.from, obj.command, { ok: false, error: errorMessage }, obj.callback);
      }
    }

    if (obj.command === 'calcFleetCost') {
      try {
        const text = this.buildFleetCostEstimate(obj.message || {});
        this.sendTo(obj.from, obj.command, { text }, obj.callback);
      } catch (/** @type {any} */ e) {
        this.sendTo(obj.from, obj.command, { text: 'Error: ' + e.message }, obj.callback);
      }
      return;
    }
  }

  /**
   * Builds an HTML cost estimate for Fleet API vehicle_data polling per vehicle.
   *
   * Counts only the recurring `vehicle_data` calls produced by the regular
   * polling loop (and the dedicated location loop when it runs faster than
   * the normal interval). Drive-mode polling is ignored because it is short
   * and per-trip; charge_history is once per hour. Telemetry-only mode
   * (no fallback poll) reports zero scheduled calls.
   *
   * @param {Record<string, any>} msg
   * @returns {string}
   */
  buildFleetCostEstimate(msg) {
    const toNum = (v, def) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : def;
    };
    const intervalNormal = Math.max(0, toNum(msg.intervalNormal, 60));
    const locationInterval = Math.max(0, toNum(msg.locationInterval, 0));
    const awakeHours = Math.min(24, Math.max(0, toNum(msg.costAwakeHoursPerDay, 8)));
    const pricePer1000 = Math.max(0, toNum(msg.costPricePer1000Calls, 2.0));
    const freeBudget = Math.max(0, toNum(msg.costFreeBudgetPerMonth, 10.0));
    const telemetryOn = !!msg.telemetryEnabled;
    const fallbackOn = msg.telemetryFallbackPollEnabled !== false;

    // Normal poll counts only when an effective interval >= 10s is set.
    const effectiveNormal = intervalNormal > 0 ? Math.max(10, intervalNormal) : 0;
    const effectiveLocation = locationInterval > 0 ? Math.max(10, locationInterval) : 0;

    // Telemetry mode without API sync = no scheduled vehicle_data polling.
    const apiSyncActive = !telemetryOn || fallbackOn;

    let callsPerHourNormal = 0;
    let callsPerHourLocation = 0;
    if (apiSyncActive && effectiveNormal > 0) {
      callsPerHourNormal = 3600 / effectiveNormal;
    }
    // Separate location loop only fires faster than the normal interval — see
    // main.js scheduling. If equal/slower it is folded into the normal poll.
    if (apiSyncActive && effectiveLocation > 0 && effectiveLocation < effectiveNormal) {
      callsPerHourLocation = 3600 / effectiveLocation - callsPerHourNormal;
      if (callsPerHourLocation < 0) callsPerHourLocation = 0;
    }

    const callsPerDay = (callsPerHourNormal + callsPerHourLocation) * awakeHours;
    const callsPerMonth = callsPerDay * 30;
    const costPerMonth = (callsPerMonth / 1000) * pricePer1000;
    const netCostPerMonth = Math.max(0, costPerMonth - freeBudget);
    const freeCalls = pricePer1000 > 0 ? (freeBudget / pricePer1000) * 1000 : Infinity;

    const fmt = (n, d = 2) => {
      if (!Number.isFinite(n)) return '∞';
      return n.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });
    };
    const fmtInt = (n) => Math.round(n).toLocaleString('de-DE');

    const lines = [];
    lines.push('<div style="font-family:monospace;line-height:1.5">');
    if (!apiSyncActive) {
      lines.push('<b>Fleet Telemetry aktiv, kein vehicle_data-Polling.</b><br/>');
      lines.push('Geplante Calls/Tag: <b>0</b><br/>');
    } else if (effectiveNormal === 0) {
      lines.push('<b>Polling deaktiviert (Update-Intervall = 0).</b><br/>');
    } else {
      lines.push(
        'Polling-Intervall: <b>' +
          effectiveNormal +
          ' s</b>' +
          (effectiveLocation > 0 && effectiveLocation < effectiveNormal
            ? ' &nbsp;|&nbsp; Location-Intervall: <b>' + effectiveLocation + ' s</b>'
            : '') +
          '<br/>',
      );
      lines.push('Wachzeit pro Tag: <b>' + fmt(awakeHours, 1) + ' h</b><br/>');
      lines.push('Calls/Tag pro Fahrzeug: <b>' + fmtInt(callsPerDay) + '</b><br/>');
      lines.push('Calls/Monat pro Fahrzeug: <b>' + fmtInt(callsPerMonth) + '</b><br/>');
    }
    lines.push(
      'Preis: <b>' +
        fmt(pricePer1000, 2) +
        ' &euro; / 1.000 Calls</b> &nbsp;|&nbsp; Frei-Guthaben: <b>' +
        fmt(freeBudget, 2) +
        ' &euro;/Monat</b> (' +
        fmtInt(freeCalls) +
        ' Calls)<br/>',
    );
    if (apiSyncActive && effectiveNormal > 0) {
      const overFree = callsPerMonth > freeCalls;
      const color = overFree ? '#c62828' : '#2e7d32';
      lines.push(
        '<span style="color:' +
          color +
          ';font-size:1.1em">Kosten/Monat pro Fahrzeug: <b>' +
          fmt(costPerMonth, 2) +
          ' &euro;</b>' +
          (freeBudget > 0
            ? ' (nach Frei-Guthaben: <b>' + fmt(netCostPerMonth, 2) + ' &euro;</b>)'
            : '') +
          '</span><br/>',
      );
      lines.push(
        '<span style="color:' +
          color +
          '">Bei 2 Fahrzeugen: <b>' +
          fmt(2 * costPerMonth, 2) +
          ' &euro;</b>' +
          (freeBudget > 0
            ? ' (nach Frei-Guthaben: <b>' + fmt(Math.max(0, 2 * costPerMonth - freeBudget), 2) + ' &euro;</b>)'
            : '') +
          '</span><br/>',
      );
    }
    lines.push(
      '<small>Hinweis: Tesla zaehlt API-Calls, nicht Felder. Die Exclude-Liste reduziert nur die ' +
        'Antwortgroesse, nicht die Anzahl Calls. drive_state-Polls waehrend Fahrt und charge_history ' +
        '(1x/h) sind nicht eingerechnet.</small>',
    );
    lines.push('</div>');
    return lines.join('');
  }

  stopFleetPolling() {
    // Resolve cancelled waits so commands and polls can unwind immediately.
    for (const [timer, resume] of this.wakeDelays) {
      this.clearTimeout(timer);
      resume();
    }
    this.wakeDelays.clear();
    if (this.discoveryRetry) this.clearTimeout(this.discoveryRetry);
    this.discoveryRetry = null;
    for (const vin of Object.keys(this.updateIntervalDrive)) this.stopDriveInterval(vin);
    if (this.updateInterval) this.clearInterval(this.updateInterval);
    for (const timeout of this.refreshTimeouts.values()) this.clearTimeout(timeout);
    this.refreshTimeouts.clear();
    if (this.locationInterval) this.clearInterval(this.locationInterval);
    this.updateInterval = this.locationInterval = null;
  }

  /**
   * @param {() => void} callback
   */
  async onUnload(callback) {
    try {
      this.unloading = true;
      this.clearTokenTimers();
      this.stopFleetPolling();
      this.setState('info.connection', false, true);
      if (this.grantInProgress) await this.grantInProgress;
      // Login and refresh save immediately. Never overwrite the state with
      // an empty or stale session just because the adapter is stopping.
      if (this.sessionSavePending) await this.saveSession();
      if (this.telemetryManager) {
        await this.telemetryManager.stop();
      }
      await this.setStateAsync('info.telemetryConnected', false, true);
      callback();
    } catch (_e) {
      callback();
    }
  }

  /**
   * @param {string} id
   * @param {ioBroker.State | null | undefined} state
   */
  async onStateChange(id, state) {
    if (state) {
      if (!state.ack) {
        const generation = this.fleetGeneration;
        if (!this.canUseFleet()) return;
        const [, , vin, channel, remote, ...rest] = id.split('.');
        if (channel !== 'remote' || !remote || rest.length) {
          this.log.warn('No remote command');
          return;
        }
        const [command, action] = remote.split('-');
        if (BUTTON_COMMANDS.has(command) && state.val !== true) {
          return;
        }
        if (SWITCH_COMMANDS.has(command) && typeof state.val !== 'boolean') {
          this.log.warn(`Ignoring non-boolean value for ${remote}`);
          return;
        }
        if (command === 'set_charging_amps' || command === 'set_charge_limit') {
          // Both transports must receive the requested integer, never a fallback
          // or a value truncated by protobuf's signed int32 field.
          if (typeof state.val === 'string' && /^\d+$/.test(state.val.trim())) {
            state = { ...state, val: Number(state.val) };
          }
          const value = state.val;
          const max = command === 'set_charge_limit' ? 100 : 0x7fffffff;
          if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > max) {
            const unit = command === 'set_charge_limit' ? 'up to 100%' : 'in amps';
            this.log.warn(`Ignoring invalid ${command} value; expected a positive integer ${unit}`);
            return;
          }
        }
        const product = this.idArray.find((p) => p.id === vin);
        if (!product) {
          this.log.warn('Ignoring remote command for unknown device ' + vin);
          return;
        }

        if (command === 'force_update') {
          // A full update already includes location_data when permitted.
          await this.updateDevices(true, false, product);
          return;
        }

        // The mirrored state can still belong to an older discovery. Route the
        // command and its follow-up using the very same discovered product.
        const nonVehicle = product.type !== 'vehicle';
        const productId = nonVehicle ? product.energy_site_id : vin;
        if (!productId) {
          this.log.warn('Ignoring command without a discovered energy site');
          return;
        }
        if (!nonVehicle) {
          let stateRes;
          const statusPoll = ++this.drivePollSequence;
          try {
            stateRes = await this.requestFleet({
              method: 'get',
              url: this.getFleetApiBaseUrl() + '/api/1/vehicles/' + vin,
            });
          } catch (error) {
            // A late 401 must stop this command even if renewal already won.
            if (error.response?.status === 401) return;
          }

          if (!this.canUseFleet(generation)) return;
          if (stateRes && stateRes.data && stateRes.data.response) {
            const vehicleState = stateRes.data.response.state;
            if (vehicleState !== 'online') {
              if (!this.acceptDrivePoll(vin, statusPoll)) return;
              this.stopDriveInterval(vin);
              this.log.info('Wake up ' + vin);
              if ((await this.wakeUpVehicle(vin)) === null) return;
            }
          }
        }
        if (!this.canUseFleet(generation)) return;
        const result = await this.sendCommand(productId, command, action, state.val, nonVehicle).catch(() => null);
        if (!result || result.result === false || !this.canUseFleet(generation)) return;
        const pending = this.refreshTimeouts.get(vin);
        if (pending) this.clearTimeout(pending);
        const timeout = this.setTimeout(async () => {
          this.refreshTimeouts.delete(vin);
          if (this.canUseFleet(generation)) await this.updateDevices(true, false, product);
        }, 5 * 1000);
        this.refreshTimeouts.set(vin, timeout);
      } else {
        if (id.indexOf('.remote.') !== -1) {
          return;
        }
        const resultDict = {
          driver_temp_setting: 'set_temps-driver_temp',
          charge_limit_soc: 'set_charge_limit',
          locked: 'door_lock',
          is_auto_conditioning_on: 'auto_conditioning_start',
          charge_port_door_open: 'charge_port_door_open',
          passenger_temp_setting: 'set_temps-passenger_temp',
          backup_reserve_percent: 'backup-backup_reserve_percent',
          off_grid_vehicle_charging_reserve_percent:
            'off_grid_vehicle_charging_reserve-off_grid_vehicle_charging_reserve_percent',
        };
        const idArray = id.split('.');
        const stateName = idArray[idArray.length - 1];
        const vin = id.split('.')[2];
        let value = /** @type {ioBroker.StateValue} */ (true);
        if (resultDict[stateName] && Number.isNaN(Number(state.val))) {
          if (
            !state.val ||
            state.val === 'INVALID' ||
            state.val === 'NOT_CHARGING' ||
            state.val === 'ERROR' ||
            state.val === 'UNLOCKED'
          ) {
            value = false;
          }
        } else {
          value = state.val;
        }
        if (resultDict[stateName]) {
          this.log.debug('refresh remote state' + resultDict[stateName] + ' from ' + id);
          await this.setStateAsync(vin + '.remote.' + resultDict[stateName], value, true);
        }
      }
    }
  }
}

if (require.main !== module) {
  /**
   * @param {Partial<utils.AdapterOptions>} [options={}]
   */
  module.exports = (options) => new Teslamotors(options);
} else {
  new Teslamotors();
}
