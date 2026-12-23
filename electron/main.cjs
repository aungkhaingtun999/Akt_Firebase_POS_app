const { app, BrowserWindow, ipcMain, shell } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { LanHostServer } = require('./lanHostServer.cjs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

const DIST_DIR = path.resolve(__dirname, '..', 'dist');
let staticServer = null;
let lanHostServer = null;
let mainWindow = null;

function initLanHost() {
  if (lanHostServer) return lanHostServer;
  lanHostServer = new LanHostServer(app.getPath('userData'), (eventPayload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('lan:event', eventPayload);
    }
  });

  ipcMain.handle('lan:get-status', () => lanHostServer.getStatus());
  ipcMain.handle('lan:start', (_e, opts) => lanHostServer.start(opts || {}));
  ipcMain.handle('lan:stop', () => lanHostServer.stop());
  ipcMain.handle('lan:regenerate-token', () => lanHostServer.regenerateToken());
  ipcMain.handle('lan:push-catalog', (_e, catalog, meta) =>
    lanHostServer.pushCatalog(catalog, meta || {}),
  );
  ipcMain.handle('lan:get-queued-sales', () => lanHostServer.getQueuedSales());
  ipcMain.handle('lan:ack-synced-sales', (_e, ids) => lanHostServer.ackSyncedSales(ids));
  return lanHostServer;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const safeRel = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
      let filePath = path.join(DIST_DIR, safeRel === '/' ? 'index.html' : safeRel);

      if (filePath !== DIST_DIR && !filePath.startsWith(DIST_DIR + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(DIST_DIR, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      });
      fs.createReadStream(filePath).pipe(res);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function isAuthPopupUrl(targetUrl) {
  try {
    const host = new URL(targetUrl).hostname;
    return (
      host.endsWith('google.com') ||
      host.endsWith('firebaseapp.com') ||
      host.endsWith('googleapis.com') ||
      host.endsWith('gstatic.com') ||
      // Firebase Auth opens its configured authDomain before redirecting to Google.
      // Keep this exact project host inside Electron so Firebase can receive the popup callback.
      host === 'gen-lang-client-0297552690.web.app' ||
      host === '127.0.0.1' ||
      host === 'localhost'
    );
  } catch {
    return false;
  }
}

async function createWindow() {
  const { server, port } = await startStaticServer();
  staticServer = server;

  const iconPath = path.join(__dirname, '..', 'public', 'icon.png');
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'Akt_A_SS ERP & POS',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  await win.loadURL(`http://127.0.0.1:${port}`);
}

app.whenReady().then(() => {
  initLanHost();
  void createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });
});

app.on('before-quit', () => {
  if (lanHostServer) {
    void lanHostServer.stop();
    lanHostServer = null;
  }
  if (staticServer) {
    staticServer.close();
    staticServer = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
