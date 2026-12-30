// The packaged desktop app, each test in a throwaway HOME so the real profile and icon theme are
// never touched: its icons follow the logo setting, and an old VibeCrew home is migrated.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { freePort, ROOT, tempDir } from '../helpers/server';

/** The access token Crew's API wants from every client (server/security.ts), from the server's settings in `crewHome`. */
const tokenIn = (crewHome: string) => ({ 'x-crew-token': String(JSON.parse(fs.readFileSync(path.join(crewHome, 'settings.json'), 'utf8')).token) });

// The local build by default; CREW_DESKTOP_EXE points at another one, e.g. a downloaded release.
const EXE = process.env.CREW_DESKTOP_EXE || path.join(ROOT, 'release/linux-unpacked/crew');
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];

test.skip(!fs.existsSync(EXE), 'run `npm run desktop:pack` first');

function envFor(home: string, port: number, extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC_|CREW_|VIBECREW_|XDG_CONFIG_HOME$|XDG_DATA_HOME$)/.test(k)) env[k] = v;
  // In English whatever this computer speaks; and no update check: the packaged app's server asks GitHub nothing while under test.
  return { ...env, HOME: home, CREW_PORT: String(port), CREW_FAKE_AGENT: '1', CREW_UPDATE_CHECK: '0', LANG: 'en_US.UTF-8', LANGUAGE: '', LC_ALL: '', ...extra };
}

async function launch(env: Record<string, string>, args: string[] = []) {
  const app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', ...args], env, timeout: 60_000 });
  const win = await app.firstWindow();
  const firstUrl = win.url();
  await expect.poll(() => win.url(), { timeout: 30_000 }).toMatch(/^http:\/\/127\.0\.0\.1:/);
  await win.waitForSelector('.brand', { timeout: 60_000 });
  return { app, win, firstUrl };
}

function seedSettings(crewHome: string, settings: Record<string, unknown>) {
  fs.mkdirSync(crewHome, { recursive: true });
  fs.writeFileSync(path.join(crewHome, 'settings.json'), JSON.stringify(settings));
}

test('the menus and the loading page are in the language chosen in Settings, and follow a change', async () => {
  const root = tempDir('crew-desktop-lang');
  const vchome = path.join(root, 'crewhome');
  const port = await freePort();
  seedSettings(vchome, { guideDone: true, language: 'zh' });
  const env = envFor(path.join(root, 'home'), port, { CREW_HOME: vchome, CREW_PROJECTS: path.join(root, 'projects') });
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  try {
    const { app, win, firstUrl } = await launch(env, [`--user-data-dir=${path.join(root, 'ud')}`]);
    const menu = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.flatMap((i) => [i.label, ...(i.submenu?.items.map((x) => x.label) ?? [])]) ?? []);
    expect(firstUrl).toContain('lang=zh');
    expect(await menu()).toEqual(expect.arrayContaining(['编辑', '全选', '退出']));
    await expect(win.locator('.sidebar')).toContainText('设置');
    // Changed on another device: the menus follow at once, the page the next time it opens.
    await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...tokenIn(vchome) }, body: JSON.stringify({ language: 'en' }) });
    await expect.poll(menu, { timeout: 15_000 }).toEqual(expect.arrayContaining(['Edit', 'Select All', 'Quit']));
    await win.reload();
    await expect(win.locator('.sidebar')).toContainText('Settings');
    await app.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the terminal is a real one: its compiled module loads on this system', async () => {
  const root = tempDir('crew-desktop-pty');
  const vchome = path.join(root, 'crewhome');
  const port = await freePort();
  seedSettings(vchome, { guideDone: true, language: 'en' });
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  try {
    const { app } = await launch(envFor(path.join(root, 'home'), port, { CREW_HOME: vchome, CREW_PROJECTS: path.join(root, 'projects') }), [`--user-data-dir=${path.join(root, 'ud')}`]);
    const boot = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { headers: tokenIn(vchome) });
    expect(((await boot.json()) as { features: { pty: boolean } }).features.pty).toBe(true);
    await app.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('window, tray and installed Dock icons follow the logo setting', async () => {
  const root = tempDir('crew-desktop-logo');
  const home = path.join(root, 'home');
  const theme = path.join(home, '.local/share/icons/hicolor');
  const vchome = path.join(root, 'crewhome');
  // An "installed" app: menu entry plus the default icons, as desktop/install.mjs leaves them.
  fs.mkdirSync(path.join(home, '.local/share/applications'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/share/applications/crew.desktop'), '[Desktop Entry]\nName=Crew\nIcon=crew\n');
  for (const s of SIZES) {
    fs.mkdirSync(path.join(theme, `${s}x${s}/apps`), { recursive: true });
    fs.copyFileSync(path.join(ROOT, `desktop/icons/${s}x${s}.png`), path.join(theme, `${s}x${s}/apps/crew.png`));
  }
  // Not a first use, and in English whatever this computer speaks.
  seedSettings(vchome, { guideDone: true, language: 'en' });
  const themeIs = (id: string) => SIZES.every((s) => fs.readFileSync(path.join(theme, `${s}x${s}/apps/crew.png`)).equals(fs.readFileSync(path.join(ROOT, `desktop/logos/${id}/${s}x${s}.png`))));
  const port = await freePort();
  const env = envFor(home, port, { CREW_HOME: vchome, CREW_PROJECTS: path.join(root, 'projects') });
  const log = () => (fs.existsSync(path.join(vchome, 'logs/server.log')) ? fs.readFileSync(path.join(vchome, 'logs/server.log'), 'utf8') : '');
  try {
    let { app, win, firstUrl } = await launch(env, [`--user-data-dir=${path.join(root, 'ud')}`]);
    expect(firstUrl).toMatch(/loading\.html/);
    expect(themeIs('c')).toBe(true);

    // Changed through the API (another device): the Dock icons follow.
    await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...tokenIn(vchome) }, body: JSON.stringify({ logo: 'orbit' }) });
    await expect.poll(() => themeIs('orbit'), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => log(), { timeout: 15_000 }).toContain('logo: orbit');

    // Changed in the window's own Settings page.
    await win.locator('.sb-nav-item[title="Settings"]').click();
    await win.locator('.logo-choice', { hasText: /wave/i }).click();
    await expect.poll(() => themeIs('wave'), { timeout: 15_000 }).toBe(true);
    expect(await win.locator('.brand .logo').innerHTML()).toContain('M42 48V80');
    await app.close();

    // Changed while closed: synced at the next start, loading page included.
    const sfile = path.join(vchome, 'settings.json');
    fs.writeFileSync(sfile, JSON.stringify({ ...JSON.parse(fs.readFileSync(sfile, 'utf8')), logo: 'bot' }));
    ({ app, win, firstUrl } = await launch(env, [`--user-data-dir=${path.join(root, 'ud')}`]));
    expect(firstUrl).toContain('logo=bot');
    await expect.poll(() => themeIs('bot'), { timeout: 15_000 }).toBe(true);
    await app.close();

    // Not installed (no menu entry): the icon theme is left alone.
    fs.rmSync(path.join(home, '.local/share/applications/crew.desktop'));
    fs.writeFileSync(sfile, JSON.stringify({ ...JSON.parse(fs.readFileSync(sfile, 'utf8')), logo: 'code' }));
    ({ app } = await launch(env, [`--user-data-dir=${path.join(root, 'ud')}`]));
    await new Promise((r) => setTimeout(r, 2500));
    expect(themeIs('bot')).toBe(true);
    await app.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quits cleanly when the logo changes at the very end, with the tray icon already gone', async () => {
  const root = tempDir('crew-desktop-quit');
  const vchome = path.join(root, 'crewhome');
  const port = await freePort();
  seedSettings(vchome, { guideDone: true, language: 'en', logo: 'c' });
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  const files = { settings: path.join(vchome, 'settings.json'), polled: path.join(root, 'polled'), error: path.join(root, 'error') };
  let kill = () => {};
  try {
    const { app } = await launch(envFor(path.join(root, 'home'), port, { CREW_HOME: vchome, CREW_PROJECTS: path.join(root, 'projects') }), [`--user-data-dir=${path.join(root, 'ud')}`]);
    const proc = app.process();
    kill = () => void proc.kill('SIGKILL');
    const listeners = await app.evaluate(({ app, Tray }, files) => {
      const fs = process.getBuiltinModule('node:fs');
      // Reported here instead of in Electron's error box, which would keep the app open until someone clicks it.
      process.on('uncaughtException', (e) => {
        fs.writeFileSync(files.error, String(e.stack));
        app.exit(1);
      });
      // Node shares one watcher per file, so this is the one the app follows its settings with.
      const watcher = fs.watchFile(files.settings, { interval: 1500 }, () => {});
      const destroy = Tray.prototype.destroy;
      Tray.prototype.destroy = function () {
        destroy.call(this);
        // app.exit() returns before the app is gone: the watcher's next look at the file can still come.
        setImmediate(() => {
          fs.writeFileSync(files.settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(files.settings, 'utf8')), logo: 'orbit' }));
          const stat = fs.statSync(files.settings);
          watcher.emit('change', stat, stat);
          fs.writeFileSync(files.polled, '');
        });
      };
      return watcher.listenerCount('change');
    }, files);
    expect(listeners).toBe(2);
    // Not app.close(): it would wait for as long as an app that hangs does. The reply is lost when the app goes first.
    void app.evaluate(({ app }) => app.quit()).catch(() => {});
    await expect.poll(() => proc.exitCode, { timeout: 20_000 }).not.toBeNull();
    expect(fs.existsSync(files.error) ? fs.readFileSync(files.error, 'utf8') : '').toBe('');
    expect(proc.exitCode).toBe(0);
    expect(fs.existsSync(files.polled)).toBe(true);
  } finally {
    kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A home folder as VibeCrew (the old name) left it. */
function oldHome(home: string) {
  fs.mkdirSync(path.join(home, '.config', 'VibeCrew'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'VibeCrew', 'marker.txt'), 'profile');
  fs.mkdirSync(path.join(home, '.vibecrew'), { recursive: true });
  fs.writeFileSync(path.join(home, '.vibecrew', 'settings.json'), JSON.stringify({ token: 'x', initialized: true, defaultPermission: 'ask' }));
  fs.writeFileSync(path.join(home, '.vibecrew', 'desktop.json'), JSON.stringify({ trayNoticeShown: true, bounds: { width: 1111, height: 777 } }));
}

test('first start after the rename moves the browser profile and the data', async () => {
  const root = tempDir('crew-desktop-migrate');
  const home = path.join(root, 'home');
  oldHome(home);
  const port = await freePort();
  try {
    const { app, win } = await launch(envFor(home, port));
    expect(fs.existsSync(path.join(home, '.config', 'Crew', 'marker.txt'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.config', 'VibeCrew'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.crew', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.vibecrew'))).toBe(false);
    const b = await (await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { headers: tokenIn(path.join(home, '.crew')) })).json();
    expect(b.settings.defaultPermission).toBe('ask');
    // The window state was read after the move (frame decorations add a few pixels).
    expect(Math.abs((await win.evaluate(() => window.outerWidth)) - 1111)).toBeLessThan(30);
    expect(await win.title()).toBe('Crew');
    await app.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses to start next to a running VibeCrew, moving nothing', async () => {
  const root = tempDir('crew-desktop-legacy');
  const home = path.join(root, 'home');
  oldHome(home);
  // A live VibeCrew: its lock points at a running process (this one).
  fs.symlinkSync(`somehost-${process.pid}`, path.join(home, '.config', 'VibeCrew', 'SingletonLock'));
  try {
    const child = spawn(EXE, ['--no-sandbox'], { env: envFor(home, await freePort()), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve('timeout');
      }, 20_000);
      child.on('exit', (c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
    expect(code).toBe(0);
    expect(out).toContain('old VibeCrew');
    expect(fs.existsSync(path.join(home, '.vibecrew'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.config', 'VibeCrew', 'marker.txt'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.crew'))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
