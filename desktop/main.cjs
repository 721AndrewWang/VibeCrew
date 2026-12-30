'use strict';
// Crew desktop shell: runs the Crew server as a child process, shows the UI in a
// window, and keeps the bots working from the tray after the window is closed.

const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, nativeTheme, screen, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { resolveLang, translate } = require('./texts.cjs');

const APP_ROOT = path.join(__dirname, '..');
const SERVER_ENTRY = path.join(APP_ROOT, 'dist-server', 'server.mjs');
const HOME_DIR = path.resolve(process.env.CREW_HOME || path.join(os.homedir(), '.crew'));
/** Crew used to be called VibeCrew: where its data and browser profile were. */
const LEGACY_HOME = path.join(os.homedir(), '.vibecrew');
const STATE_FILE = path.join(HOME_DIR, 'desktop.json');
const LOG_DIR = path.join(HOME_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const SETTINGS_FILE = path.join(HOME_DIR, 'settings.json');
/** Icons of every logo in Settings → Appearance (npm run icons); icons/ has the default one. */
const LOGOS_DIR = path.join(__dirname, 'logos');
const LOADING_PAGE = path.join(__dirname, 'loading.html');
const AUTOSTART_FILE = path.join(os.homedir(), '.config', 'autostart', 'crew.desktop');
// Where desktop/install.mjs puts the app menu entry and the icon the Dock shows.
const DESKTOP_ENTRY = path.join(os.homedir(), '.local', 'share', 'applications', 'crew.desktop');
const ICON_THEME = path.join(os.homedir(), '.local', 'share', 'icons', 'hicolor');
const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];

const startHidden = process.argv.includes('--hidden');
const wantsQuit = process.argv.includes('--quit');

app.setName('Crew');
// Before anything reads the data folder (window state, chosen logo) or the browser profile.
if (!wantsQuit && !legacyInstance()) migrateFromVibeCrew();

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** The server process this app started (never an external one). */
/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
let childPort = 0;
/** Port of the server the UI is showing. */
let serverPort = 0;
/** Showing a server someone else started (e.g. `npm start`); we never stop it. */
let attached = false;
let quitting = false;
let booting = false;
let lostDuringBoot = false;
let relaunchRequested = false;
let shownOnce = false;
let lastExternalOpen = 0;
/** Which server the window's page was loaded from; null after a failed load. */
let loadedFrom = null;
const crashes = [];
let attachedMisses = 0;
/** The logo chosen in Settings → Appearance; null for the default icons. */
let logo = null;

// ---------------------------------------------------------------- small helpers

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const state = readJson(STATE_FILE, {});

/** The logo in the server's settings, if its icons ship with this build. */
function chosenLogo() {
  const id = readJson(SETTINGS_FILE, {}).logo;
  return typeof id === 'string' && /^[a-z]+$/.test(id) && fs.existsSync(path.join(LOGOS_DIR, id)) ? id : null;
}

/** The language chosen in Settings → Appearance, else the system's. */
const chosenLang = () => resolveLang(readJson(SETTINGS_FILE, {}).language, app.isReady() ? app.getLocale() : process.env.LANG);
let lang = chosenLang();
const tr = (text, vars) => translate(lang, text, vars);

const iconPath = (name) => (logo ? path.join(LOGOS_DIR, logo, name) : path.join(__dirname, 'icons', name));

logo = chosenLogo();

/** The pid of a running VibeCrew (the app's old name) from its single-instance lock, if any. */
function legacyInstance() {
  try {
    const pid = Number(
      fs
        .readlinkSync(path.join(app.getPath('appData'), 'VibeCrew', 'SingletonLock'))
        .split('-')
        .pop(),
    );
    if (!pid) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Renames `from` to `to` when only the old one exists. */
function moveIfAbsent(from, to) {
  try {
    if (fs.existsSync(to) || !fs.lstatSync(from).isDirectory()) return false;
    fs.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/**
 * First start after the rename: the data folder (~/.vibecrew) and the browser profile (with the
 * page's theme and drafts) move to their new names. The server then moves the projects folder.
 */
function migrateFromVibeCrew() {
  if (!process.env.CREW_HOME) moveIfAbsent(LEGACY_HOME, HOME_DIR);
  if (!app.commandLine.hasSwitch('user-data-dir')) mergeProfile(path.join(app.getPath('appData'), 'VibeCrew'), app.getPath('userData'));
}

/**
 * Moves the old browser profile's entries into the new one. Electron may already have created the
 * new folder at startup, so entries are moved one by one (never over existing ones); the old
 * instance's lock files are stale by now and are dropped.
 */
function mergeProfile(from, to) {
  if (moveIfAbsent(from, to)) return;
  let names;
  try {
    names = fs.readdirSync(from);
  } catch {
    return;
  }
  for (const name of names) {
    const src = path.join(from, name);
    try {
      if (name.startsWith('Singleton')) fs.rmSync(src, { force: true });
      else if (!fs.existsSync(path.join(to, name))) fs.renameSync(src, path.join(to, name));
    } catch {
      /* left behind */
    }
  }
  try {
    fs.rmdirSync(from);
  } catch {
    /* something could not move: keep it */
  }
}

function saveState() {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
  } catch {
    /* not fatal */
  }
}

function log(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `[desktop ${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* ignore */
  }
}

function logTail(lines = 30) {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function configuredPort() {
  const fromEnv = Number(process.env.CREW_PORT);
  if (fromEnv) return fromEnv;
  const s = readJson(path.join(HOME_DIR, 'settings.json'), {});
  return Number(s.port) || 4321;
}

const appOrigin = () => `http://127.0.0.1:${serverPort}`;

/** The access token Crew's API takes from every client, this machine's too (server/security.ts): in the server's settings. */
let token = '';
function accessToken() {
  if (!token) {
    const t = readJson(SETTINGS_FILE, {}).token;
    token = typeof t === 'string' ? t : '';
  }
  return token;
}
/** Crew in the user's browser: the link sets the token's cookie there. */
const browserUrl = () => `${appOrigin()}/${accessToken() ? `?token=${encodeURIComponent(accessToken())}` : ''}`;
const childAlive = () => !!child && child.exitCode === null && child.signalCode === null;

/**
 * What answers on the port: { kind: 'crew', pid } for a Crew server, 'free' when nothing
 * listens, 'foreign' when some other HTTP server answers, 'other' for timeouts and resets.
 */
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 2000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(j.ok === true && (j.app === 'crew' || j.app === 'vibecrew') ? { kind: 'crew', pid: j.pid } : { kind: 'foreign' });
        } catch {
          resolve({ kind: 'foreign' });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ kind: e && e.code === 'ECONNREFUSED' ? 'free' : 'other' }));
  });
}

async function findFreePort(from) {
  for (let p = from; p < from + 40; p++) if ((await probe(p)).kind === 'free') return p;
  return 0;
}

// ---------------------------------------------------------------- server environment

/** Drops entries the AppImage launcher prepended (its bundled libraries must not reach other programs). */
function withoutAppDir(value, appdir) {
  return String(value || '')
    .split(':')
    .filter((p) => p && !p.includes('/.mount_') && !(appdir && (p === appdir || p.startsWith(`${appdir}/`))))
    .filter((p, i, all) => all.indexOf(p) === i)
    .join(':');
}

const SHELL_MARK = '__CREW_ENV__';

/**
 * Apps started from the dock or at login get a minimal environment: nothing from ~/.bashrc,
 * such as PATH additions (nvm, ~/.local/bin) or proxy settings (http_proxy, which Claude Code
 * may need to reach Anthropic). Ask an interactive login shell for the environment a terminal
 * would have. Bounded by a hard timeout: an interactive shell ignores SIGTERM and rc files can block.
 */
function loginShellEnv(env) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let proc = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (proc?.pid) process.kill(-proc.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 5000);
    try {
      proc = spawn(env.SHELL || '/bin/bash', ['-ilc', `printf '${SHELL_MARK}'; env -0; printf '${SHELL_MARK}'`], {
        env: { ...env, TERM: 'dumb' },
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      });
    } catch {
      finish(null);
      return;
    }
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c) => {
      out += c;
      const start = out.indexOf(SHELL_MARK);
      const end = start >= 0 ? out.indexOf(SHELL_MARK, start + SHELL_MARK.length) : -1;
      if (end < 0) return;
      const vars = {};
      for (const entry of out.slice(start + SHELL_MARK.length, end).split('\0')) {
        const i = entry.indexOf('=');
        if (i > 0) vars[entry.slice(0, i)] = entry.slice(i + 1);
      }
      finish(vars);
    });
    proc.on('error', () => finish(null));
    proc.on('exit', () => setTimeout(() => finish(null), 50));
  });
}

/** Variables that describe the capturing shell itself, not the user's setup. */
const SHELL_ONLY = /^(PWD|OLDPWD|SHLVL|_|TERM|COLUMNS|LINES|PS[0-9]|PROMPT_COMMAND|BASH_.*|HIST.*)$/;
const DESKTOP_ONLY = /^(ELECTRON_|CHROME_DESKTOP$|APPIMAGE$|APPDIR$|OWD$|ARGV0$|DESKTOP_STARTUP_ID$)/;

/**
 * NODE_OPTIONS as the user set it. A packaged Electron filters its own copy before any JS runs
 * (and Chromium reuses the process's environ memory for its title), so there the value comes
 * from the login shell below, which reads the same ~/.profile and ~/.bashrc as a terminal.
 */
function originalNodeOptions() {
  return app.isPackaged ? undefined : process.env.NODE_OPTIONS;
}

async function serverEnv(port) {
  const env = { ...process.env };
  const appdir = env.APPDIR;
  let nodeOptions = originalNodeOptions();
  // Nothing the bots start (shells, dev servers, other Electron apps) should see these.
  for (const k of Object.keys(env)) if (DESKTOP_ONLY.test(k)) delete env[k];
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP) {
    env.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP;
    delete env.ORIGINAL_XDG_CURRENT_DESKTOP;
  }
  for (const k of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
    const v = withoutAppDir(env[k], appdir);
    if (v) env[k] = v;
    else delete env[k];
  }

  // The shell must start from the user's own NODE_OPTIONS, not Electron's rewritten copy.
  const shellInput = { ...env };
  if (nodeOptions === undefined) delete shellInput.NODE_OPTIONS;
  else shellInput.NODE_OPTIONS = nodeOptions;
  const shell = await loginShellEnv(shellInput);
  if (shell) {
    for (const [k, v] of Object.entries(shell)) {
      if (SHELL_ONLY.test(k) || DESKTOP_ONLY.test(k) || k.startsWith('CREW_')) continue;
      if (k === 'NODE_OPTIONS') nodeOptions = v;
      else if (k === 'PATH') env.PATH = [v, env.PATH].filter(Boolean).join(':');
      else env[k] = v;
    }
  } else {
    log('could not read the login shell environment; using the desktop session environment');
  }
  for (const k of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
    const v = withoutAppDir(env[k], appdir);
    if (v) env[k] = v;
    else delete env[k];
  }

  // The server itself runs without the user's NODE_OPTIONS; it hands them back to what it starts.
  delete env.NODE_OPTIONS;
  if (nodeOptions) env.CREW_USER_NODE_OPTIONS = nodeOptions;
  env.ELECTRON_RUN_AS_NODE = '1';
  env.CREW_DESKTOP = '1';
  env.CREW_PORT = String(port);
  return env;
}

// ---------------------------------------------------------------- server process

async function startServer(port) {
  const env = await serverEnv(port);
  let out = 'ignore';
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    try {
      if (fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch {
      /* no log yet */
    }
    out = fs.openSync(LOG_FILE, 'a');
  } catch (e) {
    // Without a writable log the server can still run.
    console.error(`[crew] cannot open ${LOG_FILE}: ${e?.message}`);
  }
  log(`starting server on port ${port}`);
  const proc = spawn(process.execPath, [SERVER_ENTRY], { cwd: os.homedir(), env, stdio: ['ignore', out, out] });
  if (typeof out === 'number') fs.closeSync(out);
  child = proc;
  childPort = port;
  proc.on('exit', (code, signal) => {
    log(`server exited (${signal || `code ${code}`})`);
    // Exits of servers we stopped or replaced on purpose are not crashes.
    if (child !== proc) return;
    child = null;
    if (quitting) return;
    if (booting) lostDuringBoot = true;
    else void onServerLost();
  });
  proc.on('error', (e) => log(`server failed to start: ${e.message}`));
  return proc;
}

/** 'ours' once this very process answers on the port, 'exited' if it died, else 'timeout'. */
function waitForServer(proc, port, ms) {
  const until = Date.now() + ms;
  const gone = () => proc.exitCode !== null || proc.signalCode !== null;
  return new Promise((resolve) => {
    const tick = async () => {
      if (gone()) return resolve('exited');
      const found = await probe(port);
      if (found.kind === 'crew' && found.pid === proc.pid) return resolve('ours');
      if (gone()) return resolve('exited');
      if (quitting || Date.now() > until) return resolve('timeout');
      setTimeout(tick, 250);
    };
    void tick();
  });
}

/** Stops the server this app started. Its exit is intentional, so it is not treated as a crash. */
function stopServer(timeoutMs = 8000) {
  const proc = child;
  child = null;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* gone */
      }
      resolve();
    }, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

async function onServerLost() {
  if (quitting) return;
  const now = Date.now();
  while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
  crashes.push(now);
  if (crashes.length > 3) {
    showError(tr('The Crew server keeps exiting unexpectedly'), logTail());
    return;
  }
  showLoading(tr('The server exited unexpectedly. Restarting...'));
  await boot();
}

/**
 * Shows the server's UI. A page already loaded from this same server is left alone (it
 * reconnects by itself); after a failed load or a switch to another server it is reloaded.
 */
async function loadUi(source) {
  updateTray();
  if (!win || win.isDestroyed()) return;
  const target = `${appOrigin()}/`;
  if (loadedFrom === source && win.webContents.getURL().startsWith(target)) return;
  try {
    await win.loadURL(target);
    loadedFrom = source;
  } catch (e) {
    loadedFrom = null;
    log(`could not load UI: ${e?.message}`);
  }
}

async function boot() {
  if (booting || quitting) return;
  booting = true;
  lostDuringBoot = false;
  try {
    // Our own server may still be running (a retry, or a reload after a network hiccup).
    if (childAlive()) {
      const found = await probe(childPort);
      if (found.kind === 'crew' && child && found.pid === child.pid) {
        attached = false;
        serverPort = childPort;
        await loadUi(`own:${found.pid}`);
        return;
      }
      await stopServer();
    }
    let port = configuredPort();
    let portRejected = false;
    for (let attempt = 0; attempt < 3 && !quitting; attempt++) {
      const found = await probe(port);
      if (found.kind === 'crew') {
        attached = true;
        attachedMisses = 0;
        serverPort = port;
        log(`attached to running server on port ${port}`);
        await loadUi(`ext:${port}:${found.pid}`);
        return;
      }
      // A port the server could not bind although nothing answers on 127.0.0.1 (e.g. a
      // listener on a LAN address while phone access binds 0.0.0.0) is treated as taken.
      if (found.kind === 'other' || found.kind === 'foreign' || portRejected) {
        const free = await findFreePort(port + 1);
        if (!free) {
          showError(tr('Port {port} is used by another program, and no free port was found', { port }), '');
          return;
        }
        log(`port ${port} is used by another program, using ${free}`);
        port = free;
      }
      if (!fs.existsSync(SERVER_ENTRY)) {
        showError(tr('Crew server files not found'), `Missing ${SERVER_ENTRY}\nRun npm run build:desktop first.`);
        return;
      }
      portRejected = false;
      const proc = await startServer(port);
      const result = await waitForServer(proc, port, 60_000);
      if (quitting) return;
      if (result === 'ours') {
        attached = false;
        serverPort = port;
        await loadUi(`own:${proc.pid}`);
        return;
      }
      if (result === 'timeout') {
        await stopServer();
        showError(tr('The Crew server took too long to start'), logTail());
        return;
      }
      // It exited. Code 3 means the port could not be bound: look again, and if nothing
      // answers there, move on to another port.
      lostDuringBoot = false;
      if (proc.exitCode !== 3) {
        showError(tr('The Crew server failed to start'), logTail());
        return;
      }
      portRejected = true;
    }
    if (!quitting) showError(tr('The Crew server failed to start'), logTail());
  } catch (e) {
    log(`boot failed: ${e?.stack}`);
    if (!quitting) showError(tr('The Crew server failed to start'), String(e?.message || e));
  } finally {
    booting = false;
    if (lostDuringBoot && !quitting && !attached && !childAlive()) {
      lostDuringBoot = false;
      void onServerLost();
    }
  }
}

/** An attached server may stop (its terminal closed); take over once it is really gone. */
setInterval(async () => {
  if (quitting || booting || !attached || !serverPort) return;
  const found = await probe(serverPort);
  // A refused connection or another program on the port counts; a restarting `tsx watch` is
  // back within a few seconds, and timeouts are not proof that it is gone.
  attachedMisses = found.kind === 'free' || found.kind === 'foreign' ? attachedMisses + 1 : 0;
  if (attachedMisses >= 3) {
    attachedMisses = 0;
    log('attached server went away, starting our own');
    attached = false;
    await boot();
  }
}, 5000).unref();

// ---------------------------------------------------------------- window

function isAppUrl(url) {
  if (url.startsWith('file://')) return url.startsWith(`file://${LOADING_PAGE}`) || url.startsWith(`file://${encodeURI(LOADING_PAGE)}`);
  return !!serverPort && (url.startsWith(`http://127.0.0.1:${serverPort}/`) || url.startsWith(`http://localhost:${serverPort}/`));
}

function showLoading(message) {
  if (!win || win.isDestroyed()) return;
  void win.loadFile(LOADING_PAGE, { query: { state: 'loading', msg: message, logo: logo || '', lang } }).catch(() => {});
}

function showError(title, detail) {
  log(`error: ${title}`);
  if (!win || win.isDestroyed()) return;
  void win.loadFile(LOADING_PAGE, { query: { state: 'error', msg: title, detail: detail || '', logo: logo || '', lang } }).catch(() => {});
  showWindow();
}

/** Opens http(s) links in the user's browser, but not for pages acting on their own in the background. */
function openExternal(url) {
  if (!/^https?:\/\//i.test(url)) return;
  if (!win || win.isDestroyed() || !win.isVisible() || !win.isFocused()) return;
  const now = Date.now();
  if (now - lastExternalOpen < 1000) return;
  lastExternalOpen = now;
  void shell.openExternal(url);
}

/** Saved bounds if they still fit a connected display, otherwise a size that fits the screen. */
function initialBounds() {
  const b = state.bounds;
  if (b?.width && b.height) {
    // A size saved without a place (older state files): the size, if it fits; the system places it.
    if (typeof b.x !== 'number' || typeof b.y !== 'number') {
      const area = screen.getPrimaryDisplay().workAreaSize;
      if (b.width <= area.width && b.height <= area.height) return { width: b.width, height: b.height };
    }
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x < a.x + a.width - 100 && b.x + b.width > a.x + 100 && b.y < a.y + a.height - 100 && b.y + b.height > a.y;
    });
    if (visible) return b;
  }
  const area = screen.getPrimaryDisplay().workAreaSize;
  return { width: Math.min(1440, Math.round(area.width * 0.92)), height: Math.min(920, Math.round(area.height * 0.92)) };
}

function createWindow() {
  const b = initialBounds();
  shownOnce = false;
  win = new BrowserWindow({
    width: b.width,
    height: b.height,
    x: typeof b.x === 'number' ? b.x : undefined,
    y: typeof b.y === 'number' ? b.y : undefined,
    minWidth: 880,
    minHeight: 560,
    title: 'Crew',
    icon: iconPath('512x512.png'),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#f7f7f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    if (!startHidden) showWindow();
  });

  let saveTimer = null;
  const rememberBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!win || win.isDestroyed() || !win.isVisible()) return;
      state.maximized = win.isMaximized();
      if (!state.maximized && !win.isMinimized()) state.bounds = win.getBounds();
      saveState();
    }, 500);
  };
  win.on('resize', rememberBounds);
  win.on('move', rememberBounds);
  win.on('maximize', rememberBounds);
  win.on('unmaximize', rememberBounds);

  // Closing the window keeps Crew running in the tray, like closing a chat app.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!state.trayNoticeShown && Notification.isSupported()) {
      state.trayNoticeShown = true;
      saveState();
      new Notification({
        title: tr('Crew is still running in the background'),
        body: attached ? tr('The window is hidden. Reopen it from the tray icon.') : tr('Bots and scheduled tasks keep working. Reopen or quit from the tray icon.'),
        icon: iconPath('512x512.png'),
      }).show();
    }
  });

  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    // An upload or screenshot opened full size (an image Crew serves as one, never as a page): in a window of Crew's own, which sends the access
    // token (the user's browser has none).
    if (isAppUrl(url) && new URL(url).pathname.startsWith('/api/uploads/')) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  wc.on('page-title-updated', (_e, title) => {
    const m = String(title).match(/^\((\d+)\)/);
    const unread = m ? Number(m[1]) : 0;
    app.setBadgeCount(unread);
    if (tray) tray.setToolTip(unread ? `Crew · ${unread} unread` : 'Crew');
  });
  wc.on('render-process-gone', (_e, details) => {
    log(`renderer gone: ${details.reason}`);
    if (!quitting && details.reason !== 'clean-exit') setTimeout(() => !wc.isDestroyed() && wc.reload(), 1000);
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || quitting || code === -3) return;
    // The window now shows Chromium's error page at the app URL; make sure boot() reloads.
    loadedFrom = null;
    log(`load failed ${code} ${desc} ${url}`);
    if (url.startsWith('http')) setTimeout(() => void boot(), 1500);
  });
}

function showWindow() {
  if (quitting) return;
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  if (!shownOnce) {
    shownOnce = true;
    // maximize() also shows the window, so it waits until the window should appear.
    if (state.maximized) win.maximize();
  }
  win.show();
  win.focus();
}

// ---------------------------------------------------------------- tray & autostart

/** True when this process runs from our own AppImage (APPIMAGE may be inherited from another one). */
function inOwnAppImage() {
  const appdir = process.env.APPDIR;
  return app.isPackaged && !!process.env.APPIMAGE && !!appdir && process.execPath.startsWith(`${appdir}/`);
}

function launchCommand() {
  const exe = inOwnAppImage() ? process.env.APPIMAGE : process.execPath;
  const args = app.isPackaged ? [] : [APP_ROOT];
  if (app.commandLine.hasSwitch('no-sandbox')) args.push('--no-sandbox');
  const quote = (s) => (/[\s"'\\$`]/.test(s) ? `"${s.replace(/(["\\$`])/g, '\\$1')}"` : s);
  return [exe, ...args].map(quote).join(' ');
}

function autostartEnabled() {
  try {
    const text = fs.readFileSync(AUTOSTART_FILE, 'utf8');
    // GNOME "Startup Applications" disables an entry without deleting it.
    return !/^\s*(X-GNOME-Autostart-enabled\s*=\s*(false|0)|Hidden\s*=\s*true)\s*$/im.test(text);
  } catch {
    return false;
  }
}

function setAutostart(on) {
  try {
    if (on) {
      fs.mkdirSync(path.dirname(AUTOSTART_FILE), { recursive: true });
      fs.writeFileSync(
        AUTOSTART_FILE,
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=Crew',
          'Comment=Start Crew in the background so bots and scheduled tasks work from login',
          `Exec=${launchCommand()} --hidden`,
          'Icon=crew',
          'Terminal=false',
          'X-GNOME-Autostart-enabled=true',
          '',
        ].join('\n'),
      );
    } else {
      fs.rmSync(AUTOSTART_FILE, { force: true });
    }
  } catch (e) {
    dialog.showErrorBox(tr('Could not change the login item'), String(e?.message));
  }
  updateTray();
  return autostartEnabled();
}

function updateTray() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: tr('Open Crew'), click: showWindow },
    { label: tr('Open in Browser'), enabled: !!serverPort, click: () => void shell.openExternal(browserUrl()) },
    { type: 'separator' },
    { label: tr('Start at Login (in Background)'), type: 'checkbox', checked: autostartEnabled(), click: (item) => setAutostart(item.checked) },
    { label: tr('View Server Log'), click: () => void shell.openPath(LOG_FILE) },
    { type: 'separator' },
    { label: attached ? tr('Quit (the server runs in another process and keeps working)') : tr('Quit Crew (stops all bots)'), click: () => void quitApp() },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(iconPath('tray.png')));
  tray.setToolTip('Crew');
  tray.on('click', showWindow);
  updateTray();
}

/**
 * The Dock and the app menu show the icon desktop/install.mjs put in the user's icon theme, so the
 * installed app rewrites it to the chosen logo (and leaves everything alone when not installed).
 */
function syncDockIcons() {
  if (!fs.existsSync(DESKTOP_ENTRY)) return;
  let changed = false;
  for (const s of ICON_SIZES) {
    const dest = path.join(ICON_THEME, `${s}x${s}`, 'apps', 'crew.png');
    try {
      const png = fs.readFileSync(iconPath(`${s}x${s}.png`));
      if (fs.existsSync(dest) && fs.readFileSync(dest).equals(png)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(`${dest}.tmp`, png);
      fs.renameSync(`${dest}.tmp`, dest);
      changed = true;
    } catch (e) {
      log(`icon ${s}x${s}: ${e?.message}`);
    }
  }
  if (!changed) return;
  // Same refresh as install.mjs: GNOME notices the theme folder's new time.
  const now = new Date();
  try {
    fs.utimesSync(ICON_THEME, now, now);
  } catch {
    /* no theme folder */
  }
  if (fs.existsSync(path.join(ICON_THEME, 'icon-theme.cache'))) spawn('gtk-update-icon-cache', ['-f', '-t', ICON_THEME], { stdio: 'ignore' }).on('error', () => {});
}

/** Follows Settings → Appearance → App icon: window, tray and Dock icons. */
function applyLogo() {
  const next = chosenLogo();
  if (next === logo) return;
  logo = next;
  log(`logo: ${logo || 'default'}`);
  if (win && !win.isDestroyed()) win.setIcon(nativeImage.createFromPath(iconPath('512x512.png')));
  if (tray) tray.setImage(nativeImage.createFromPath(iconPath('tray.png')));
  syncDockIcons();
}

/** Follows Settings → Appearance → Language: the menus (the page changes by itself). */
function applyLang() {
  const next = chosenLang();
  if (next === lang) return;
  lang = next;
  createMenu();
  updateTray();
}

function createMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Crew',
        submenu: [
          { label: tr('Hide Window'), accelerator: 'CmdOrCtrl+W', click: () => win?.hide() },
          { label: tr('Open in Browser'), click: () => serverPort && void shell.openExternal(browserUrl()) },
          { type: 'separator' },
          { label: tr('Quit'), accelerator: 'CmdOrCtrl+Q', click: () => void quitApp() },
        ],
      },
      {
        label: tr('Edit'),
        submenu: [
          { role: 'undo', label: tr('Undo') },
          { role: 'redo', label: tr('Redo') },
          { type: 'separator' },
          { role: 'cut', label: tr('Cut') },
          { role: 'copy', label: tr('Copy') },
          { role: 'paste', label: tr('Paste') },
          { role: 'selectAll', label: tr('Select All') },
        ],
      },
      {
        label: tr('View'),
        submenu: [
          { role: 'reload', label: tr('Reload') },
          { role: 'toggleDevTools', label: tr('Developer Tools') },
          { type: 'separator' },
          { role: 'resetZoom', label: tr('Actual Size') },
          { role: 'zoomIn', label: tr('Zoom In') },
          { role: 'zoomOut', label: tr('Zoom Out') },
          { type: 'separator' },
          { role: 'togglefullscreen', label: tr('Toggle Full Screen') },
        ],
      },
    ]),
  );
}

// ---------------------------------------------------------------- lifecycle

async function quitApp() {
  if (quitting) return;
  quitting = true;
  log('quitting');
  // app.exit() below returns before the app is gone; a settings change seen after it would still be applied.
  fs.unwatchFile(SETTINGS_FILE);
  if (win && !win.isDestroyed()) win.hide();
  saveState();
  if (!attached) await stopServer();
  if (tray) tray.destroy();
  tray = null;
  // Someone reopened Crew while it was shutting down: start again once we are gone.
  if (relaunchRequested) {
    app.relaunch({
      execPath: inOwnAppImage() ? process.env.APPIMAGE : process.execPath,
      args: process.argv.slice(1).filter((a) => a !== '--hidden' && a !== '--quit'),
    });
  }
  app.exit(0);
}

/** IPC is only for Crew's own top-level page, never for previewed sites. */
function fromOwnPage(e) {
  const frame = e.senderFrame;
  if (!frame || !win || win.isDestroyed() || frame !== win.webContents.mainFrame) return false;
  return isAppUrl(frame.url || '');
}

function registerIpc() {
  ipcMain.on('vc:show', (e) => fromOwnPage(e) && showWindow());
  ipcMain.on('vc:retry', (e) => {
    if (!fromOwnPage(e)) return;
    crashes.length = 0;
    void boot();
  });
  ipcMain.on('vc:open-logs', (e) => fromOwnPage(e) && void shell.openPath(LOG_FILE));
  ipcMain.handle('vc:info', (e) => {
    if (!fromOwnPage(e)) return null;
    return {
      version: app.getVersion(),
      autostart: autostartEnabled(),
      attached,
      sandboxed: !app.commandLine.hasSwitch('no-sandbox'),
      logFile: LOG_FILE,
      packaged: app.isPackaged,
    };
  });
  ipcMain.handle('vc:set-autostart', (e, on) => (fromOwnPage(e) ? setAutostart(!!on) : null));
}

function isOwnFrame(url, isMainFrame) {
  return isMainFrame !== false && isAppUrl(url || '');
}

function registerPermissions() {
  const ses = session.defaultSession;
  // Crew's own pages' requests to Crew's server carry the access token; nothing else does: not a
  // previewed page (an iframe, or a worker it starts) asking for Crew's URLs, and no cookie, which
  // would go to every port of 127.0.0.1, the dev servers too.
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    const headers = details.requestHeaders;
    try {
      const u = new URL(details.url);
      const own = serverPort && (u.protocol === 'http:' || u.protocol === 'ws:') && (u.host === `127.0.0.1:${serverPort}` || u.host === `localhost:${serverPort}`);
      const topFrame = details.resourceType === 'mainFrame' || (details.frame && !details.frame.parent);
      if (own && topFrame && accessToken()) headers['X-Crew-Token'] = accessToken();
    } catch {
      /* not a URL, or the frame is gone */
    }
    cb({ requestHeaders: headers });
  });
  // Previewed sites run in iframes: like in Chrome they may write to the clipboard and go
  // fullscreen, but they never read the clipboard; only Crew itself shows notifications.
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return cb(true);
    cb(permission === 'notifications' && isOwnFrame(details.requestingUrl, details.isMainFrame));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => {
    if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return true;
    if (permission !== 'notifications') return false;
    return isOwnFrame(details?.requestingUrl || `${origin}/`, details?.isMainFrame);
  });
}

if (wantsQuit) {
  // `crew --quit`: a running instance receives { quit: true } and shuts down.
  app.requestSingleInstanceLock({ quit: true });
  app.exit(0);
} else if (legacyInstance()) {
  // The old VibeCrew holds the port and the data; running both would mix them up.
  dialog.showErrorBox(tr('The old VibeCrew is still running'), tr('VibeCrew has been renamed to Crew. Quit the old VibeCrew from its tray menu first, then open Crew.'));
  app.exit(0);
} else if (!app.requestSingleInstanceLock({ quit: false })) {
  app.exit(0);
} else {
  app.on('second-instance', (_e, _argv, _cwd, data) => {
    if (data?.quit) void quitApp();
    else if (quitting) relaunchRequested = true;
    else showWindow();
  });

  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    void quitApp();
  });
  app.on('window-all-closed', () => {
    /* keep running in the tray */
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void quitApp());

  app.whenReady().then(() => {
    registerPermissions();
    registerIpc();
    lang = chosenLang();
    createMenu();
    createWindow();
    createTray();
    showLoading(tr('Starting Crew...'));
    void boot();
    syncDockIcons();
    // The server writes settings.json (atomically) when the logo or the language is changed on any device.
    fs.watchFile(SETTINGS_FILE, { interval: 1500 }, () => {
      token = '';
      applyLogo();
      applyLang();
    });
  });
}
