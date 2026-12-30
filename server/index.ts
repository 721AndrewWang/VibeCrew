import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { type WebSocket, WebSocketServer } from 'ws';
import { appIconSvg } from '../shared/logos';
import type { ClientEvent } from '../shared/types';
import { apiRouter, lanUrl, tailscaleUrl } from './api';
import { closeBrowser } from './browser';
import { bus } from './bus';
import { stopAllCheckRuns } from './checkRunner';
import { checkAuth } from './claudeAuth';
import { APP_NAME, APP_VERSION, findChrome, findClaudeExecutable, HOME_DIR, lanAddress, WEB_DIST } from './config';
import { damagedNotice } from './dataFiles';
import { devServerForwardedPort, stopAllDevServers } from './devserver';
import { recoverDrafts } from './drafts';
import { initIfNeeded } from './entities';
import { stopGateway, syncGateway } from './gateway';
import { closeGithub, startGithub } from './github';
import { stopBroker, syncBroker } from './hardening/broker';
import { agentPeer, DEV_REQUEST_HEADER, fence, refuse, refuseDevRequests } from './hardening/fence';
import { redactForUi } from './hardening/redactor';
import { installRedaction, redactResponses } from './hardening/secrets';
import { setJailPorts, setJailReservedPorts, setJailRoots } from './jail';
import { recoverJobs, stopAllJobs } from './jobs';
import { recoverLayers, resumeRouters } from './layers';
import { logger } from './log';
import { closeAllSessions } from './orchestrator';
import { startOutsideEditNotes } from './outsideEdits';
import { closeAllPreviews } from './preview';
import { configOf } from './projects';
import { startRoutines } from './routines';
import { guard, wsAllowed } from './security';
import { recoverSpeculations } from './speculative';
import { entriesMayBeMissing, flushAll, projects as projectsStore, settings } from './store';
import { closeAllTerminals, closeTerminal, detachTerminals, openTerminal, terminalInput, terminalResize } from './terminal';
import { stopAllTestRuns } from './testRunner';
import { startTriggers } from './triggers';
import { startUpdateCheck } from './update';
import { closeWatchdog, startWatchdog } from './watchdog';
import { fallbackNotice, stopAllWatches } from './watcher';
import { reconcileWorkspaces } from './workspaces';

const log = logger('server');
// Before anything logs or answers: secrets never reach a log, a file or the UI (ADR 104).
installRedaction();

// The jail the project's code runs in keeps every project's folder (server/jail).
setJailRoots(() => projectsStore.all().map((p) => p.path));
// Where it has a network of its own: the local services its project names, and its own dev server (a test run may use it).
// Crew's own port and the preview's (server/preview): never where a jail's listener comes out.
setJailReservedPorts(() => [settings.get().port, ...Array.from({ length: 200 }, (_, i) => 4400 + i)]);
setJailPorts((top) => {
  const project = projectsStore
    .all()
    .filter((p) => top === p.path || top.startsWith(p.path + path.sep) || p.path.startsWith(top + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!project) return [];
  const devPort = devServerForwardedPort(project.id);
  return [...new Set([...(configOf(project).localPorts ?? []), ...(devPort ? [devPort] : [])])].filter((p) => p !== settings.get().port);
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
app.use(refuseDevRequests);
// Processes Crew started (agents, their commands) may not drive Crew itself (ADR 104): refused, and
// audited, ahead of the token check, whatever they send.
app.use('/api', fence);
app.use(guard);
app.use('/api', redactResponses);
app.use('/api', apiRouter());

// The favicon follows the logo chosen in Settings → Appearance; it is drawn here, built UI or not.
app.get('/icon.svg', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('image/svg+xml').send(appIconSvg(settings.get().logo));
});

const hasWeb = fs.existsSync(path.join(WEB_DIST, 'index.html'));
if (hasWeb) {
  // The web app's PNG icons are rendered at build time.
  app.get(['/icon-192.png', '/icon-512.png'], (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(`logos/${settings.get().logo}-${req.path.includes('192') ? 192 : 512}.png`, { root: WEB_DIST }, (err) => err && next());
  });
  app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api\/).*/, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile('index.html', { root: WEB_DIST });
  });
} else {
  app.get('/', (_req, res) => {
    res
      .type('html')
      .send(
        '<meta charset="utf-8"><body style="font-family:system-ui;padding:40px"><h2>Crew server is running</h2><p>The UI hasn\'t been built yet: run <code>npm run build</code> and restart, or use <code>npm run dev</code> for dev mode (the UI is on port 5173).</p></body>',
      );
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://x');
  const agent = req.headers[DEV_REQUEST_HEADER] !== undefined ? -1 : agentPeer(req.socket);
  if (agent !== null) {
    if (agent > 0) refuse(agent, 'WebSocket /ws');
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname !== '/ws' || !wsAllowed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws: WebSocket) => {
  const send = (data: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(redactForUi(JSON.stringify(data)));
  };
  const off = bus.on(send);
  // Usually out of inotify from startup, before this browser connected.
  const watchNotice = fallbackNotice();
  if (watchNotice) send(watchNotice);
  // Found at startup too, before anyone could be told.
  const damaged = damagedNotice(HOME_DIR, entriesMayBeMissing());
  if (damaged) send(damaged);
  const termSend = new Map<string, (d: string) => void>();

  ws.on('message', (raw) => {
    let ev: ClientEvent;
    try {
      ev = JSON.parse(String(raw));
    } catch {
      return;
    }
    try {
      switch (ev.t) {
        case 'term_open': {
          const fn = (data: string) => send({ t: 'term_data', id: ev.id, data });
          termSend.set(ev.id, fn);
          openTerminal(ev.id, ev.projectId, ev.cols, ev.rows, fn, (code) => send({ t: 'term_exit', id: ev.id, code }), ev.command);
          break;
        }
        case 'term_input':
          terminalInput(ev.id, ev.data);
          break;
        case 'term_resize':
          terminalResize(ev.id, ev.cols, ev.rows);
          break;
        case 'term_close':
          closeTerminal(ev.id);
          termSend.delete(ev.id);
          break;
        case 'ping':
          send({ t: 'pong' });
          break;
      }
    } catch (e) {
      send({ t: 'notify', title: 'Action failed', body: (e as Error).message, level: 'error' });
    }
  });

  ws.on('close', () => {
    off();
    for (const fn of termSend.values()) detachTerminals(fn);
  });
});

async function main() {
  const damaged = damagedNotice(HOME_DIR, entriesMayBeMissing());
  if (damaged) log[damaged.level](`${damaged.title}. ${damaged.body}`);
  await initIfNeeded();
  // Before anything can start a session: sessions get the gateway's address when they start.
  await syncGateway();
  await syncBroker();
  const layers = recoverLayers();
  // Speculative runs a restart cut off go first, branch and all, so reconciling does not keep their branches.
  await recoverSpeculations().catch((e) => log.warn('recover speculative runs:', e));
  await reconcileWorkspaces(layers.live).catch((e) => log.warn('reconcile workspaces:', e));
  startTriggers();
  recoverDrafts();
  resumeRouters(layers);
  recoverJobs();
  startRoutines();
  startOutsideEditNotes();
  startWatchdog();
  startGithub();
  startUpdateCheck();
  void checkAuth(true).then((a) => {
    if (!a.cliFound) console.warn('⚠️  Claude Code CLI (claude) not found. Install it first: npm i -g @anthropic-ai/claude-code');
    else if (!a.ready && a.method === 'provider') console.warn("⚠️  The model provider isn't set up yet: fill in the URL, key and model in Crew under Settings → Model connection.");
    else if (!a.ready)
      console.warn("⚠️  Claude Code isn't logged in. Run `claude auth login` in a terminal, or enter an API key or pick another model provider in Crew under Settings → Model connection.");
  });

  const s = settings.get();
  // CREW_PORT=0 asks for any free port, picked by the system as the server binds: nothing can take it
  // in between (the test harness runs many servers side by side this way). The bound port is printed and kept.
  const asked = process.env.CREW_PORT?.trim();
  const port = asked && /^\d+$/.test(asked) ? Number(asked) : s.port;
  const host = s.lanEnabled ? '0.0.0.0' : '127.0.0.1';
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`❌ Port ${port} is already in use. Crew may already be running (open http://localhost:${port}), or use CREW_PORT=<another port> npm start.`);
      // The desktop app reads exit code 3 as "port taken".
      process.exit(3);
    }
    log.error(e);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const bound = (server.address() as AddressInfo | null)?.port ?? port;
    if (bound !== s.port) settings.update({ port: bound });
    // The access token rides along: Crew's API takes no request without it, from this machine either (security.ts).
    const local = `http://localhost:${bound}/?token=${encodeURIComponent(settings.get().token)}`;
    console.log(`\n  🤖 ${APP_NAME} ${APP_VERSION} is running\n`);
    // The desktop app sends the token itself; its log needn't hold it.
    console.log(`  Local:       ${process.env.CREW_DESKTOP ? `http://localhost:${bound}` : local}`);
    const lan = lanUrl();
    if (lan) console.log(`  Phone:       ${lan}`);
    const ts = tailscaleUrl();
    if (ts) console.log(`  Tailscale:   ${ts}`);
    else if (lanAddress()) console.log('  Phone:       off (turn it on in Settings → Phone access)');
    console.log(`  Data dir:    ${HOME_DIR}`);
    console.log(`  Claude:      ${findClaudeExecutable() || 'not found'}`);
    console.log(`  Browser:     ${findChrome() || 'not found (screenshots/browser tests unavailable)'}`);
    if (!hasWeb) console.log("\n  ⚠️  The UI isn't built yet. Run npm run build and restart.");
    console.log('');
    if (process.argv.includes('--open') && !process.env.CREW_DESKTOP) {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      spawn(opener, [local], { stdio: 'ignore', detached: true })
        .on('error', () => {})
        .unref();
    }
  });
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down…');
  flushAll();
  closeWatchdog();
  closeGithub();
  closeAllSessions();
  closeAllTerminals();
  closeAllPreviews();
  void stopGateway();
  void stopBroker();
  await Promise.race([Promise.all([stopAllDevServers(), stopAllTestRuns(), stopAllCheckRuns(), stopAllJobs(), closeBrowser(), stopAllWatches()]), new Promise((r) => setTimeout(r, 4000))]);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (e) => log.error('uncaught exception', e));
process.on('unhandledRejection', (e) => log.error('unhandled rejection', e));

void main();
