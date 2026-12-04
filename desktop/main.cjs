'use strict';

const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const TARGET_CF_URL = 'https://animepahe.pw/';
const SOLVER_PARTITION = 'persist:paheflow-cf-solver';

let mainWindow = null;
let solverWindow = null;
let serverProc = null;
let serverPort = 0;
let appToken = '';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 3000;
      srv.close(() => resolve(port));
    });
  });
}

function resolveResourceRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app-bundle');
  }
  return path.resolve(__dirname, '..');
}

function waitForServer(port, token, timeoutMs = 20000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/health',
          method: 'GET',
          headers: { 'X-App-Token': token },
          timeout: 1500,
        },
        (res) => {
          res.resume();
          if (res.statusCode && res.statusCode < 500) {
            resolve();
            return;
          }
          retry();
        },
      );
      req.on('error', retry);
      req.on('timeout', () => {
        req.destroy();
        retry();
      });
      req.end();
    };

    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error('Timed out waiting for local PaheFlow backend to start'));
        return;
      }
      setTimeout(attempt, 200);
    };

    attempt();
  });
}

function postSyncCredentials(cf, ua) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ cf, ua });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: serverPort,
        path: '/api/sync-credentials',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-App-Token': appToken,
        },
        timeout: 5000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(body);
          } else {
            reject(new Error(body || `Sync failed (${res.statusCode})`));
          }
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function startEmbeddedServer() {
  const resourceRoot = resolveResourceRoot();
  const bundledEntry = path.join(resourceRoot, 'dist', 'server', 'server.mjs');
  const devTsEntry = path.join(resourceRoot, 'server.ts');

  serverPort = await getFreePort();
  appToken = crypto.randomBytes(18).toString('base64url');

  const dataDir = path.join(app.getPath('userData'), 'data');
  const cacheDir = path.join(app.getPath('userData'), 'cache');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    PORT: String(serverPort),
    ANIMEPAHE_GUI_HOST: '127.0.0.1',
    ANIMEPAHE_GUI_PORT: String(serverPort),
    ANIMEPAHE_APP_TOKEN: appToken,
    ANIMEPAHE_GUI_RESOURCES: resourceRoot,
    ANIMEPAHE_GUI_DATA_DIR: dataDir,
    ANIMEPAHE_GUI_CACHE_DIR: cacheDir,
  };

  if (fs.existsSync(bundledEntry)) {
    serverProc = spawn(process.execPath, [bundledEntry], {
      cwd: resourceRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else if (fs.existsSync(devTsEntry)) {
    const tsxCli = path.join(resourceRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    serverProc = spawn(process.execPath, [tsxCli, devTsEntry], {
      cwd: resourceRoot,
      env: { ...env, NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    throw new Error(`PaheFlow server entry not found at ${bundledEntry}`);
  }

  serverProc.stderr?.on('data', (buf) => {
    process.stderr.write(`[paheflow-server] ${buf}`);
  });

  await waitForServer(serverPort, appToken);
}

function stopEmbeddedServer() {
  if (serverProc && !serverProc.killed) {
    try {
      serverProc.kill('SIGTERM');
    } catch {
      // Ignore shutdown error
    }
  }
  serverProc = null;
}

function createMainWindow() {
  const resourceRoot = resolveResourceRoot();
  const iconPng = path.join(resourceRoot, 'static', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'PaheFlow',
    backgroundColor: '#090b10',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPng) ? iconPng : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  void mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function openInAppVerificationWindow() {
  if (solverWindow && !solverWindow.isDestroyed()) {
    solverWindow.focus();
    return { opened: true };
  }

  const solverSession = session.fromPartition(SOLVER_PARTITION);
  let captured = false;

  solverWindow = new BrowserWindow({
    width: 560,
    height: 700,
    minWidth: 420,
    minHeight: 520,
    parent: mainWindow || undefined,
    title: 'Cloudflare Verification — PaheFlow',
    backgroundColor: '#090b10',
    autoHideMenuBar: true,
    webPreferences: {
      session: solverSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const handleCapturedCookie = async (cfValue) => {
    if (captured || !cfValue || cfValue.length < 10) return;
    captured = true;
    try {
      const ua = solverWindow && !solverWindow.isDestroyed()
        ? solverWindow.webContents.getUserAgent()
        : '';
      await postSyncCredentials(cfValue, ua);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cf:cookie-synced');
      }
      if (solverWindow && !solverWindow.isDestroyed()) {
        solverWindow.close();
      }
    } catch {
      captured = false;
    }
  };

  const checkExistingCookies = async () => {
    if (captured) return;
    try {
      const cookies = await solverSession.cookies.get({ name: 'cf_clearance' });
      const match = cookies.find(
        (c) => c.domain && c.domain.toLowerCase().includes('animepahe') && c.value,
      );
      if (match && match.value) {
        await handleCapturedCookie(match.value.trim());
      }
    } catch {
      // Ignore transient cookie query failure
    }
  };

  const onCookieChanged = (_event, cookie, _cause, removed) => {
    if (removed || captured) return;
    if (
      cookie &&
      cookie.name === 'cf_clearance' &&
      cookie.domain &&
      cookie.domain.toLowerCase().includes('animepahe') &&
      cookie.value
    ) {
      void handleCapturedCookie(cookie.value.trim());
    }
  };

  solverSession.cookies.on('changed', onCookieChanged);

  solverWindow.webContents.on('did-finish-load', () => {
    void checkExistingCookies();
  });

  solverWindow.on('closed', () => {
    solverSession.cookies.removeListener('changed', onCookieChanged);
    solverWindow = null;
  });

  void solverWindow.loadURL(TARGET_CF_URL);
  return { opened: true };
}

ipcMain.handle('cf:open-solver', () => openInAppVerificationWindow());

ipcMain.handle('dialog:pick-folder', async (_event, currentPath) => {
  const result = await dialog.showOpenDialog(mainWindow || undefined, {
    title: 'Choose PaheFlow Download Folder',
    defaultPath: typeof currentPath === 'string' && currentPath ? currentPath : app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) {
    return { cancelled: true };
  }
  return { cancelled: false, path: result.filePaths[0] };
});

ipcMain.handle('shell:open-path', async (_event, targetPath) => {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false };
  const err = await shell.openPath(targetPath);
  return { ok: !err, error: err || undefined };
});

ipcMain.handle('app:close', () => {
  app.quit();
});

app.whenReady().then(async () => {
  try {
    await startEmbeddedServer();
    createMainWindow();
  } catch (err) {
    dialog.showErrorBox(
      'PaheFlow Startup Error',
      err instanceof Error ? err.message : String(err),
    );
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  stopEmbeddedServer();
});
