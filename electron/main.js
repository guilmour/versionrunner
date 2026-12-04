'use strict';

/*
 * Mac app: runs the UI server in this process and shows it in a window.
 * The server spawns runs with process.execPath, which here is Electron, so
 * lib/server.js sets ELECTRON_RUN_AS_NODE for them.
 */

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { app, BrowserWindow, shell, dialog } = require('electron');

const FIRST_PORT = 4400;

// Opened from Finder, the app gets launchd's PATH (/usr/bin:/bin:…), without
// docker, vessel, node or npx. The login shell's PATH has them.
function loginShellPath() {
  try {
    const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.match(/__PATH__(.*)__PATH__/s)?.[1] || null;
  } catch {
    return null;
  }
}

function fixPath() {
  const dirs = [loginShellPath(), process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin']
    .filter(Boolean)
    .flatMap((value) => value.split(':'));
  process.env.PATH = [...new Set(dirs)].join(':');
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

// `make up` may already hold 4400.
async function freePort() {
  for (let port = FIRST_PORT; port < FIRST_PORT + 100; port++) {
    if (await portIsFree(port)) return port;
  }
  throw new Error(`No free port between ${FIRST_PORT} and ${FIRST_PORT + 99}.`);
}

function createWindow(url) {
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'versionrunner',
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  // The coverage report and any other new window open in the default browser.
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: 'deny' };
  });
  window.loadURL(url);
}

async function main() {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });

  fixPath();
  // Without --project the server tries the working directory, `/` from Finder.
  process.chdir(os.homedir());
  process.env.VERSIONRUNNER_CACHE_DIR ||= path.join(app.getPath('userData'), 'cache');

  await app.whenReady();
  try {
    process.env.VERSIONRUNNER_PORT = String(await freePort());
  } catch (error) {
    dialog.showErrorBox('versionrunner', error.message);
    app.exit(1);
    return;
  }

  // Required only now: lib/server.js reads the port and cache dir on load.
  const server = require('../lib/server');
  const url = `http://localhost:${process.env.VERSIONRUNNER_PORT}/`;
  server.server.once('listening', () => createWindow(url));
  server.start();

  // Closing the window quits, so a run never keeps going unseen.
  app.on('window-all-closed', () => app.quit());
  // Stops a running run (and its docker build) before exiting.
  app.on('will-quit', () => server.shutdown());
}

main();
