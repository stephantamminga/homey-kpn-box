'use strict';

/**
 * Async client for the KPN Box (prpl/SoftAtHome) sysbus API.
 *
 * Ported from the Home Assistant integration's api.py
 * (https://github.com/JoppieToppie/kpn-box-ha): one HTTP endpoint that takes
 * `application/x-sah-ws-4-call+json` bodies of {service, method, parameters},
 * a login via sah.Device.Information.createContext, an "X-Sah <context>"
 * authorization header plus a manually forwarded session cookie, and a
 * re-login when the box answers with error 13 (permission denied).
 */

const CONTENT_TYPE = 'application/x-sah-ws-4-call+json';
const ERROR_PERMISSION_DENIED = 13;
const ERROR_NOT_FOUND = 196618;

const RADIO_LIST = [
  ['rad2g0', 'vap2g0priv', '2g'],
  ['rad5g0', 'vap5g0priv', '5g'],
];

const RATES_WITH_11B = '1,2,5.5,6,9,11,12,18,24,36,48,54';
const RATES_WITHOUT_11B = '6,9,12,18,24,36,48,54';

class KPNBoxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KPNBoxError';
  }
}

class KPNBoxAuthError extends KPNBoxError {
  constructor(message) {
    super(message);
    this.name = 'KPNBoxAuthError';
  }
}

class KPNBoxNotFound extends KPNBoxError {
  constructor(message) {
    super(message);
    this.name = 'KPNBoxNotFound';
  }
}

class KPNBoxAPI {
  /**
   * @param {object} options
   * @param {string} options.host IP or hostname of the box, e.g. 192.168.2.254
   * @param {string} [options.username] admin username (default "admin")
   * @param {string} options.password admin password
   * @param {number} [options.timeout] request timeout in seconds (default 15)
   */
  constructor({ host, username = 'admin', password, timeout = 15 } = {}) {
    if (!host) throw new KPNBoxError('host is required');
    if (!password) throw new KPNBoxError('password is required');
    this._host = String(host).replace(/^https?:\/\//, '').replace(/\/+$/, '');
    this._url = `http://${this._host}/ws/NeMo/Intf/lan:getMIBs`;
    this._username = username;
    this._password = password;
    this._timeout = timeout;
    this._context = null;
    this._cookie = null;
    this._queue = Promise.resolve(); // serializes calls like the HA asyncio.Lock
  }

  get host() {
    return this._host;
  }

  get loggedIn() {
    return this._context !== null;
  }

  async _post(body, headers = {}, timeout) {
    const ms = (timeout || this._timeout) * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      const resp = await fetch(this._url, {
        method: 'POST',
        headers: { 'Content-Type': CONTENT_TYPE, ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await resp.json();
      // The box sets an "<etag>/sessid" cookie that fetch's cookie jar would
      // reject; read it by hand and pass it on with every request.
      let setCookie = null;
      if (typeof resp.headers.getSetCookie === 'function') {
        const cookies = resp.headers.getSetCookie();
        setCookie = cookies.length > 0 ? cookies[0] : null;
      } else {
        setCookie = resp.headers.get('set-cookie');
      }
      return [data, setCookie ? setCookie.split(';')[0] : null];
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new KPNBoxError(`Request to KPN Box timed out after ${timeout || this._timeout}s`);
      }
      throw new KPNBoxError(`Request to KPN Box failed: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  _headers() {
    const headers = {
      Authorization: `X-Sah ${this._context}`,
      'X-Context': this._context,
    };
    if (this._cookie) headers.Cookie = this._cookie;
    return headers;
  }

  async login() {
    const [data, cookie] = await this._post(
      {
        service: 'sah.Device.Information',
        method: 'createContext',
        parameters: {
          applicationName: 'webui',
          username: this._username,
          password: this._password,
        },
      },
      { Authorization: 'X-Sah-Login' },
    );
    const context = (data.data || {}).contextID;
    if (data.status !== 0 || !context) {
      throw new KPNBoxAuthError(`Login rejected: ${JSON.stringify(data)}`);
    }
    this._context = context;
    this._cookie = cookie;
  }

  async logout() {
    if (!this._context) return;
    const headers = { Authorization: `X-Sah-Logout ${this._context}` };
    if (this._cookie) headers.Cookie = this._cookie;
    try {
      await this._post(
        {
          service: 'sah.Device.Information',
          method: 'releaseContext',
          parameters: { applicationName: 'webui' },
        },
        headers,
      );
    } catch (err) {
      // logging out is best-effort
    }
    this._context = null;
    this._cookie = null;
  }

  /**
   * Call a sysbus method, logging in (again) when needed.
   * @param {string} service e.g. "NMC.Wifi"
   * @param {string} method e.g. "get"
   * @param {object} [parameters]
   * @returns {Promise<object>} the full response body
   */
  async call(service, method, parameters) {
    return this._enqueue(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!this._context) await this.login();
        const [data] = await this._post(
          { service, method, parameters: parameters || {} },
          this._headers(),
        );
        const errors = data.errors || [];
        const codes = new Set(errors.map((e) => e.error));
        if (codes.has(ERROR_PERMISSION_DENIED) && attempt === 0) {
          this._context = null; // context expired, log in again
          continue;
        }
        if (codes.has(ERROR_NOT_FOUND)) {
          throw new KPNBoxNotFound(`${service}.${method}: ${JSON.stringify(errors)}`);
        }
        if (errors.length > 0) {
          throw new KPNBoxError(`${service}.${method}: ${JSON.stringify(errors)}`);
        }
        return data;
      }
      throw new KPNBoxError(`${service}.${method}: permission denied after re-login`);
    });
  }

  // --- reads ---------------------------------------------------------------

  /** DeviceInfo.get: serial, model, firmware, uptime, ... */
  async deviceInfo() {
    return (await this.call('DeviceInfo', 'get')).status || {};
  }

  /** Per-interface traffic counters (RxBytes, TxBytes, RxPackets, ...). */
  async netDevStats(intf) {
    return (await this.call(`NeMo.Intf.${intf}`, 'getNetDevStats')).status || {};
  }

  /** NMC.getWANStatus: public IP, connection state, DNS, protocol, ... */
  async wanStatus() {
    return (await this.call('NMC', 'getWANStatus')).data || {};
  }

  /** NMC.Wifi.get: whole Wi-Fi stack on/off ("Enable"). */
  async wifiStatus() {
    return (await this.call('NMC.Wifi', 'get')).status || {};
  }

  /** NeMo.Intf.<radio>.get: channel, bandwidth, standards, ... */
  async radio(radio) {
    return (await this.call(`NeMo.Intf.${radio}`, 'get')).status || {};
  }

  /** Private VAPs (vap2g0priv, vap5g0priv, ...): SSID, security, ... */
  async privateVaps() {
    const res = await this.call('NeMo.Intf.lan', 'getMIBs', {
      mibs: 'wlanvap',
      flag: '!backhaul',
    });
    return (res.status || {}).wlanvap || {};
  }

  /** Guest VAPs (vap2g0guest, vap5g0guest, ...). */
  async guestVaps() {
    const res = await this.call('NeMo.Intf.brguest', 'getMIBs', {
      mibs: 'wlanvap',
      flag: '!backhaul',
      traverse: 'one level down',
    });
    return (res.status || {}).wlanvap || {};
  }

  /** NMC.Guest.get: guest network settings (BandwidthLimitation, ...). */
  async guestSettings() {
    return (await this.call('NMC.Guest', 'get')).status || {};
  }

  /** NMC.WlanTimer.getActivationTimer for the guest network. */
  async guestTimer() {
    return (await this.call('NMC.WlanTimer', 'getActivationTimer', { InterfaceName: 'guest' })).status;
  }

  /**
   * Devices.get with an expression map, e.g. { wifi: '...', eth: '...' }.
   * Returns { wifi: [...], eth: [...] }.
   */
  async devices(expression) {
    return (await this.call('Devices', 'get', { expression })).status || {};
  }

  async firewallLevel() {
    return (await this.call('Firewall', 'getFirewallLevel')).status;
  }

  async firewallSettings() {
    return (await this.call('Firewall', 'get')).status || {};
  }

  async customRules() {
    return (await this.call('Firewall', 'getCustomRule')).status || {};
  }

  async respondToPing() {
    return (await this.call('Firewall', 'getRespondToPing', { sourceInterface: 'data' })).status || {};
  }

  async leds() {
    return (await this.call('LEDs.LED', 'get')).status || {};
  }

  async latestFirmware() {
    return (await this.call('WebuiupgradeService', 'getLatestVersion')).data || {};
  }

  /**
   * Scheduler.getCompleteSchedules.
   * @param {string} kind "ToD" (per-device internet access) or "WLAN" (Wi-Fi schedule)
   */
  async schedules(kind) {
    const res = await this.call('Scheduler', 'getCompleteSchedules', { type: kind });
    return ((res.data || {}).scheduleInfo) || [];
  }

  async portForwards(origin) {
    return (await this.call('Firewall', 'getPortForwarding', { origin })).status || {};
  }

  async pinholes() {
    return (await this.call('Firewall', 'getPinhole')).status || {};
  }

  async dmz() {
    return (await this.call('Firewall', 'getDMZ')).status || {};
  }

  async wps(vap) {
    return (await this.call(`NeMo.Intf.${vap}.WPS`, 'get')).status || {};
  }

  async ping(host, ipVersion = 'IPv4') {
    const res = await this.call('IPPingDiagnostics', 'execDiagnostic', {
      ipHost: host,
      ProtocolVersion: ipVersion,
    });
    return res.status || {};
  }

  async staticLeases() {
    return (await this.call('DHCPv4.Server.Pool.default', 'getStaticLeases')).status || [];
  }

  async dhcpPool(pool = 'default') {
    const res = await this.call('DHCPv4.Server', 'getDHCPServerPool', { id: pool });
    return ((res.status || {})[pool]) || {};
  }

  async netmaster() {
    return (await this.call('NetMaster', 'get')).status || {};
  }

  async dyndnsHosts() {
    return (await this.call('DynDNS', 'getHosts')).status || [];
  }

  async scanResults(radio) {
    return (await this.call(`NeMo.Intf.${radio}`, 'getScanResults')).status || [];
  }

  /** update=true makes the radio measure again (as the web UI's refresh). */
  async spectrum(radio, update = false) {
    return (await this.call(`NeMo.Intf.${radio}`, 'getSpectrumInfo', { update })).status || [];
  }

  async steering() {
    return (await this.call('SSW.Steering.MasterConfig', 'get')).status || {};
  }

  /** Wi-Fi extenders known to the box. */
  async extenders() {
    const res = await this.call('Devices', 'get', {
      expression: 'not interface and not self and ssw',
      flags: 'alternatives',
    });
    return res.status || [];
  }

  async ethPorts() {
    const res = await this.call('NeMo.Intf.lan', 'getMIBs', { mibs: 'eth' });
    return (res.status || {}).eth || {};
  }

  async lowerInterface(port) {
    const res = await this.call(`NeMo.Intf.${port}`, 'getMIBs', { mibs: 'base' });
    const lower = (((res.status || {}).base || {})[port] || {}).LLIntf || {};
    return Object.keys(lower)[0] || null;
  }

  async bridgeMembers(bridge) {
    return (await this.call(`NeMo.Intf.${bridge}`, 'getIntfs', { traverse: 'down' })).status || [];
  }

  async stp(bridge) {
    return Boolean(((await this.call(`NeMo.Intf.${bridge}`, 'get')).status || {}).STPEnable);
  }

  async ipv6Delegation() {
    return (
      (await this.call('NetMaster.LAN.default.Bridge.lan.IPv6.lan.DHCPv6', 'get')).status || {}
    );
  }

  async voice(method) {
    return (await this.call('VoiceService.VoiceApplication', method)).status;
  }

  async sipConntrack() {
    return (await this.call('Firewall.ConnectionTracking.SIP', 'get')).status || {};
  }

  async passwordRecovery() {
    return (await this.call('PasswordRecovery', 'get')).status || {};
  }

  async wanModes() {
    return String((await this.call('NMC', 'getWanModeList')).status || '')
      .split(';')
      .filter((m) => m);
  }

  // --- writes (same calls as the KPN web UI) --------------------------------

  async setWifi(enable) {
    await this.call('NMC.Wifi', 'set', { Enable: enable });
    for (const [radio, vap] of RADIO_LIST) {
      await this.setRadio(radio, vap, enable);
    }
  }

  async setRadio(radio, vap, enable) {
    await this.call(`NeMo.Intf.${radio}`, 'set', { Enable: enable });
    if (enable) {
      await this.call(`NeMo.Intf.${vap}`, 'set', { PersistentEnable: true });
    }
  }

  async setGuestWifi(enable, vaps) {
    const state = { Enable: enable, PersistentEnable: enable, Status: enable };
    const penable = {};
    for (const vap of vaps) penable[vap] = state;
    await this.call('NeMo.Intf.lan', 'setWLANConfig', { mibs: { penable } });
  }

  async setVapEnabled(vaps, enable) {
    await this.setGuestWifi(enable, vaps);
  }

  async setGuestTimeLimit(hours) {
    if (hours) {
      await this.call('NMC.WlanTimer', 'setActivationTimer', { Timeout: hours, InterfaceName: 'guest' });
    } else {
      await this.call('NMC.WlanTimer', 'disableActivationTimer', { InterfaceName: 'guest' });
    }
  }

  /**
   * @param {string} radio "rad2g0" / "rad5g0"
   * @param {number|null} channel null = automatic channel selection
   */
  async setChannel(radio, channel, bandwidth, standards) {
    const cfg = {
      AutoChannelEnable: channel === null || channel === undefined,
      OperatingChannelBandwidth: bandwidth,
      OperatingStandards: standards,
    };
    if (channel !== null && channel !== undefined) cfg.Channel = channel;
    await this.call(`NeMo.Intf.${radio}`, 'setWLANConfig', { mibs: { wlanradio: { [radio]: cfg } } });
  }

  async setFirewallLevel(level) {
    await this.call('Firewall', 'setFirewallLevel', { level });
    await this.call('Firewall', 'setFirewallIPv6Level', { level });
  }

  async setLedBrightness(names, brightness) {
    for (const name of names) {
      await this.call(`LEDs.LED.${name}`, 'set', { Brightness: brightness });
    }
  }

  async reboot() {
    await this.call('NMC', 'reboot');
  }

  /**
   * Block/allow a device, exactly like the web UI's parental control
   * "Block"/"Allow".
   */
  async setInternetAccess(mac, allowed) {
    const id = String(mac).toUpperCase();
    if (allowed) {
      await this.call('Scheduler', 'overrideSchedule', { type: 'ToD', ID: id, override: 'Enable' });
      await this.call('Scheduler', 'removeSchedules', { type: 'ToD', ID: [id] });
    } else {
      await this.call('Scheduler', 'addSchedule', {
        type: 'ToD',
        info: {
          base: 'Weekly',
          def: 'Enable',
          ID: id,
          schedule: [],
          enable: true,
          override: 'Disable',
        },
      });
    }
  }

  /** Re-send the whole rule with a new enable flag (the web UI's editIPv4Rules). */
  async setPortForward(rule, enable) {
    await this.call('Firewall', 'setPortForwarding', {
      id: rule.Id,
      internalPort: rule.InternalPort || '',
      externalPort: rule.ExternalPort || '',
      destinationIPAddress: rule.DestinationIPAddress || '',
      enable,
      persistent: true,
      protocol: rule.Protocol || '',
      description: rule.Description || '',
      sourceInterface: 'data',
      origin: 'webui',
      destinationMACAddress: '',
      sourcePrefix: rule.SourcePrefix || '',
    });
  }

  async addPortForward(name, externalPort, internalPort, ip, protocol, enable, sourcePrefix = '') {
    await this.call('Firewall', 'setPortForwarding', {
      id: name,
      internalPort,
      externalPort,
      destinationIPAddress: ip,
      enable,
      persistent: true,
      protocol,
      description: name,
      sourceInterface: 'data',
      origin: 'webui',
      destinationMACAddress: '',
      sourcePrefix,
    });
  }

  async deletePortForward(ruleId, ip) {
    await this.call('Firewall', 'deletePortForwarding', {
      id: ruleId,
      origin: 'webui',
      destinationIPAddress: ip,
    });
  }

  async setPinhole(pinholeId, enable) {
    await this.call('Firewall', 'setPinhole', { id: pinholeId, enable });
  }

  async addPinhole(description, port, ip, protocol, enable) {
    await this.call('Firewall', 'setPinhole', {
      origin: 'webui',
      sourceInterface: 'data',
      sourcePort: '',
      destinationPort: port,
      destinationIPAddress: ip,
      protocol,
      ipversion: 6,
      enable,
      description,
      persistent: true,
    });
  }

  async deletePinhole(pinholeId) {
    await this.call('Firewall', 'deletePinhole', { id: pinholeId, origin: 'webui' });
  }

  async setDmz(ip) {
    await this.call('Firewall', 'setDMZ', {
      id: 'webui',
      sourceInterface: 'data',
      destinationIPAddress: ip,
      enable: true,
    });
  }

  async clearDmz() {
    await this.call('Firewall', 'deleteDMZ', { id: 'webui' });
  }

  async setCustomRule(ruleId, chain, action, destinationPort, sourcePort, destination, source, protocol, ipversion, enable) {
    await this.call('Firewall', 'setCustomRule', {
      id: ruleId,
      chain,
      action,
      destinationPort,
      sourcePort,
      destinationPrefix: destination,
      sourcePrefix: source,
      protocol,
      ipversion,
      enable,
    });
  }

  async deleteCustomRule(ruleId, chain) {
    await this.call('Firewall', 'deleteCustomRule', { id: ruleId, chain });
  }

  async setChainPolicy(chain, policy) {
    await this.call('Firewall', 'setChainPolicy', { chain, policy });
  }

  async setRespondToPing(enable) {
    await this.call('Firewall', 'setRespondToPing', {
      sourceInterface: 'data',
      service_enable: { enableIPv4: enable, enableIPv6: enable },
    });
  }

  async setUpnp(enable) {
    await this.call('Firewall', 'set', { UpnpPortForwardingEnable: enable });
  }

  async setWifiSchedule(enable) {
    await this.call('Scheduler', 'enableSchedule', { type: 'WLAN', ID: 'wl0', enable });
  }

  async setSchedule(kind, scheduleId, ranges) {
    await this.call('Scheduler', 'addSchedule', {
      type: kind,
      info: {
        base: 'Weekly',
        def: 'Enable',
        ID: scheduleId,
        schedule: ranges,
        enable: true,
        override: '',
      },
    });
  }

  async removeSchedule(kind, scheduleId) {
    await this.call('Scheduler', 'removeSchedules', { type: kind, ID: [scheduleId] });
  }

  async setWps(vaps, enable) {
    for (const vap of vaps) {
      await this.call(`NeMo.Intf.${vap}.WPS`, 'set', { Enable: enable });
    }
  }

  async startWpsPairing() {
    await this.call('NMC.Wifi', 'startPairing', { clientPIN: '' });
  }

  async stopWpsPairing() {
    await this.call('NMC.Wifi', 'stopPairing');
  }

  async setSsidVisible(vaps, visible) {
    const wlanvap = {};
    for (const vap of vaps) wlanvap[vap] = { SSIDAdvertisementEnabled: visible };
    await this.call('NeMo.Intf.lan', 'setWLANConfig', { mibs: { wlanvap } });
  }

  async setGuestBandwidth(kbps) {
    await this.call('NMC.Guest', 'set', { BandwidthLimitation: String(kbps) });
  }

  async setWifiNetwork(vaps, ssid, password, security, pmf, enable = null) {
    const securityObj = { ModeEnabled: security, KeyPassPhrase: password, MFPConfig: pmf };
    const mibs = { wlanvap: {} };
    for (const vap of vaps) {
      mibs.wlanvap[vap] = { SSID: ssid, Security: securityObj };
    }
    if (enable !== null && enable !== undefined) {
      const state = { Enable: enable, PersistentEnable: enable, Status: enable };
      mibs.penable = {};
      for (const vap of vaps) mibs.penable[vap] = state;
    }
    await this.call('NeMo.Intf.lan', 'setWLANConfig', { mibs });
  }

  async setLegacyRates(enable) {
    await this.call('NeMo.Intf.rad2g0', 'set', {
      OperationalDataTransmitRates: enable ? RATES_WITH_11B : RATES_WITHOUT_11B,
    });
  }

  async setSteeringSync(enable) {
    await this.call('SSW.Steering.MasterConfig', 'set', { SyncEnableField: enable });
  }

  async setLocalWifiDisabled(disabled) {
    await this.call('NMC.Wifi', 'set', { DisableLocalWiFi: disabled });
  }

  async addStaticLease(mac, ip) {
    await this.call('DHCPv4.Server.Pool.default', 'addStaticLease', {
      MACAddress: mac,
      IPAddress: ip,
    });
  }

  async deleteStaticLease(mac) {
    await this.call('DHCPv4.Server.Pool.default', 'deleteStaticLease', { MACAddress: mac });
  }

  /** bridge "lan" or "guest"; settings use the web UI's setIPv4 parameter names. */
  async setLanIpv4(bridge, settings) {
    await this.call(`NetMaster.LAN.default.Bridge.${bridge}`, 'setIPv4', settings);
  }

  async setHostname(hostname) {
    await this.call('NetMaster.LAN.default.Bridge.lan', 'setHostName', {
      Key: 'default',
      HostName: hostname,
      IPVersion: 0,
    });
  }

  async setDomain(domain) {
    await this.call('NetMaster.LAN.default.Bridge.lan', 'set', { DomainName: domain });
  }

  async setIpv6Mode(mode) {
    await this.call('NetMaster', 'set', { EnableIPv6: 1, IPv6PrefixMode: mode });
  }

  async setStp(bridge, enable) {
    await this.call(`NeMo.Intf.${bridge}`, 'set', { STPEnable: enable });
  }

  async setPortSpeed(lower, speed) {
    await this.call(`NeMo.Intf.${lower}`, 'set', { MaxBitRateEnabled: speed });
  }

  async setPortDuplex(lower, mode) {
    await this.call(`NeMo.Intf.${lower}`, 'set', { DuplexModeEnabled: mode });
  }

  /** network: "lan" (home) or "guest". Same remove-then-add as the web UI. */
  async setPortNetwork(port, network) {
    const other = network === 'lan' ? 'guest' : 'lan';
    await this.call(`NetMaster.LAN.default.Bridge.${other}`, 'removeIntf', { Intf: port });
    await this.call(`NetMaster.LAN.default.Bridge.${network}`, 'addIntf', { Intf: port });
  }

  async setIpv6Delegation(enable) {
    await this.call('NetMaster.LAN.default.Bridge.lan', 'setIPv6Configuration', {
      Name: 'lan',
      DHCPIAPDEnable: enable,
    });
  }

  async setIpv6DelegationLength(bridge, length) {
    await this.call(`NetMaster.LAN.default.Bridge.${bridge}.IPv6.${bridge}.DHCPv6`, 'set', {
      IAPDPrefixLength: length,
    });
  }

  async setSipConntrack(enable) {
    await this.call('Firewall.ConnectionTracking.SIP', 'set', { Enable: enable });
  }

  async dyndnsAdd(service, hostname, username, password) {
    await this.call('DynDNS', 'addHost', {
      service,
      username,
      hostname,
      password,
    });
  }

  async dyndnsDelete(hostname) {
    await this.call('DynDNS', 'delHost', { hostname });
  }

  async dyndnsEnable(enable) {
    await this.call('DynDNS', 'setGlobalEnable', { enable });
  }

  async renameDevice(mac, name) {
    await this.call(`Devices.Device.${mac}`, 'setName', { name });
  }

  async setDeviceType(mac, deviceType) {
    await this.call(`Devices.Device.${mac}`, 'setType', { type: deviceType });
  }

  async removeDevice(mac) {
    await this.call('Devices', 'destroyDevice', { key: mac });
  }

  async setMacFilter(vaps, whitelist, macs) {
    const entries = {};
    macs.forEach((mac, i) => {
      entries[String(i + 1)] = { MACAddress: mac };
    });
    const mode = whitelist ? 'WhiteList' : 'Off';
    const wlanvap = {};
    for (const vap of vaps) {
      wlanvap[vap] = { MACFiltering: { Mode: mode, Entry: entries } };
    }
    await this.call('NeMo.Intf.lan', 'setWLANConfig', { mibs: { wlanvap } });
  }

  async changeAdminPassword(current, next) {
    await this.call('UserManagement', 'changePasswordSec', {
      name: 'admin',
      password: next,
      old_password: current,
    });
    this._password = next;
  }

  async ringPhones() {
    await this.call('VoiceService.VoiceApplication', 'ring');
  }

  async setPhoneLine(trunk, line, number, user, password, registrar, proxy, domain) {
    await this.call('VoiceService.VoiceApplication', 'setTrunk', {
      trunk: {
        name: trunk,
        enable: 'Enabled',
        sip: {
          registrarServer: registrar,
          outboundProxyServer: proxy,
          userAgentDomain: domain,
        },
        rtp: {},
        trunk_lines: [
          {
            name: line,
            groupId: `G${number}`,
            enable: 'Enabled',
            directoryNumber: number,
            authUserName: user,
            authPassword: password,
          },
        ],
      },
    });
  }

  async clearPhoneLine(trunk, line) {
    await this.call('VoiceService.VoiceApplication', 'setTrunk', {
      trunk: {
        name: trunk,
        enable: 'Disabled',
        sip: { registrarServer: '', outboundProxyServer: '', userAgentDomain: '' },
        rtp: {},
        trunk_lines: [
          {
            name: line,
            groupId: '',
            enable: 'Disabled',
            directoryNumber: '',
            authUserName: '',
            authPassword: '',
          },
        ],
      },
    });
  }

  async setPhoneLineEnabled(trunk, line, enable) {
    await this.call('VoiceService.VoiceApplication', 'setTrunk', {
      trunk: {
        name: trunk,
        trunk_lines: [{ name: line, enable: enable ? 'Enabled' : 'Disabled' }],
      },
    });
  }

  async setIncomingPhones(group, handsets) {
    await this.call('VoiceService.VoiceApplication', 'setGroups', {
      groups: [{ group_id: group, ep_names: handsets }],
    });
  }

  async setOutgoingLine(handset, number, trunkLine) {
    await this.call('VoiceService.VoiceApplication', 'setHandset', {
      line: {
        line: handset,
        directoryNumber: number,
        outgoingTrunkLine: trunkLine,
        name: handset,
      },
    });
  }

  async startPasswordRecovery() {
    await this.call('PasswordRecovery', 'start');
  }

  async resetAdminPassword() {
    await this.call('NMC.GroupFunction', 'ResetAdminPassword');
  }

  async setWanMode(mode, username = '', password = '') {
    await this.call('NMC', 'setWanMode', { WanMode: mode, Username: username, Password: password });
  }

  async shutdown() {
    await this.call('NMC', 'shutdown', { reason: 'Homey' });
  }

  async factoryReset() {
    await this.call('NMC', 'factoryReset');
  }

  async installFirmware() {
    await this.call('WebuiupgradeService', 'upgrade');
  }

  /**
   * The box's own description of an object: its functions (with arguments),
   * parameters and children.
   */
  async describe(path) {
    return this._enqueue(async () => {
      if (!this._context) await this.login();
      const url = `http://${this._host}/sysbus/${path.replace(/\./g, '/')}?_restDepth=0`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this._timeout * 1000);
      try {
        const resp = await fetch(url, { headers: this._headers(), signal: controller.signal });
        const data = await resp.json();
        if (!data || typeof data !== 'object' || !('objectInfo' in data)) {
          throw new KPNBoxNotFound(`describe ${path}: ${JSON.stringify(data)}`);
        }
        return {
          object: `${data.objectInfo.keyPath || ''}.${data.objectInfo.key || ''}`,
          functions: Object.fromEntries(
            (data.functions || []).map((f) => [
              f.name,
              (f.arguments || []).map((a) => a.name),
            ]),
          ),
          parameters: Object.fromEntries(
            (data.parameters || []).map((p) => [p.name, p.value]),
          ),
          children: (data.children || []).map((c) => (c.objectInfo || {}).key),
        };
      } catch (err) {
        if (err instanceof KPNBoxNotFound) throw err;
        if (err && err.name === 'AbortError') {
          throw new KPNBoxError(`describe ${path} timed out`);
        }
        throw new KPNBoxError(`describe ${path} failed: ${err.message}`);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  // --- event channel (long-poll; deliberately outside the call lock) --------

  _eventHeaders() {
    if (!this._context) throw new KPNBoxError('Not logged in');
    return this._headers();
  }

  async openEventChannel(handlers) {
    if (!this._context) await this.call('DeviceInfo', 'get'); // logs in
    const events = handlers.map((h) => ({ handler: h }));
    const [data] = await this._post(
      { service: 'eventmanager', method: 'open_channel', parameters: { events } },
      this._eventHeaders(),
    );
    const channel = (data.status || {}).channelid;
    if (channel === undefined || channel === null) {
      if ((data.errors || []).some((e) => e.error === ERROR_PERMISSION_DENIED)) {
        this._context = null;
      }
      throw new KPNBoxError(`open_channel failed: ${JSON.stringify(data)}`);
    }
    // Events only flow after an explicit subscribe
    await this._post(
      {
        service: 'eventmanager',
        method: 'subscribe',
        parameters: { channelid: channel, events },
      },
      this._eventHeaders(),
    );
    return channel;
  }

  /** Waits up to ~timeout s on the box side; returns [] when nothing happened. */
  async getEvents(channel, handlers, timeout = 45) {
    const events = handlers.map((h) => ({ handler: h }));
    const [data] = await this._post(
      {
        events,
        eventsVersionToUse: 1,
        service: 'eventmanager',
        method: 'get_events',
        parameters: { channelid: channel, events: [] },
      },
      this._eventHeaders(),
      timeout,
    );
    if (data.errors) {
      if (data.errors.some((e) => e.error === ERROR_PERMISSION_DENIED)) {
        this._context = null; // expired; the next call/open logs in again
      }
      throw new KPNBoxError(`get_events: ${JSON.stringify(data.errors)}`);
    }
    return (data.status || {}).events || [];
  }
}

KPNBoxAPI.CONTENT_TYPE = CONTENT_TYPE;
KPNBoxAPI.ERROR_PERMISSION_DENIED = ERROR_PERMISSION_DENIED;
KPNBoxAPI.ERROR_NOT_FOUND = ERROR_NOT_FOUND;
KPNBoxAPI.RADIO_LIST = RADIO_LIST;
KPNBoxAPI.KPNBoxError = KPNBoxError;
KPNBoxAPI.KPNBoxAuthError = KPNBoxAuthError;
KPNBoxAPI.KPNBoxNotFound = KPNBoxNotFound;

module.exports = KPNBoxAPI;
