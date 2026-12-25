const { handleApiQr } = require('./routes/api-qr');
const { handleApiInfo } = require('./routes/api-info');
const { handleApiShortcut } = require('./routes/api-shortcut');
const { handleApiLicense } = require('./routes/api-license');
const { handleApiSettings } = require('./routes/api-settings');
const { handleApiSimulator } = require('./routes/api-simulator');
const { handleStaticFiles } = require('./routes/static-files');

function createApp({ wsServer, mobileLan, cloudRelay, lanIp, publicUrl, port, rootDir, publicDir, licensing, nativeSound }) {
  return async function requestHandler(req, res) {
    const reqPath = req.url.split('?')[0];

    // API Endpoint: Serve QR Code
    if (reqPath === '/api/qr') {
      return handleApiQr(req, res, { wsServer, cloudRelay, lanIp, port, publicUrl });
    }

    // API Endpoint: Serve System Info
    if (reqPath === '/api/info') {
      return handleApiInfo(req, res, { wsServer, cloudRelay, lanIp, port, publicUrl, licensing });
    }

    // API Endpoint: Get / Save User Settings
    if (reqPath === '/api/settings') {
      return handleApiSettings(req, res, { licensing, wsServer });
    }

    // API Endpoint: Simulate Score Events
    if (reqPath === '/api/simulator') {
      return handleApiSimulator(req, res, { wsServer, cloudRelay, nativeSound, licensing });
    }

    // API Endpoint: Create Desktop Shortcut
    if (reqPath === '/api/create-shortcut') {
      return handleApiShortcut(req, res, { rootDir });
    }

    // API Endpoints: Keylicense login / license status
    if (reqPath === '/api/license' || reqPath.startsWith('/api/license/')) {
      return handleApiLicense(req, res, { licensing, wsServer, mobileLan });
    }

    // Static Frontend Assets
    return handleStaticFiles(req, res, { publicDir });
  };
}

module.exports = { createApp };
