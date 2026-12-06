'use strict';

const Homey = require('homey');
const KPNBoxAPI = require('../../lib/KPNBoxAPI');

const FIREWALL_LEVELS = ['Low', 'Medium', 'High', 'Custom'];

const DEVICE_CAPABILITIES = [
  'onoff',
  'alarm_connectivity',
  'guest_wifi',
  'wan_ip',
  'wan_state',
  'firmware_version',
  'ssid',
  'connected_devices',
  'wifi_clients',
  'firewall_level',
];

class KPNBoxDriver extends Homey.Driver {
  async onInit() {
    this.log('KPN Box driver initialized');
    this._registerFlowCards();
  }

  _registerFlowCards() {
    const firewallLevelAutocomplete = async (query) =>
      FIREWALL_LEVELS.filter((l) => l.toLowerCase().includes((query || '').toLowerCase())).map(
        (level) => ({ name: level, id: level }),
      );

    this.homey.flow
      .getActionCard('reboot')
      .registerRunListener(async ({ device }) => device.reboot());

    this.homey.flow
      .getActionCard('set_firewall_level')
      .registerArgumentAutocompleteListener('level', firewallLevelAutocomplete)
      .registerRunListener(async ({ device, level }) => device.setFirewallLevel(level.id));

    this.homey.flow
      .getActionCard('start_wps_pairing')
      .registerRunListener(async ({ device }) => device.startWpsPairing());

    this.homey.flow
      .getActionCard('stop_wps_pairing')
      .registerRunListener(async ({ device }) => device.stopWpsPairing());

    this.homey.flow
      .getActionCard('set_internet_access')
      .registerArgumentAutocompleteListener('mac', async (query, { device }) => {
        const devices = await device.listDevicesForAutocomplete();
        return devices.filter((d) =>
          (d.name || '').toLowerCase().includes((query || '').toLowerCase()),
        );
      })
      .registerRunListener(async ({ device, mac, allowed }) =>
        device.setInternetAccess(mac.id, allowed === true),
      );

    this.homey.flow
      .getActionCard('call_method')
      .registerRunListener(async ({ device, service, method, parameters }) =>
        device.callMethod(service, method, parameters),
      );

    this.homey.flow
      .getConditionCard('internet_connected')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('alarm_connectivity') === true);

    this.homey.flow
      .getConditionCard('firewall_level_is')
      .registerArgumentAutocompleteListener('level', firewallLevelAutocomplete)
      .registerRunListener(async ({ device, level }) => device.getCapabilityValue('firewall_level') === level.id);
  }

  async onPair(session) {
    let credentials = null;
    let boxInfo = null;

    // Called by the built-in login_credentials template
    session.setHandler('login', async ({ username, password }) => {
      username = String(username || '').trim() ||
        String(this.homey.settings.get('default_username') || '').trim() || 'admin';
      password = String(password || '');
      const host = String(this.homey.settings.get('default_host') || '').trim() || '192.168.2.254';
      if (!password) throw new Error(this.homey.__('error.login_failed'));

      const api = new KPNBoxAPI({ host, username, password });
      try {
        await api.login();
        boxInfo = await api.deviceInfo();
      } catch (err) {
        this.error('Pairing: login failed:', err.message);
        if (err instanceof KPNBoxAPI.KPNBoxAuthError) {
          throw new Error(this.homey.__('error.login_failed'));
        }
        throw new Error(
          `${err.message} (${host}) — check the IP address in the KPN Box app settings`,
        );
      }
      credentials = { host, username, password };
      return true;
    });

    // Called automatically by the list_devices template
    session.setHandler('list_devices', async () => {
      if (!credentials) throw new Error('Not connected');
      const serial = boxInfo.SerialNumber || credentials.host;
      const model = [boxInfo.ProductClass, boxInfo.ModelName].filter(Boolean).join(' ');
      const pollInterval = Number(this.homey.settings.get('poll_interval')) || 30;
      return [
        {
          name: model ? `${model} (${serial})` : `KPN Box (${serial})`,
          data: {
            id: String(serial),
          },
          settings: {
            host: credentials.host,
            username: credentials.username,
            password: credentials.password,
            poll_interval: pollInterval,
          },
          capabilities: DEVICE_CAPABILITIES,
        },
      ];
    });
  }
}

module.exports = KPNBoxDriver;
