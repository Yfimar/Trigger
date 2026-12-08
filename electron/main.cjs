// Trigger desktop shell — embeds the orchestration server and opens the panel
// in a native window. One exe, no console windows, no separate node install.

const { app, BrowserWindow, shell, Tray, Menu, nativeImage, ipcMain, dialog } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');
const net = require('node:net');

const PORT = Number(process.env.TRIGGER_PORT ?? 4319);

// single-instance: without this, every launch spawns another electron whose
// waitForPort happily attaches to the FIRST server's port — the user ends up
// driving a hours-old zombie process while new code never takes effect.
// (this exact disaster cost an entire debugging session)
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
} else {
  app.on('second-instance', () => {
    const wins = BrowserWindow.getAllWindows();
    if (wins[0]) {
      if (wins[0].isMinimized()) wins[0].restore();
      wins[0].focus();
    }
  });
}


function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.end();
        resolve();
      });
      sock.once('error', () => {
        if (Date.now() > deadline) reject(new Error('server did not start'));
        else setTimeout(tryOnce, 250);
      });
    };
    tryOnce();
  });
}

function serverRoot() {
  // in dev: <repo>/server/dist — in packaged app: resources/server
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'server');
  }
  return path.join(__dirname, '..', 'server', 'dist');
}

function startServer() {
  const entry = path.join(serverRoot(), app.isPackaged ? 'index.mjs' : 'index.js');
  const env = {
    ...process.env,
    TRIGGER_PORT: String(PORT),
    // Finder does not inherit interactive PATH setup; keep existing precedence.
    ...(process.platform === 'darwin' ? {
      PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
        .filter(Boolean).join(path.delimiter),
    } : {}),
    // packaged: skill + bridge live outside the bundle so agents can read them
    TRIGGER_RESOURCES: app.isPackaged ? process.resourcesPath : path.join(__dirname, '..'),
  };
  // electron itself is a node runtime — fork the server with it.
  // stderr goes to a log file: silent crashes are undebuggable otherwise.
  const logFile = path.join(app.getPath('userData'), 'server.log');
  const fs = require('node:fs');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [entry], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  fs.closeSync(logFd);
  child.on('exit', (code) => {
    console.error(`[trigger] server exited with code ${code}`);
  });
  return child;
}

let mainWindow = null;
let serverProcess = null;

async function createWindow() {
  serverProcess = startServer();
  await waitForPort(PORT);

  mainWindow = new BrowserWindow({
    width: 1560,
    height: 960,
    minWidth: 1100,
    minHeight: 700,
    title: 'Trigger — 多 Agent 编排面板',
    backgroundColor: '#0d1117',
    autoHideMenuBar: true,
    webPreferences: {
      preload: require('node:path').join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(`http://127.0.0.1:${PORT}/`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('trigger:pick-directory', async () => {
  const r = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

app.whenReady().then(() => {
  void createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on('window-all-closed', () => {
  if (serverProcess) serverProcess.kill();
  app.quit();
});

app.on('before-quit', () => {
  if (serverProcess) serverProcess.kill();
});
