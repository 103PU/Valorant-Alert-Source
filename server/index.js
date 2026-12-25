const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const QRCode = require('qrcode');

const logger = require('./utils/logger');
const { readLockfile } = require('./riot/lockfile-reader');
const { getAuthData } = require('./riot/riot-auth');
const { getRegionInfo } = require('./riot/riot-region');
const ScorePoller = require('./core/score-poller');
const ScoreWSServer = require('./transport/ws-server');
const MobileLan = require('./transport/mobile-lan');
const CloudRelay = require('./transport/cloud-relay');
const NativeSoundPlayer = require('./core/sound-player');
const { loadSettings } = require('./routes/api-settings');
const { createApp } = require('./app');
const { createLicensing } = require('./licensing');

// Prevent silent crashes from hiding root causes in background launcher mode
process.on('uncaughtException', (err) => {
  logger.error('[Process] Uncaught exception:', err && err.stack ? err.stack : String(err));
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  logger.error('[Process] Unhandled rejection:', msg);
});

// Resolve paths robustly for Source and Standalone Binary environments
const cwd = process.cwd();
const dirParent = path.join(__dirname, '..');
const rootDir = (fs.existsSync(path.join(cwd, 'config.json')) || fs.existsSync(path.join(cwd, 'public'))) ? cwd : dirParent;
const publicDir = fs.existsSync(path.join(rootDir, 'public')) 
  ? path.join(rootDir, 'public') 
  : (fs.existsSync(path.join(__dirname, '..', 'public')) ? path.join(__dirname, '..', 'public') : path.join(__dirname, 'public'));

// Set Background Process Priority to BELOW_NORMAL (Guarantees Valorant gets 100% CPU priority)
try {
  if (os.setPriority && os.constants && os.constants.priority) {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  }
} catch (e) {}

// Load Config file dynamically
let config = {
  port: 3000,
  pollingIntervalMs: 2500,
  idlePollingIntervalMs: 5000,
  tokenAutoRefreshMins: 45,
  alertEnemyScoreThreshold: 12
};

const configPath = path.join(rootDir, 'config.json');
if (fs.existsSync(configPath)) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    config = { ...config, ...JSON.parse(raw) };
    logger.info(`Loaded config.json from: ${configPath}`);
  } catch (e) {
    logger.error('Failed to parse config.json, using defaults:', e.message);
  }
} else {
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    logger.info(`Created default config.json at: ${configPath}`);
  } catch (e) {}
}

const PORT = process.env.PORT || config.port || 3000;

// Helper: Get local LAN IPv4 address (prioritizing physical Wi-Fi / Ethernet over virtual adapters)
function getLocalLanIp() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, nets] of Object.entries(interfaces)) {
    if (!nets) continue;
    const isVirtual = /vethernet|virtual|wsl|docker|vmware|loopback/i.test(name);
    for (const net of nets) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        let score = 0;
        if (!isVirtual) score += 10;
        if (/wi-fi|wifi|wlan|ethernet/i.test(name)) score += 5;
        if (net.address.startsWith('192.168.') || net.address.startsWith('10.')) score += 3;
        candidates.push({ address: net.address, score });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].address : '127.0.0.1';
}

const lanIp = getLocalLanIp();
const publicUrl = (process.env.PUBLIC_URL || config.publicUrl || '').trim().replace(/\/+$/, '');

// Keylicense Dashboard gate (login + license). Always constructed: a missing or
// malformed keylicense block falls back to the built-in defaults rather than
// disabling the gate, because config.json is user-writable.
const licensing = createLicensing({ rawConfig: config, rootDir });
const mobileLan = new MobileLan(licensing, lanIp);

// Resolve Persistent Auth Token (stored in APPDATA so link/QR remains permanent)
const tokenFilePath = path.join(licensing.cfg.appDataDir, 'token.txt');
let persistentToken = config.authToken || null;
if (!persistentToken && fs.existsSync(tokenFilePath)) {
  try {
    const raw = fs.readFileSync(tokenFilePath, 'utf8').trim();
    if (raw && /^[A-Z0-9]{4,10}$/i.test(raw)) persistentToken = raw.toUpperCase();
  } catch (e) {}
}
if (!persistentToken) {
  persistentToken = require('crypto').randomBytes(3).toString('hex').toUpperCase();
  try {
    fs.mkdirSync(licensing.cfg.appDataDir, { recursive: true });
    fs.writeFileSync(tokenFilePath, persistentToken, 'utf8');
  } catch (e) {}
}

// Create HTTP Server & WebSocket Server
const server = http.createServer();
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.on('connection', (socket) => {
  if (socket && typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }
});
let poller = null;
const wsServer = new ScoreWSServer(server, {
  isEntitled: () => licensing.isServiceEntitled('score_hud'),
  token: persistentToken,
  getLastScore: () => (poller ? poller.lastScoreData : null)
});

// Create Cloud Relay Client (Syncs match scores to Cloudflare Worker)
const cloudRelay = new CloudRelay({
  baseUrl: config.cloudRelay?.baseUrl || licensing.cfg.baseUrl,
  webBaseUrl: config.cloudRelay?.webBaseUrl || config.keylicense?.webBaseUrl || 'https://valorant-alert-source.dungbd2005.workers.dev',
  getSession: () => ({
    jwt: licensing.store ? licensing.store.getJwt() : null,
    user: licensing.store?.state?.user || licensing.gate?.snapshot()?.user
  }),
  isEntitled: () => licensing.isServiceEntitled('cloud_relay')
});

const { MobileEvents } = require('./core/mobile-events');
const mobileEvents = new MobileEvents(licensing.cfg.appDataDir);

const authToken = wsServer.getToken();
const fullAppUrl = `${publicUrl || `http://${lanIp}:${PORT}`}?token=${authToken}`;
const dashboardUrl = `http://localhost:${PORT}/dashboard.html?token=${authToken}`;

// Initialize Native Sound Player for Background Audio
const nativeSound = new NativeSoundPlayer(rootDir);

// Attach Modular HTTP Request Handler
const appHandler = createApp({
  wsServer,
  mobileLan,
  cloudRelay,
  lanIp,
  publicUrl,
  port: PORT,
  rootDir,
  publicDir,
  licensing,
  nativeSound
});
server.on('request', appHandler);

// Initialize Core Score Poller
poller = new ScorePoller(config, (scoreData) => {
  scoreData = mobileEvents.update(scoreData);
  wsServer.broadcastScore(scoreData);
  mobileLan.broadcastScore(scoreData);
  cloudRelay.broadcastScore(scoreData);

  // Background Sound Engine: plays audio directly on PC when dashboard is closed
  try {
    const settings = loadSettings(licensing.cfg.appDataDir);
    const hasActiveClients = wsServer.getClientCount() > 0;
    nativeSound.handleScoreUpdate(scoreData, settings, hasActiveClients);
  } catch (e) {
    logger.warn('[NativeSound] Score audio handler error:', e.message);
  }
});

let reclaimAttempts = 0;
let listenHost = '::';

function bindServer() {
  if (listenHost === '::') {
    server.listen({ port: Number(PORT), host: '::', ipv6Only: false });
  } else {
    server.listen(Number(PORT), '0.0.0.0');
  }
}

function killPortAndRetry() {
  reclaimAttempts++;
  if (reclaimAttempts > 3) {
    logger.error(`❌ Cổng ${PORT} đang bị chiếm dụng. Vui lòng đóng ứng dụng đang dùng cổng ${PORT} hoặc đổi port trong config.json.`);
    process.exit(1);
    return;
  }
  logger.warn(`⚠️ Cổng ${PORT} bị chiếm bởi tiến trình không phản hồi. Đang thu hồi (Lần ${reclaimAttempts}/3)...`);
  exec(`cmd /c for /f "tokens=5" %a in ('netstat -aon ^| findstr /R /C:":${PORT} " ^| findstr LISTENING') do taskkill /f /pid %a`, () => {
    setTimeout(() => {
      try {
        bindServer();
      } catch (e) {}
    }, 1500);
  });
}

function launchBrowserDashboard(url, onFinished) {
  if (process.platform !== 'win32') {
    exec(`explorer.exe "${url}"`, () => { if (onFinished) onFinished(); });
    return;
  }

  const localAppData = process.env.LOCALAPPDATA || '';
  const progFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
  const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const browserCandidates = [
    // 1. Google Chrome
    path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    // 2. Microsoft Edge
    path.join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(progFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    // 3. Brave Browser
    path.join(progFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
  ];

  const foundBrowser = browserCandidates.find(p => p && fs.existsSync(p));

  if (foundBrowser) {
    // Launch Chromium browser in standalone app mode (frameless app window)
    exec(`"${foundBrowser}" --app="${url}"`, (err) => {
      if (err) {
        exec(`explorer.exe "${url}"`, () => { if (onFinished) onFinished(); });
      } else {
        if (onFinished) onFinished();
      }
    });
  } else {
    // Open in Windows system default browser (Firefox, Opera, Cốc Cốc, etc.)
    exec(`explorer.exe "${url}"`, () => {
      if (onFinished) onFinished();
    });
  }
}

server.on('error', (err) => {
  if ((err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL') && listenHost === '::') {
    logger.warn(`[Server] IPv6 dual-stack bind unavailable (${err.code}), falling back to 0.0.0.0.`);
    listenHost = '0.0.0.0';
    bindServer();
    return;
  }

  if (err.code === 'EADDRINUSE') {
    // Check if an existing Valorant Score Alert instance is already running healthy on this port
    const req = http.get(`http://127.0.0.1:${PORT}/api/info`, (res) => {
      if (res.statusCode === 200) {
        logger.info(`✅ Valorant Score Alert đã đang chạy ngầm trên cổng ${PORT}.`);
        process.exit(0);
      } else {
        killPortAndRetry();
      }
    });

    req.on('error', () => {
      killPortAndRetry();
    });

    req.setTimeout(1500, () => {
      req.destroy();
      killPortAndRetry();
    });
  } else {
    logger.error(`Server error (${err.code || 'UNKNOWN'}):`, err.message);
  }
});

// Start Server (dual-stack :: with IPv4 fallback so both localhost/::1 and 127.0.0.1 respond immediately)
server.on('listening', async () => {
  mobileLan.start();
  logger.info('===========================================================');
  logger.info('🚀 VALORANT REALTIME SCORE ALERT SERVER STARTED');
  logger.info('===========================================================');
  logger.info(`🔑 AUTH TOKEN:    ${authToken}`);
  logger.info(`🖥️ PC DASHBOARD: ${dashboardUrl}`);
  const primaryMobileUrl = (cloudRelay && cloudRelay.getRelayWebUrl(true, authToken)) || fullAppUrl;
  logger.info(`☁️ CLOUD RELAY (4G/5G): ${primaryMobileUrl}`);
  logger.info(`📝 LOG FILE:      ${logger.getLogFilePath()}`);
  logger.info('===========================================================');
  logger.info('📱 SCAN THE CLOUD RELAY QR CODE BELOW WITH YOUR MOBILE CAMERA:\n');

  try {
    const qrString = await QRCode.toString(primaryMobileUrl, { type: 'terminal', small: true });
    console.log(qrString);
  } catch (err) {
    logger.info(`(Open URL directly on Mobile Browser: ${primaryMobileUrl})`);
  }

  logger.info('===========================================================');

  // Register entitlement listener before starting license check so transitions are never missed
  licensing.onChange((snap) => {
    mobileLan.broadcastScore(null);
    if (snap.entitled) {
      poller.start();
    } else {
      poller.stop();
    }
  });

  // Start license verification immediately in parallel (don't block behind Riot lockfile)
  const licenseReady = licensing.start().then((snap) => {
    logger.info('===========================================================');
    if (snap.entitled) {
      const label = snap.license && snap.license.plan ? `plan ${snap.license.plan}` : snap.state;
      logger.info(`✅ License hợp lệ (${label}). Bắt đầu theo dõi tỉ số.`);
    } else if (snap.state === 'NOT_LOGGED_IN') {
      logger.warn('🔑 Chưa đăng nhập. Mở Dashboard và bấm "Đăng nhập Google" để kích hoạt.');
    } else {
      logger.warn(`⚠️ Chưa có license khả dụng (${snap.state}${snap.reason ? `: ${snap.reason}` : ''}).`);
    }
    logger.info('===========================================================');
    if (licensing.entitled) poller.start();
    return snap;
  }).catch((e) => {
    // A failed check leaves the gate on its last state, which is never entitled
    // on a first run — so this logs and falls through without starting polling.
    logger.error('Không kiểm tra được license:', e.message);
    return null;
  });

  // Verify Riot Client connection asynchronously (never block tray/browser startup)
  const lockfile = readLockfile();
  if (lockfile) {
    logger.info(`✅ Riot Client detected! Port: ${lockfile.port}`);
    getAuthData(false, config.tokenAutoRefreshMins).then((auth) => {
      if (auth) {
        logger.info(`✅ Authenticated with Riot Local API. PUUID: ${auth.puuid}`);
        const region = getRegionInfo();
        logger.info(`✅ Region: ${region.region} (${region.shard})`);
      }
    }).catch((err) => {
      logger.warn('[RiotAuth] Startup check error:', err.message);
    });
  } else {
    logger.warn('⚠️ Riot Client lockfile not found. Please launch Valorant on PC.');
  }

  // Ensure System Tray Icon is running in background (hidden window)
  try {
    const candidatePaths = [
      path.join(rootDir, 'scripts', 'tray.ps1'),
      path.join(__dirname, '..', 'scripts', 'tray.ps1'),
      path.join(process.cwd(), 'scripts', 'tray.ps1')
    ];
    const trayScript = candidatePaths.find(p => fs.existsSync(p));
    if (trayScript) {
      exec(`powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File "${trayScript}"`, {
        cwd: rootDir
      });
    }
  } catch (e) {}

  // Wait briefly for fast license verification (up to 1.2s) to avoid initial 402 WS race,
  // while still opening the dashboard promptly if KLD is slow or offline.
  await Promise.race([
    licenseReady,
    new Promise((resolve) => setTimeout(resolve, 1200))
  ]);

  // Auto-launch PC Dashboard in Desktop Standalone App Mode (Edge, Chrome, Brave, or System Default)
  try {
    launchBrowserDashboard(dashboardUrl);
  } catch (e) {}

  await licenseReady;
});

bindServer();
