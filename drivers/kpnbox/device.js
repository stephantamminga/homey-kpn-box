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
      const [info, wan, wifi, privVaps, guestVaps, devices, firewallLevel] = await Promise.all([
        api.deviceInfo(),
        api.wanStatus(),
        api.wifiStatus().catch(() => ({})),
        api.privateVaps().catch(() => ({})),
        api.guestVaps().catch(() => ({})),
        api.devices(DEVICE_EXPRESSION).catch(() => ({})),
        api.firewallLevel().catch(() => null),
      ]);

      this._lastGuestVaps = guestVaps;

      // Wi-Fi master switch
      await this.setCapabilityValue('onoff', wifi.Enable === true);

      // Internet connectivity
      const connected = wan.ConnectionState === 'Connected' && wan.LinkState === 'up';
      await this.setCapabilityValue('alarm_connectivity', connected);

      // Guest Wi-Fi
      const guestOn = Object.values(guestVaps).some((v) => v && v.Enable === true);
      await this.setCapabilityValue('guest_wifi', guestOn);

      // WAN / system info
      await this.setCapabilityValue('wan_ip', wan.IPAddress || null);
      await this.setCapabilityValue('wan_state', wan.ConnectionState || null);
      await this.setCapabilityValue('firmware_version', info.SoftwareVersion || null);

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
      for (const [link, list] of Object.entries(devices)) {
        for (const dev of list || []) {
          if (dev.Active) {
            connectedCount++;
            if (link === 'wifi') wifiCount++;
          }
        }
      }
      await this.setCapabilityValue('connected_devices', connectedCount);
      await this.setCapabilityValue('wifi_clients', wifiCount);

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
