# AGENTS.md — KPN Box for Homey

Instructions for agents working on this Homey app (SDK 3, plain JavaScript, no build step).

## Project layout

- `app.json` — app manifest: capabilities, driver, pairing templates, flow cards (all titles inline, EN + NL; every action arg token must appear in `title`/`titleFormatted`)
- `drivers/kpnbox/driver.js` — pairing (`onPair`) and flow card run/autocomplete listeners
- `drivers/kpnbox/device.js` — device lifecycle, polling, capability listeners, flow action wrappers
- `lib/KPNBoxAPI.js` — sysbus API client (port of kpn-box-ha's `api.py`); add new box methods here first, then wrap them in `device.js`
- `settings/`, `locales/` — app settings page and `homey.__()` strings

## Rules

- Talk to the box only through `KPNBoxAPI`; every box call is a POST of `{service, method, parameters}` — see `lib/KPNBoxAPI.js`.
- Never add flow cards for dangerous operations (factory reset, shutdown, admin password change, WAN mode change); they stay reachable via the advanced `call_method` card.
- New flow cards need: definition in `app.json` (with `titleFormatted`, EN + NL), a wrapper method in `device.js`, and a `registerRunListener` in `driver.js`. Autocomplete args need a `registerArgumentAutocompleteListener`.
- New capabilities need: a definition in `app.json` `capabilities`, the id in the driver's `capabilities` array and in `DEVICE_CAPABILITIES` in `driver.js`, and polling in `device.js` `_poll()`.
- Match existing style: `'use strict'`, CommonJS, 2-space indent, CRLF-tolerant edits.
- Always run `npx homey app validate` (after `npm install`) before finishing; it must pass at level `publish`.

## Reference links

- Homey Apps SDK 3 docs: https://apps.developer.homey.app/
- Flow cards (actions/conditions, tokens, autocomplete): https://apps.developer.homey.app/the Basics/flow.html (see https://apps.developer.homey.app/ for the full sidebar)
- App manifest (`app.json`) reference: https://apps.developer.homey.app/the-basics/manifest.html
- Device/driver API (`Homey.Device`, `Homey.Driver`, pairing): https://apps.developer.homey.app/the-basics/devices.html
- Capabilities reference: https://apps.developer.homey.app/the-basics/capabilities.html
- Homey CLI (`homey app validate/run`): https://apps.developer.homey.app/the-basics/getting-started.html
- Reference implementation (sysbus API): https://github.com/JottieTottie/kpn-box-ha (MIT)
