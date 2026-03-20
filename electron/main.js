'use strict';

const { app, BrowserWindow, ipcMain, shell, session, systemPreferences, dialog } = require('electron');

// Enable Web Speech API in Electron's Chromium
app.commandLine.appendSwitch('enable-features', 'WebSpeechAPI,SpeechRecognition');

const { spawn } = require('child_process');
const path = require('path');
const fs   = require('fs');
const http = require('http');
const net  = require('net');

// ── Config stored in userData (survives updates) ──────────────────────────────
function getConfigPath() {
  return path.join(app.getPath('userData'), 'config.json');
}
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(getConfigPath(), 'utf8')); }
  catch { return {}; }
}
function saveConfig(data) {
  fs.writeFileSync(getConfigPath(), JSON.stringify(data, null, 2));
}

// ── Port finder ───────────────────────────────────────────────────────────────
function findPort(start) {
  return new Promise((resolve, reject) => {
    let port = start || 3000;
    const tryPort = () => {
      const server = net.createServer();
      server.once('error', () => { port++; if (port > 3020) reject(new Error('No free port')); else tryPort(); });
      server.once('listening', () => { server.close(() => resolve(port)); });
      server.listen(port);
    };
    tryPort();
  });
}

// ── Wait for server to be ready ───────────────────────────────────────────────
function waitForServer(port, attempts) {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const max = attempts || 20;
    const check = () => {
      http.get('http://localhost:' + port + '/', res => {
        res.resume(); resolve();
      }).on('error', () => {
        if (++tries >= max) reject(new Error('Server did not start'));
        else setTimeout(check, 500);
      });
    };
    setTimeout(check, 500);
  });
}

// ── Globals ───────────────────────────────────────────────────────────────────
let mainWindow = null;
let serverProcess = null;
let activePort = 3000;

// ── Create the main app window ────────────────────────────────────────────────
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200, height: 800, minWidth: 800, minHeight: 600,
    title: 'Meeting Assistant',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  mainWindow.loadURL('http://localhost:' + activePort);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  mainWindow.on('closed', () => { mainWindow = null; });
}

// ── Settings window ───────────────────────────────────────────────────────────
function createSettingsWindow() {
  const win = new BrowserWindow({
    width: 520, height: 520, resizable: false,
    title: 'Meeting Assistant — Setup',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, 'settings.html'));
  ipcMain.once('api-key-saved', () => { win.close(); createMainWindow(); });
}

// ── Start Express server as child process ─────────────────────────────────────
async function startServer() {
  const config = loadConfig();
  activePort = await findPort(3000);
  const serverPath = path.join(__dirname, '..', 'server.mjs');
  const unpackedModules = path.join(
    path.dirname(app.getAppPath()), 'app.asar.unpacked', 'node_modules'
  );
  serverProcess = spawn(process.execPath, [serverPath], {
    env: Object.assign({}, process.env, {
      CLAUDE_API_KEY:     config.claudeApiKey || '',
      GROQ_API_KEY:       config.groqApiKey   || '',
      PORT:               String(activePort),
      ELECTRON_DATA_PATH: app.getPath('userData'),
      NODE_PATH:          unpackedModules,
      FFMPEG_PATH:        path.join(unpackedModules, 'ffmpeg-static', 'ffmpeg'),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stdout.on('data', d => process.stdout.write('[server] ' + d));
  serverProcess.stderr.on('data', d => process.stderr.write('[server] ' + d));
  await waitForServer(activePort);
}

// ── IPC handlers ──────────────────────────────────────────────────────────────
function restartServer() {
  if (serverProcess) {
    serverProcess.kill();
    startServer().then(() => { if (mainWindow) mainWindow.loadURL('http://localhost:' + activePort); });
  }
}

ipcMain.handle('get-api-key',  () => loadConfig().claudeApiKey || '');
ipcMain.handle('save-api-key', (_e, key) => {
  const config = loadConfig();
  config.claudeApiKey = key.trim();
  saveConfig(config);
  restartServer();
  return true;
});

ipcMain.handle('get-groq-key',  () => loadConfig().groqApiKey || '');
ipcMain.handle('save-groq-key', (_e, key) => {
  const config = loadConfig();
  config.groqApiKey = key.trim();
  saveConfig(config);
  restartServer();
  return true;
});

ipcMain.handle('open-settings', () => createSettingsWindow());

ipcMain.handle('open-transcript-file', async (_e, { multi } = {}) => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: multi ? 'Select Transcript Files' : 'Open Meeting Transcript',
    defaultPath: app.getPath('desktop'),
    filters: [{ name: 'Text Files', extensions: ['txt', 'vtt', 'md'] }, { name: 'All Files', extensions: ['*'] }],
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
  });
  if (!filePaths || !filePaths.length) return null;
  return filePaths.map(fp => ({ content: fs.readFileSync(fp, 'utf8'), filePath: fp }));
});

ipcMain.handle('save-transcript-file', async (_e, { content, defaultName }) => {
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Meeting Transcript',
    defaultPath: path.join(app.getPath('desktop'), defaultName),
    filters: [{ name: 'Text Files', extensions: ['txt'] }],
  });
  if (!filePath) return { saved: false };
  fs.writeFileSync(filePath, content, 'utf8');
  return { saved: true, filePath };
});

// ── App lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    await systemPreferences.askForMediaAccess('microphone');
  }
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => {
    cb(['media', 'display-capture', 'speechRecognition', 'speech'].includes(perm));
  });
  try { await startServer(); } catch (err) { console.error('Server failed:', err.message); }
  const config = loadConfig();
  if (!config.claudeApiKey) createSettingsWindow();
  else createMainWindow();
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    const config = loadConfig();
    if (!config.claudeApiKey) createSettingsWindow(); else createMainWindow();
  }
});
app.on('will-quit', () => { if (serverProcess) serverProcess.kill(); });
