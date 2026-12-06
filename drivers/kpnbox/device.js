'use strict';

const Homey = require('homey');
const KPNBoxAPI = require('../../lib/KPNBoxAPI');

const DEFAULT_POLL_INTERVAL = 30;

// Same device expressions as the Home Assistant integration
const DEVICE_EXPRESSION = {
  wifi: 'wifi && (edev || hnid) and .PhysAddress!=""',
  eth: 'eth && (edev || hnid) and .PhysAddress!=""',
};

// Radio key -> [NeMo radio, private VAP]
const RADIOS = {
  '2g': ['rad2g0', 'vap2g0priv'],
  '5g': ['rad5g0', 'vap5g0priv'],
};

const GUEST_VAPS = ['vap2g0guest', 'vap5g0guest'];

class KPNBoxDevice extends Homey.Device {
  async onInit() {
    this._api = null;
    this._timer = null;
    this._polling = false;
    this._lastConnectivity = null;
    this._disconnectedSince = null;
    this._lastDisconnectedForMinute = 0;

    try {
      this._api = this._createApi();
    } catch (err) {
      this.error('Cannot create API client:', err.message);
      this.setUnavailable(this.homey.__('error.not_connected') || 'Not connected. Open the device settings and enter host and password.');
    }

    this.registerCapabilityListener('onoff', async (value) => {
      await this._requireApi().setWifi(value === true);
      await this._poll();
    });

    this.registerCapabilityListener('guest_wifi', async (value) => {
      await this._requireApi().setGuestWifi(value === true, this._guestVapNames());
      await this._poll();
    });

    this.registerCapabilityListener('ssid_visible', async (value) => {
      await this.setSsidVisible(value === true);
      await this._poll();
    });

    this.registerCapabilityListener('guest_ssid_visible', async (value) => {
      await this.setGuestSsidVisible(value === true);
      await this._poll();
    });

    await this._poll();
    this._startPolling();
    this.log(`KPN Box device ${this.getName()} initialized (host: ${this._api.host})`);
  }

  async onUninit() {
    this._stopPolling();
    if (this._api) {
      const api = this._api;
      this._api = null;
      api.logout().catch(() => {});
    }
  }

  async onDeleted() {
    this._stopPolling();
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    if (changedKeys.includes('host') || changedKeys.includes('username') || changedKeys.includes('password')) {
      this._stopPolling();
      this._api = this._createApi(newSettings);
      await this._poll();
      this._startPolling();
      return this.homey.__('settings.saved_reconnected') || 'Settings saved, reconnected to the box';
    }
    if (changedKeys.includes('poll_interval')) {
      this._stopPolling();
      this._startPolling();
    }
  }

  // --- setup helpers ---------------------------------------------------------

  _createApi(settings) {
    const s = settings || this.getSettings();
    const host = String(s.host || '192.168.2.254').trim();
    const username = String(s.username || 'admin').trim();
    const password = String(s.password || '');
    return new KPNBoxAPI({ host, username, password });
  }

  _pollIntervalMs() {
    const interval = Number(this.getSetting('poll_interval')) || DEFAULT_POLL_INTERVAL;
    return Math.min(Math.max(interval, 10), 3600) * 1000;
  }

  _startPolling() {
    this._stopPolling();
    this._timer = this.homey.setInterval(() => {
      this._poll().catch((err) => this.error('Poll failed:', err.message));
    }, this._pollIntervalMs());
  }

  _stopPolling() {
    if (this._timer) {
      this.homey.clearInterval(this._timer);
      this._timer = null;
    }
  }

  _guestVapNames() {
    const vaps = this._lastGuestVaps || {};
    const names = Object.keys(vaps).filter((v) => GUEST_VAPS.includes(v));
    return names.length > 0 ? names : GUEST_VAPS.slice();
  }

  // --- polling ---------------------------------------------------------------

  async _poll() {
    if (this._polling) return; // don't overlap polls
    this._polling = true;
    try {
      if (!this._api) this._api = this._createApi();
      const api = this._api;
      const [info, wan, wifi, privVaps, guestVaps, devices, firewallLevel, eth] = await Promise.all([
        api.deviceInfo(),
        api.wanStatus(),
        api.wifiStatus().catch(() => ({})),
        api.privateVaps().catch(() => ({})),
        api.guestVaps().catch(() => ({})),
        api.devices(DEVICE_EXPRESSION).catch(() => ({})),
        api.firewallLevel().catch(() => null),
        api.ethPorts().catch(() => ({})),
      ]);

      this._lastGuestVaps = guestVaps;

      // Wi-Fi master switch
      await this.setCapabilityValue('onoff', wifi.Enable === true);

      // Internet connectivity
      const connected = wan.ConnectionState === 'Connected' && wan.LinkState === 'up';
      await this.setCapabilityValue('alarm_connectivity', connected);
      if (this._lastConnectivity !== null && this._lastConnectivity !== connected) {
        const card = this.homey.flow.getTriggerCard(
          connected ? 'internet_connected' : 'internet_disconnected',
        );
        card.trigger(this, {}).catch((err) => this.error('Trigger failed:', err.message));
      }
      this._lastConnectivity = connected;

      // Track how long the internet has been continuously down, and fire
      // internet_disconnected_for once per whole minute crossed. Homey matches
      // the state against each flow's "minutes" argument.
      if (connected) {
        this._disconnectedSince = null;
        this._lastDisconnectedForMinute = 0;
      } else {
        const now = Date.now();
        if (this._disconnectedSince === null) {
          this._disconnectedSince = now;
          this._lastDisconnectedForMinute = 0;
        }
        const elapsedMinutes = Math.floor((now - this._disconnectedSince) / 60000);
        const card = this.homey.flow.getTriggerCard('internet_disconnected_for');
        while (this._lastDisconnectedForMinute < elapsedMinutes) {
          this._lastDisconnectedForMinute += 1;
          const minutes = this._lastDisconnectedForMinute;
          card.trigger(this, { minutes }, { minutes })
            .catch((err) => this.error('Trigger failed:', err.message));
        }
      }

      // Guest Wi-Fi
      const guestOn = Object.values(guestVaps).some((v) => v && v.Enable === true);
      await this.setCapabilityValue('guest_wifi', guestOn);

      // WAN / system info
      await this.setCapabilityValue('wan_ip', wan.IPAddress || null);
      await this.setCapabilityValue('wan_state', wan.ConnectionState || null);
      await this.setCapabilityValue('wan_gateway', wan.Gateway || wan.DefaultGateway || null);
      const dns = wan.DNS || wan.DNSServers || null;
      const dnsList = Array.isArray(dns) ? dns : (dns ? [dns] : []);
      const dnsLabel = dnsList.length === 0 ? null
        : dnsList.length === 1 ? String(dnsList[0])
        : `${dnsList[0]} (+${dnsList.length - 1})`;
      await this.setCapabilityValue('wan_dns', dnsLabel);
      const v6 = wan.IPv6Prefix || wan.IPAddressV6 || null;
      await this.setCapabilityValue('wan_ipv6_prefix', v6 ? String(v6).replace(/::0*$/, '::') : null);
      await this.setCapabilityValue('firmware_version', info.SoftwareVersion || null);
      await this.setCapabilityValue('uptime', typeof info.UpTime === 'number' ? info.UpTime : null);

      // LAN port link status, compact: "eth0:up eth1:down ..."
      const lanPorts = Object.entries(eth || {})
        .map(([port, p]) => `${port}:${(p.Status || p.LinkStatus || '?').toLowerCase()}`)
        .join(' ');
      await this.setCapabilityValue('lan_ports', lanPorts || null);

      // SSID visibility
      const privList = Object.values(privVaps || {});
      await this.setCapabilityValue('ssid_visible', privList.length === 0 || privList.some((v) => v && v.SSIDAdvertisementEnabled !== false));
      const guestList = Object.values(guestVaps || {});
      await this.setCapabilityValue('guest_ssid_visible', guestList.length === 0 || guestList.some((v) => v && v.SSIDAdvertisementEnabled !== false));

      // Main SSID (first private VAP of the detected radios)
      let ssid = null;
      for (const [, vap] of Object.values(RADIOS)) {
        if (privVaps[vap] && privVaps[vap].SSID) {
          ssid = privVaps[vap].SSID;
          break;
        }
      }
      if (!ssid) {
        const first = Object.values(privVaps)[0];
        ssid = first && first.SSID ? first.SSID : null;
      }
      await this.setCapabilityValue('ssid', ssid);

      // Device counts
      let connectedCount = 0;
      let wifiCount = 0;
      let wiredCount = 0;
      for (const [link, list] of Object.entries(devices)) {
        for (const dev of list || []) {
          if (dev.Active) {
            connectedCount++;
            if (link === 'wifi') wifiCount++;
            if (link === 'eth') wiredCount++;
          }
        }
      }
      await this.setCapabilityValue('connected_devices', connectedCount);
      await this.setCapabilityValue('wifi_clients', wifiCount);
      await this.setCapabilityValue('wired_clients', wiredCount);

      // Firewall level
      await this.setCapabilityValue('firewall_level', firewallLevel || null);

      // Store some basics for diagnostics
      await this.setStoreValue('serial', info.SerialNumber || null).catch(() => {});
      await this.setStoreValue('model', info.ProductClass || null).catch(() => {});
      await this.setStoreValue('uptime_s', typeof info.UpTime === 'number' ? info.UpTime : null).catch(() => {});

      await this.setAvailable();
    } catch (err) {
      this.error('Poll error:', err.message);
      if (err.name === 'KPNBoxAuthError') {
        await this.setUnavailable(this.homey.__('error.login_failed') || 'Login failed. Check the credentials in the device settings.');
      } else {
        await this.setUnavailable(err.message || 'Box unreachable');
      }
    } finally {
      this._polling = false;
    }
  }

  // --- flow action methods ---------------------------------------------------

  async reboot() {
    await this._requireApi().reboot();
    this.log('Reboot requested');
  }

  async setFirewallLevel(level) {
    await this._requireApi().setFirewallLevel(level);
    this.log(`Firewall level set to ${level}`);
    await this._poll();
  }

  async startWpsPairing() {
    await this._requireApi().startWpsPairing();
    this.log('WPS pairing started');
  }

  async stopWpsPairing() {
    await this._requireApi().stopWpsPairing();
    this.log('WPS pairing stopped');
  }

  async setRadioBand(band, enabled) {
    const entry = RADIOS[band];
    if (!entry) throw new Error(`Unknown radio band: ${band}`);
    await this._requireApi().setRadio(entry[0], entry[1], enabled === true);
    this.log(`Wi-Fi ${band} ${enabled ? 'enabled' : 'disabled'}`);
    await this._poll();
  }

  async setWifiChannel(band, channel, bandwidth, standards) {
    const entry = RADIOS[band];
    if (!entry) throw new Error(`Unknown radio band: ${band}`);
    const ch = Number(channel);
    await this._requireApi().setChannel(
      entry[0],
      Number.isFinite(ch) && ch > 0 ? ch : null,
      bandwidth || undefined,
      standards || undefined,
    );
    this.log(`Wi-Fi ${band} channel set to ${Number.isFinite(ch) && ch > 0 ? ch : 'auto'}`);
    await this._poll();
  }

  async setGuestTimeLimit(hours) {
    const h = Number(hours) || 0;
    await this._requireApi().setGuestTimeLimit(h);
    this.log(`Guest Wi-Fi time limit ${h > 0 ? `set to ${h}h` : 'disabled'}`);
  }

  async setUpnp(enabled) {
    await this._requireApi().setUpnp(enabled === true);
    this.log(`UPnP ${enabled ? 'enabled' : 'disabled'}`);
  }

  async setRespondToPing(enabled) {
    await this._requireApi().setRespondToPing(enabled === true);
    this.log(`Respond to ping on WAN ${enabled ? 'enabled' : 'disabled'}`);
  }

  async setWifiSchedule(enabled) {
    await this._requireApi().setWifiSchedule(enabled === true);
    this.log(`Wi-Fi schedule ${enabled ? 'enabled' : 'disabled'}`);
  }

  async addPortForward(name, externalPort, internalPort, ip, protocol, enabled) {
    await this._requireApi().addPortForward(
      String(name),
      Number(externalPort),
      Number(internalPort),
      String(ip),
      String(protocol || 'TCP'),
      enabled !== false,
    );
    this.log(`Port forward added: ${protocol || 'TCP'} ${externalPort} -> ${ip}:${internalPort}`);
  }

  /** Port forwarding rules as autocomplete options for the delete_port_forward card. */
  async listPortForwardsForAutocomplete() {
    const api = this._requireApi();
    const result = await api.portForwards('webui').catch(() => ({}));
    const list = Array.isArray(result)
      ? result
      : Object.entries(result).map(([id, r]) => ({ Id: id, ...r }));
    return list
      .filter((r) => r && (r.Id || r.id))
      .map((r) => {
        const id = String(r.Id || r.id);
        const ip = r.DestinationIPAddress || '';
        return {
          name: `${r.Description || id} (${r.Protocol || ''} ${r.ExternalPort || ''} -> ${ip}:${r.InternalPort || ''})`,
          id: `${id}|${ip}`,
        };
      });
  }

  async deletePortForward(rule) {
    const [id, ip] = String(rule).split('|');
    await this._requireApi().deletePortForward(id, ip);
    this.log(`Port forward ${id} deleted`);
  }

  async setDmz(ip) {
    const api = this._requireApi();
    const target = String(ip || '').trim();
    if (target) {
      await api.setDmz(target);
      this.log(`DMZ set to ${target}`);
    } else {
      await api.clearDmz();
      this.log('DMZ cleared');
    }
  }

  async setMacFilter(mode, macs) {
    const list = String(macs || '').split(',').map((m) => m.trim()).filter(Boolean);
    await this._requireApi().setMacFilter(['vap2g0priv', 'vap5g0priv'], mode === 'whitelist', list);
    this.log(`Wi-Fi MAC filter set to ${mode} (${list.length} entries)`);
  }

  async renameDevice(mac, name) {
    await this._requireApi().renameDevice(mac.id || mac, String(name));
    this.log(`Device renamed to ${name}`);
  }

  async ringPhones() {
    await this._requireApi().ringPhones();
    this.log('Phones ringing');
  }

  async checkFirmware() {
    const info = await this._requireApi().latestFirmware();
    this.log(`Latest firmware: ${JSON.stringify(info).slice(0, 300)}`);
    return info;
  }

  async installFirmware() {
    await this._requireApi().installFirmware();
    this.log('Firmware upgrade started');
  }

  async setSsidVisible(value) {
    const api = this._requireApi();
    const vaps = Object.values(RADIOS).map(([, vap]) => vap);
    for (const vap of vaps) {
      await api.call(`NeMo.Intf.${vap}`, 'set', { SSIDAdvertisementEnabled: value === true });
    }
    this.log(`SSID broadcast ${value ? 'enabled' : 'disabled'}`);
  }

  async setGuestSsidVisible(value) {
    const api = this._requireApi();
    for (const vap of this._guestVapNames()) {
      await api.call(`NeMo.Intf.${vap}`, 'set', { SSIDAdvertisementEnabled: value === true });
    }
    this.log(`Guest SSID broadcast ${value ? 'enabled' : 'disabled'}`);
  }

  async setExtraVap(vap, enabled) {
    const name = String(vap || '').trim();
    if (!name) throw new Error('VAP name is required');
    await this._requireApi().setVapEnabled([name], enabled === true);
    this.log(`Extra VAP ${name} ${enabled ? 'enabled' : 'disabled'}`);
    await this._poll();
  }

  async setInternetAccess(mac, allowed) {
    await this._requireApi().setInternetAccess(mac, allowed);
    this.log(`Internet access for ${mac} ${allowed ? 'allowed' : 'blocked'}`);
  }

  /** Generic escape hatch: call any sysbus method, like the HA "call" action. */
  async callMethod(service, method, parametersJson) {
    let parameters = {};
    if (parametersJson && String(parametersJson).trim()) {
      try {
        parameters = JSON.parse(parametersJson);
      } catch (err) {
        throw new Error(`Parameters are not valid JSON: ${err.message}`);
      }
    }
    const result = await this._requireApi().call(service, method, parameters);
    this.log(`Called ${service}.${method}: ${JSON.stringify(result).slice(0, 500)}`);
    return result;
  }

  /** Connected devices as autocomplete options for the set_internet_access card. */
  async listDevicesForAutocomplete() {
    const api = this._requireApi();
    const result = await api.devices(DEVICE_EXPRESSION);
    const seen = new Map();
    for (const [link, list] of Object.entries(result)) {
      for (const dev of list || []) {
        const mac = String(dev.PhysAddress || dev.Key || '').toUpperCase();
        if (!mac || seen.has(mac)) continue;
        const name = dev.Name || dev.HostName || mac;
        seen.set(mac, {
          name: `${name} (${mac})${dev.Active ? '' : ' [offline]'}`,
          id: mac,
        });
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  _requireApi() {
    if (!this._api) throw new Error('Not connected to the box');
    return this._api;
  }
}

module.exports = KPNBoxDevice;
