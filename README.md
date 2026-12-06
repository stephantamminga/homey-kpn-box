# KPN Box for Homey

A Homey app that adds your **KPN Box** (Sagemcom F@st, e.g. Box 12 / F@st 5359) as a device and
controls it over the box's own **local sysbus API** — the same API the KPN web UI uses, and the same
one the Home Assistant integration [JoppieToppie/kpn-box-ha](https://github.com/JottieToppie/kpn-box-ha)
(`kpn-box-ha`) is built on.

Fully local: the app talks to `http://<box-ip>/ws/NeMo/Intf/lan:getMIBs` with
`application/x-sah-ws-4-call+json` bodies. No cloud, no extra dependencies.

## How the API client works

`lib/KPNBoxAPI.js` is a direct port of the HA integration's `api.py`:

1. **Login** — `sah.Device.Information.createContext` with header `Authorization: X-Sah-Login`
   returns a `contextID`; the box's `Set-Cookie` (`<etag>/sessid`) is read manually and sent back
   as a `Cookie` header on every call.
2. **Calls** — every method is a POST of `{service, method, parameters}` with headers
   `Authorization: X-Sah <context>` and `X-Context: <context>`, serialized through a promise queue.
3. **Re-login** — when the box answers with error `13` (permission denied) the context is dropped
   and the call is retried once after a fresh login; error `196618` means the method doesn't exist
   on that firmware (`KPNBoxNotFound`).
4. **Event channel** — `eventmanager.open_channel` / `subscribe` / `get_events` long-polling is
   implemented too (the device itself uses plain polling).

## Pairing

Add the app in Homey, then add a device → **KPN Box**. Enter the admin username (default
`admin`) and the admin password from the sticker on the bottom of the box. The app logs in
at the address from its settings page (default `192.168.2.254`), reads `DeviceInfo.get` and
adds the box as one device (keyed by serial number). The default address and username for
new pairings can be changed on the app's settings page; a paired box keeps its own
host/credentials in its device settings.

## Device capabilities

| Capability | Type | Meaning |
|---|---|---|
| `onoff` | boolean (settable) | Wi-Fi master switch (`NMC.Wifi.set` + per-radio `Enable`) |
| `alarm_connectivity` | boolean | Internet connected (`NMC.getWANStatus`: `ConnectionState=Connected`, `LinkState=up`) |
| `guest_wifi` | boolean (settable) | Guest Wi-Fi on/off (both guest VAPs) |
| `wan_ip` | string | Public IPv4 address |
| `wan_state` | string | WAN connection state |
| `firmware_version` | string | Box firmware version |
| `ssid` | string | Main Wi-Fi network name |
| `connected_devices` | number | Active devices (Wi-Fi + wired, `Devices.get`) |
| `wifi_clients` | number | Active Wi-Fi devices |
| `wired_clients` | number | Active wired devices |
| `firewall_level` | enum | `Low` / `Medium` / `High` / `Custom` (`Firewall.getFirewallLevel`) |
| `wan_gateway` | string | WAN gateway (`NMC.getWANStatus`) |
| `wan_dns` | string | WAN DNS servers |
| `wan_ipv6_prefix` | string | WAN IPv6 prefix |
| `uptime` | number | Uptime in seconds (`DeviceInfo.UpTime`) |
| `lan_ports` | string | LAN port link status/speed/duplex |
| `ssid_visible` | boolean (settable) | Main Wi-Fi SSID broadcast on/off |
| `guest_ssid_visible` | boolean (settable) | Guest Wi-Fi SSID broadcast on/off |

Polling interval is configurable per device (default 30 s).

## Flow cards

**Conditions:** Internet is connected / disconnected · Firewall level is …

**Actions:**

- **Reboot the box** (`NMC.reboot`)
- **Set firewall level** (`Firewall.setFirewallLevel` + `setFirewallIPv6Level`)
- **Start / stop WPS pairing** (`NMC.Wifi.startPairing` / `stopPairing`)
- **Turn 2.4 GHz / 5 GHz Wi-Fi on or off** (`NeMo.Intf.rad2g0/rad5g0.set`)
- **Set Wi-Fi channel** per band, with bandwidth and standards (`NeMo.Intf.<radio>.setWLANConfig`)
- **Set guest Wi-Fi time limit** in hours, 0 = no limit (`NMC.WlanTimer.setActivationTimer`)
- **Turn UPnP on or off** (`Firewall.set`)
- **Turn "respond to ping on WAN" on or off** (`Firewall.setRespondToPing`)
- **Turn the Wi-Fi schedule on or off** (`Scheduler.enableSchedule`)
- **Add / delete a port forward** (`Firewall.setPortForwarding` / `deletePortForwarding`)
- **Set DMZ to an IP** (empty clears it) (`Firewall.setDMZ` / `deleteDMZ`)
- **Set the Wi-Fi MAC filter** (off / whitelist) (`NeMo.Intf.lan.setWLANConfig`)
- **Rename a connected device** (`Devices.Device.<mac>.setName`)
- **Ring the phones** (`VoiceService.VoiceApplication.ring`)
- **Check for / install a firmware update** (`WebuiupgradeService.getLatestVersion` / `upgrade`)
- **Turn an extra Wi-Fi network on or off** by VAP name (`NeMo.Intf.lan.setWLANConfig`)
- **Set internet access for a device** — block/allow one device like the web UI's parental
  control (`Scheduler.overrideSchedule` / `addSchedule` with `override: Disable`)
- **Call API method** (advanced) — any `service` / `method` / JSON `parameters`, the equivalent
  of the HA integration's `call` action; pair with `describe` via any sysbus path for discovery

## Development

```bash
npm install        # installs the homey CLI (devDependency)
homey app validate # validate the app manifest
homey app run      # run on a Homey Pro (developer mode)
```

## Credits

API reverse-engineering and reference implementation:
[JoppieToppie/kpn-box-ha](https://github.com/JoppieToppie/kpn-box-ha) (MIT).

This is a community project. It is not made, supported or endorsed by KPN or Sagemcom.
