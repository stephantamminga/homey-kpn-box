'use strict';

const Homey = require('homey');

class KPNBoxApp extends Homey.App {
  async onInit() {
    this.log('KPN Box app initialized');

    // App-level settings (defaults used when pairing) can be changed from the
    // app settings page; log changes so they show up in the app log.
    this.homey.settings.on('set', (key) => {
      this.log(`Setting "${key}" changed`);
    });
  }
}

module.exports = KPNBoxApp;
