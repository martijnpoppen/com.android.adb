'use strict';

const crypto = require('node:crypto');
const Homey = require('homey');
const AdbClient = require('../../lib/AdbClient');
const CredentialStore = require('../../lib/CredentialStore');
const { pair } = require('../../lib/AdbPairing');
const { localizeError } = require('../../lib/errors');
const { findOpenPorts } = require('../../lib/PortFinder');
const { queryAdbPort } = require('../../lib/MdnsQuery');

class TabletDriver extends Homey.Driver {

  async onInit() {
    this.credentialStore = new CredentialStore(this.homey);

    // Connection errors reach the Flow in the user's language.
    const translated = (run) => async (args, state) => {
      try {
        return await run(args, state);
      } catch (err) {
        throw args.device.localizeError(err);
      }
    };
    const action = (id, run) => {
      const card = this.homey.flow.getActionCard(id);
      card.registerRunListener(translated(run));
      return card;
    };
    const condition = (id, run) => {
      const card = this.homey.flow.getConditionCard(id);
      card.registerRunListener(translated(run));
      return card;
    };
    const appSearch = async (query, args) => args.device.listApps(query);

    action('run_shell_command', async ({ device, command }) => { await device.runShell(command); });
    action('open_url', async ({ device, url }) => device.openUrl(url));
    action('press_key', async ({ device, key }) => device.pressKey(key));
    action('type_text', async ({ device, text }) => device.typeText(text));
    action('set_stay_awake', async ({ device, enabled }) => device.setStayAwake(enabled === 'true'));
    action('set_screen_timeout', async ({ device, seconds }) => device.setScreenTimeout(seconds));
    action('launch_app', async ({ device, app }) => device.launchApp(app.id))
      .registerArgumentAutocompleteListener('app', appSearch);

    action('take_screenshot', async ({ device }) => { await device.takeScreenshot(); });
    action('take_photo', async ({ device, camera }) => { await device.takePhoto(camera); });
    action('show_url', async ({ device, url }) => device.showOnScreen({ url }));
    action('show_app', async ({ device, app }) => device.showOnScreen({ app: app.id }))
      .registerArgumentAutocompleteListener('app', appSearch);
    action('close_app', async ({ device, app }) => device.closeApp(app.id))
      .registerArgumentAutocompleteListener('app', appSearch);
    action('tap_screen', async ({ device, x, y }) => device.touch(x, y));
    action('swipe_screen', async ({ device, x1, y1, x2, y2 }) => device.touch(x1, y1, x2, y2));
    action('set_stream_volume', async ({ device, stream, volume }) => device.setStreamVolume(stream, volume));
    action('set_bluetooth', async ({ device, state }) => device.setBluetooth(state === 'true'));
    action('set_keep_alive', async ({ device, state }) => device.setKeepAlive(state === 'true'));
    action('restart_device', async ({ device }) => device.reboot());
    action('set_do_not_disturb', async ({ device, mode }) => device.setDoNotDisturb(mode));
    action('set_auto_rotate', async ({ device, state }) => device.setAutoRotate(state === 'true'));
    action('show_notification', async ({ device, title, text }) => device.showNotification(title, text));

    condition('is_charging', async ({ device }) => device.pluggedIn === true);
    condition('bluetooth_on', async ({ device }) => (await device.readBluetooth()) === true);
    condition('call_active', async ({ device }) => ['ringing', 'in_call'].includes(await device.readCallState()));
    condition('app_in_foreground', async ({ device, app }) => (await device.getForegroundApp()) === app.id)
      .registerArgumentAutocompleteListener('app', appSearch);
  }

  /** Devices that currently announce Wireless debugging on the network. */
  getAnnouncedDevices() {
    try {
      const added = this.getDevices().map((device) => device.getSetting('host'));
      const results = this.getDiscoveryStrategy().getDiscoveryResults();
      return Object.values(results).map(({ name, address, port }) => ({
        name, address, port, added: added.includes(address),
      }));
    } catch (err) {
      this.error('Discovery not available:', err.message);
      return [];
    }
  }

  /**
   * Pairs with a pairing code when one is given (Wireless debugging), then
   * connects to check that the device accepts us.
   * @returns {Promise<{ host, port, model, serial }>}
   */
  async connectDevice({ host, port, pairingPort, pairingCode }) {
    host = String(host || '').trim();
    port = Number(port) || 5555;
    pairingCode = String(pairingCode || '').replace(/\s/g, '');
    if (!host) throw new Error(this.homey.__('errors.enter_host'));

    if (pairingCode) {
      pairingPort = Number(pairingPort);
      if (!pairingPort) throw new Error(this.homey.__('errors.enter_pairing_port'));

      this.log(`Pairing with ${host}:${pairingPort} using a pairing code...`);
      const key = await this.credentialStore.getOrCreateKey();
      try {
        await pair({
          host,
          port: pairingPort,
          code: pairingCode,
          privateKey: key.buffer,
          publicKey: await AdbClient.getAdbPublicKey(key),
        });
      } catch (err) {
        this.error('Pairing failed:', err.message);
        throw localizeError(this.homey, err, `${host}:${pairingPort}`);
      }
      this.log('Pairing code accepted');
    }

    this.log(`Connecting to ${host}:${port}...`);
    let client = new AdbClient({ host, port, credentialStore: this.credentialStore });
    try {
      await client.connect({ authTimeout: 60000 }).catch(async (err) => {
        // The port in the form is often an old one (it changes every time Wireless
        // debugging is switched on): look for the port the device listens on now.
        if (err.code !== 'ECONNREFUSED' || port === 5555) throw err;
        this.error(`Nothing listens on ${host}:${port}, looking for the Wireless debugging port...`);
        const found = await this.findAddress({ host, port, sameHost: true });
        if (!found) throw err;
        this.log(`Wireless debugging is on port ${found.port} (${found.how}), using that instead of ${port}`);
        port = found.port;
        client = new AdbClient({ host, port, credentialStore: this.credentialStore });
        await client.connect({ authTimeout: 60000 });
      });
      this.log(`Connected and authorized (${client.secure ? 'Wireless debugging / TLS' : 'classic ADB'})`);
      const model = await client.shell('getprop ro.product.model').catch(() => '');
      const serial = await client.shell('getprop ro.serialno').catch(() => '');
      return { host, port, model, serial };
    } catch (err) {
      this.error('Connecting failed:', err.message);
      throw localizeError(this.homey, err, `${host}:${port}`);
    } finally {
      await client.disconnect();
    }
  }

  /** Does a device that accepts our key (and has this serial number) answer ADB at host:port? */
  async answersAt(host, port, serial) {
    const client = new AdbClient({ host, port, credentialStore: this.credentialStore });
    try {
      await client.connect({ connectTimeout: 2000, authTimeout: 5000, purpose: 'port check' });
      if (!serial) return true;
      const found = String(await client.shell('getprop ro.serialno')).trim();
      return !found || found === serial;
    } catch (err) {
      return false;
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  /**
   * Where a Wireless debugging device listens now. Nothing is taken on trust: Homey keeps
   * announcements of ports that are long closed, so every candidate is connected to first.
   * 1. what Homey saw announced on the network, newest first; 2. what the device answers
   * when asked (mDNS); 3. the open ports on the device itself (reported by some routers as a
   * port scan, so only when `scan` is set).
   *
   * @param {object} opts
   * @param {string} opts.host
   * @param {number} opts.port the port that does not answer
   * @param {string} [opts.serial] to recognise the device when its IP address changed too
   * @param {boolean} [opts.sameHost] only accept announcements for this IP address
   * @param {boolean} [opts.scan=true] also look at the ports themselves
   * @param {number} [opts.scanFrom] continue an earlier look that ran out of time
   * @returns {Promise<{ host, port, how }|null>} null: not found. On the opts object `scanned` is set
   *   when the ports were looked at, and `scanNext` when that was cut short
   */
  async findAddress(opts) {
    const { host, port, serial, sameHost = false, scan = true } = opts;
    const tried = new Set([`${host}:${Number(port)}`]);
    const fresh = (address, p) => !tried.has(`${address}:${Number(p)}`) && Boolean(tried.add(`${address}:${Number(p)}`));
    let announced = [];
    try {
      announced = Object.values(this.getDiscoveryStrategy().getDiscoveryResults());
    } catch (err) {
      this.error('Discovery not available:', err.message);
    }
    const candidates = announced
      .filter((result) => result.address && result.port)
      .filter((result) => result.address === host || (!sameHost && serial && (result.name || '').includes(serial)))
      .sort((a, b) => new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0))
      .slice(0, 6);
    for (const { address, port: announcedPort } of candidates) {
      if (!fresh(address, announcedPort)) continue;
      if (await this.answersAt(address, Number(announcedPort), serial)) return { host: address, port: Number(announcedPort), how: 'announced on the network' };
    }
    // Homey's memory did not help: ask the device itself (one small mDNS question).
    const answers = await queryAdbPort({ host, serial, targets: this.mdnsTargets }).catch(() => []);
    for (const answer of answers) {
      if ((sameHost && answer.host !== host) || !fresh(answer.host, answer.port)) continue;
      if (await this.answersAt(answer.host, answer.port, serial)) return { host: answer.host, port: answer.port, how: 'the device told us when asked' };
    }
    if (!scan) return null;
    const started = Date.now();
    const { open, next, blocked } = await findOpenPorts(host, { from: opts.scanFrom });
    opts.scanned = true;
    opts.scanNext = next;
    if (blocked) this.log(`Looking for open ports on ${host} got no answers: the device is gone, or a router blocks it as a port scan. Stopped.`);
    this.log(`Looked for open ports on ${host} for ${Math.round((Date.now() - started) / 100) / 10} s: ${open.length ? open.join(', ') : 'none'}${next ? ` (not finished, continuing at ${next} next time)` : ''}`);
    for (const openPort of open) {
      if (!fresh(host, openPort)) continue;
      if (await this.answersAt(host, openPort, serial)) return { host, port: openPort, how: 'found by looking at the open ports' };
    }
    return null;
  }

  async onPair(session) {
    session.setHandler('discover', async () => this.getAnnouncedDevices());

    session.setHandler('connect', async (input) => {
      const { host, port, model, serial } = await this.connectDevice(input);
      const validSerial = /^[\w.:-]{4,64}$/.test(serial) && serial !== 'unknown';
      return {
        device: {
          name: model || this.homey.__('device.default_name'),
          data: { id: validSerial ? serial : crypto.randomUUID() },
          settings: { host, port },
        },
      };
    });
  }

  async onRepair(session, device) {
    session.setHandler('discover', async () => this.getAnnouncedDevices());

    session.setHandler('connect', async (input) => {
      const { host, port } = await this.connectDevice(input);
      await device.useAddress(host, port);
      return { repaired: true };
    });
  }

}

module.exports = TabletDriver;
