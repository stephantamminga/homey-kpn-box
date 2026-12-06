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
  'wired_clients',
  'firewall_level',
  'wan_gateway',
  'wan_dns',
  'wan_ipv6_prefix',
  'uptime',
  'lan_ports',
  'ssid_visible',
  'guest_ssid_visible',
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
      .getActionCard('set_radio')
      .registerRunListener(async ({ device, radio, enabled }) => device.setRadioBand(radio, enabled));

    this.homey.flow
      .getActionCard('set_wifi_channel')
      .registerRunListener(async ({ device, radio, channel, bandwidth, standards }) =>
        device.setWifiChannel(radio, channel, bandwidth, standards));

    this.homey.flow
      .getActionCard('set_guest_time_limit')
      .registerRunListener(async ({ device, hours }) => device.setGuestTimeLimit(hours));

    this.homey.flow
      .getActionCard('set_upnp')
      .registerRunListener(async ({ device, enabled }) => device.setUpnp(enabled));

    this.homey.flow
      .getActionCard('set_respond_to_ping')
      .registerRunListener(async ({ device, enabled }) => device.setRespondToPing(enabled));

    this.homey.flow
      .getActionCard('set_wifi_schedule')
      .registerRunListener(async ({ device, enabled }) => device.setWifiSchedule(enabled));

    this.homey.flow
      .getActionCard('add_port_forward')
      .registerRunListener(async ({ device, name, external_port, internal_port, ip, protocol, enabled }) =>
        device.addPortForward(name, external_port, internal_port, ip, protocol, enabled));

    this.homey.flow
      .getActionCard('delete_port_forward')
      .registerArgumentAutocompleteListener('rule', async (query, { device }) => {
        const rules = await device.listPortForwardsForAutocomplete();
        return rules.filter((r) =>
          (r.name || '').toLowerCase().includes((query || '').toLowerCase()),
        );
      })
      .registerRunListener(async ({ device, rule }) => device.deletePortForward(rule.id));

    this.homey.flow
      .getActionCard('set_dmz')
      .registerRunListener(async ({ device, ip }) => device.setDmz(ip));

    this.homey.flow
      .getActionCard('set_mac_filter')
      .registerRunListener(async ({ device, mode, macs }) => device.setMacFilter(mode, macs));

    this.homey.flow
      .getActionCard('rename_device')
      .registerArgumentAutocompleteListener('mac', async (query, { device }) => {
        const devices = await device.listDevicesForAutocomplete();
        return devices.filter((d) =>
          (d.name || '').toLowerCase().includes((query || '').toLowerCase()),
        );
      })
      .registerRunListener(async ({ device, mac, name }) => device.renameDevice(mac, name));

    this.homey.flow
      .getActionCard('ring_phones')
      .registerRunListener(async ({ device }) => device.ringPhones());

    this.homey.flow
      .getActionCard('check_firmware')
      .registerRunListener(async ({ device }) => device.checkFirmware());

    this.homey.flow
      .getActionCard('install_firmware')
      .registerRunListener(async ({ device }) => device.installFirmware());

    this.homey.flow
      .getActionCard('set_extra_vap')
      .registerRunListener(async ({ device, vap, enabled }) => device.setExtraVap(vap, enabled));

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
      const pollInterval = Number(this.homey.settings.get('poll_interval')) || 30;
      return [
        {
          name: 'KPN Box',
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
