const https = require('node:https');
const { createHash, randomBytes } = require('node:crypto');
const { isIPv4 } = require('node:net');
const { WebSocketServer } = require('ws');
const { loadLanCertificate } = require('./lan-certificate');
const logger = require('../utils/logger');

const PORT = 3001;
const PAIR_TTL = 30 * 24 * 60 * 60_000;
const sha256 = value => createHash('sha256').update(value).digest('hex');

class MobileLan {
  constructor(licensing, host) {
    this.licensing = licensing;
    this.host = host;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  }

  start() {
    if (!isIPv4(this.host) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(this.host)) return;
    try {
      const { pfx, passphrase, fingerprint } = loadLanCertificate(this.licensing.cfg.appDataDir);
      this.fingerprint = fingerprint;
      this.server = https.createServer({ pfx, passphrase, minVersion: 'TLSv1.2' }, (_, res) => {
        res.writeHead(404).end();
      });
      this.server.on('error', err => logger.warn('[Mobile LAN] WSS unavailable:', err.code));
      this.server.on('upgrade', (request, socket, head) => {
        socket.on('error', () => socket.destroy());
        this.upgrade(request, socket, head).catch(() => socket.destroy());
      });
      this.server.listen(PORT, this.host);
    } catch (err) {
      logger.warn('[Mobile LAN] Cloud Relay only:', err.message);
    }
  }

  get user() {
    const { store } = this.licensing;
    return store.getJwt() && this.licensing.isServiceEntitled('score_hud')
      && this.licensing.isServiceEntitled('cloud_relay') && store.state.user?.id;
  }

  issue(pair) {
    const userId = this.user;
    const { store } = this.licensing;
    const license = store.getLicenseKey();
    const expires = Date.parse(pair.expiresAt);
    if (!this.server?.listening || !userId || !license || !(expires > Date.now())) return {};
    const lanToken = randomBytes(32).toString('hex');
    const grants = store.state.mobileLanGrants ||= {};
    for (const [key, grant] of Object.entries(grants)) {
      if (grant.until <= Date.now() || grant.userId !== userId) delete grants[key];
    }
    grants[sha256(lanToken)] = { userId, license: sha256(license), id: pair.pairingId, expires, until: expires + PAIR_TTL };
    store.save();
    return { lanHost: this.host, lanPort: PORT, spkiHash: this.fingerprint, lanToken };
  }

  permitted(grant) {
    const key = this.licensing.store.getLicenseKey();
    return grant && key && grant.userId === this.user && grant.license === sha256(key) && grant.until > Date.now();
  }

  // KLD exposes activations to the PC session. Match the iOS activation made during
  // this PIN window. The KLD pairing bearer never leaves the phone for LAN.
  async active(grant, proof) {
    const { store, kld } = this.licensing;
    if (!this.permitted(grant)) return false;
    const jwt = store.getJwt();
    const result = await kld.request('/api/me/devices?productId=valorant-alert', { jwt });
    return result?.ok === true && jwt === store.getJwt() && this.permitted(grant) &&
      result.devices.some(device => {
        const activated = Number(device.activated_at);
        return device.deviceKind === 'mobile' && device.status === 'active' &&
          device.licenseKey === store.getLicenseKey() && device.claimed_by_user_id === grant.userId &&
          device.device_name === 'iPhone · ' + grant.id.slice(0, 8) &&
          activated >= grant.expires - 300_000 && activated <= grant.expires &&
          activated + PAIR_TTL > Date.now() && device.device_id &&
          sha256(grant.id + ':' + device.device_id) === proof;
      });
  }

  async upgrade(request, socket, head) {
    const auth = /^Bearer ([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(request.headers.authorization || '');
    if (request.url !== '/ws' || !auth) return socket.destroy();
    const grant = this.licensing.store.state.mobileLanGrants?.[sha256(auth[1])];
    if (!await this.active(grant, auth[2]) || socket.destroyed) return socket.destroy();
    this.wss.handleUpgrade(request, socket, head, ws => {
      ws.grant = grant;
      ws.on('error', () => ws.terminate());
      const timer = setInterval(async () => {
        try {
          if (!await this.active(grant, auth[2])) ws.terminate();
        } catch { ws.terminate(); }
      }, 60_000);
      ws.on('close', () => clearInterval(timer));
      if (this.last?.userId === grant.userId && this.last.license === grant.license) ws.send(this.last.json);
    });
  }

  broadcastScore(score) {
    const userId = this.user;
    const key = this.licensing.store.getLicenseKey();
    this.last = userId && key && score ? { userId, license: sha256(key), json: JSON.stringify(score) } : null;
    for (const ws of this.wss.clients) {
      if (!this.permitted(ws.grant)) ws.terminate();
      else if (ws.readyState === 1 && this.last) ws.send(this.last.json);
    }
  }
}

module.exports = MobileLan;
