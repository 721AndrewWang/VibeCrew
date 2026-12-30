import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import QRCode from 'qrcode';
import { isLogoId } from '../shared/logos';
import { WORKER_ACTIVE } from '../shared/status';
import type { Attachment, AuditEntry, Bootstrap, FilteredSource, GatewayProvider, GatewaySettings, RecordedStep, SourceRule } from '../shared/types';
import { memoryFile, readMemory } from './agents/prompts';
import { forgetDocBackups, listTurns, revertNotice, revertTurn, turnFileDiff, turnSummary } from './agents/recorder';
import { sendRequest } from './apiRequest';
import { auditEntries } from './audit';
import { hasBrowser, screenshot } from './browser';
import { bus } from './bus';
import { channelRoutes } from './channels';
import { checkRun } from './checkRunner';
import { authStatus, checkAuth, testConnection } from './claudeAuth';
import { APP_VERSION, lanAddress, tailscaleAddress } from './config';
import { csvPreview } from './csvPreview';
import { BOT_TEMPLATES, MODEL_OPTIONS, PLUGINS } from './data/catalog';
import { PROVIDER_PRESETS } from './data/providers';
import { devServer, devServerStates } from './devserver';
import { docPreview, docPreviewPage } from './docPreview';
import { documentText, headDocDiff, isTextDoc, sheetPreview } from './docText';
import { approveDraft, createDraft, discardDraft, listDrafts } from './drafts';
import { codexReady } from './engines/codex/bot';
import { assertWorkspaceIdle, createBot, createGroup, deleteBot, deleteChat, updateBot, updateChat } from './entities';
import { frictionReport } from './friction';
import { addImportedProvider, gatewayOn, gatewayReport, syncGateway, testGateway } from './gateway';
import { normalizeGateway } from './gateway/config';
import { githubStatuses, pollGithub, syncGithub } from './github';
import { guardTool } from './guard';
import { brokerConnection, syncBroker } from './hardening/broker';
import { acceptImprovement, editSettingProposal, listImprovements, proposeImprovements, rejectImprovement, revertImprovement } from './improve';
import { jailAvailable, jailNetworkAvailable } from './jail';
import { getJob, jobLog, listJobs, stopJob } from './jobs';
import { activeWorkers, dismissWorker, invalidateRouters, listWorkers, refreshWorkerSessions, routerInfos, stopWorker, unsubscribeWorker } from './layers';
import { subscriptionsOn } from './layers/subscriptions';
import { DraftEdit, draftSkill, editSkillDraft, skillCandidates } from './learnSkills';
import { logger } from './log';
import { botStatuses, invalidateAllSessions, invalidateProject, resetChat, resolveApproval, sendUserMessage, setPreviewPage, stopChat, systemMessage } from './orchestrator';
import { noteEditorWrite } from './outsideEdits';
import { ensurePreview, previewInfos, restartPreviews } from './preview';
import { listProjectFiles, searchProject } from './projectSearch';
import {
  allProjects,
  chatProjectId,
  createProject,
  decorate,
  getProject,
  git,
  gitStatus,
  HttpError,
  listDir,
  MAX_PEEKED,
  openExistingProject,
  projectFileStamp,
  projectTemplates,
  readProjectFile,
  resolveInProject,
  updateProject,
  writeProjectFile,
} from './projects';

import { barkUrlOk, sendBark, testPushText } from './push';
import { quietly } from './quietWrites';
import { recallOn, recallText } from './recall';
import { routingReport } from './router';
import { deleteRoutine, runRoutine, saveRoutine } from './routines';
import { guardContext } from './safety';
import { normalizeSafety } from './safetyConfig';
import { cleanDomains, sandboxStatus } from './sandbox';
import {
  Approval,
  BotCreate,
  BotPatch,
  body,
  ChatPatch,
  DraftInput,
  GatewayTestBody,
  GithubPoll,
  GroupCreate,
  GuardCheck,
  ImprovementReject,
  MessageSend,
  PreviewConsole,
  ProjectOpen,
  ProjectPatch,
  RoutineSave,
  SettingEdit,
  SettingsPatch,
  SkillDraftRequest,
  SkillSave,
  TestRunBody,
  Upload,
  WatchdogMessage,
  WorkerUnsubscribe,
} from './schemas';
import { recordingToSkillBody, skills } from './skills';
import { bootSpeculations, discardSpeculation, getSpeculation, listSpeculations, mergeSpeculation, speculationDiff, spentToday } from './speculative';
import { bots, chats, improvements, messages, projects, routerLogId, routines, type Settings, settings, WATCHDOG_LOG, workers } from './store';
import { hasPty, listTerminals } from './terminal';
import { testRun } from './testRunner';
import { turnTrace, turnTraceRaw } from './trace';
import { listTriggers, publishConsole, threadsOf, triggerDetail } from './triggers';
import { normalizeSuperAgent } from './triggers/fastPath';
import { checkNow, syncUpdateCheck, updateStatus } from './update';
import { IMAGE_MIMES, saveUpload, uploadFile } from './uploads';
import { usageOf } from './usage';
import { acceptProposal, askWatchdog, dismissWatch, invalidateWatchdog, rejectProposal, syncWatchdog, tick, watchdogOverview } from './watchdog';
import {
  abortSync,
  commitWorkspace,
  createWorkspace,
  mergeWorkspace,
  removeWorkspace,
  resolveConflicts,
  suggestCommitMessage,
  syncWorkspace,
  workspaceDiff,
  workspaceDocDiff,
  workspaceStatus,
} from './workspaces';

const log = logger('api');

function accessUrl(ip: string | null): string | undefined {
  const s = settings.get();
  if (!s.lanEnabled || !ip) return undefined;
  return `http://${ip}:${s.port}/?token=${encodeURIComponent(s.token)}`;
}

export function lanUrl(): string | undefined {
  return accessUrl(lanAddress());
}

/** The same link through Tailscale: works from anywhere the phone is in the user's tailnet. */
export function tailscaleUrl(): string | undefined {
  return accessUrl(tailscaleAddress());
}

function bootstrap(): Bootstrap {
  return {
    version: APP_VERSION,
    update: updateStatus(),
    settings: settings.public(),
    bots: bots.all().sort((a, b) => a.createdAt - b.createdAt),
    chats: chats.all(),
    projects: allProjects().map(decorate),
    skills: skills.list(),
    routines: routines.all(),
    templates: BOT_TEMPLATES,
    plugins: PLUGINS,
    statuses: botStatuses(),
    workers: listWorkers(),
    routers: routerInfos(),
    jobs: listJobs(),
    drafts: listDrafts(),
    speculations: bootSpeculations(),
    devServers: devServerStates(),
    previews: previewInfos(),
    models: MODEL_OPTIONS,
    usage: usageOf(),
    providers: PROVIDER_PRESETS,
    features: { pty: hasPty, browser: hasBrowser(), sandbox: { ...sandboxStatus(), jail: jailAvailable(), jailNet: jailNetworkAvailable() } },
    auth: authStatus(),
    lanUrl: lanUrl(),
  };
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The gateway settings a session is made with (the rest is read per request). */
const sessionView = (g: GatewaySettings) => JSON.stringify([g.enabled, g.port, g.providers, g.groups, g.defaultTarget, g.fastTarget, g.roles]);

/** Connection fields from a request body (Settings page), applied over the saved settings. */
function connectionPatch(b: Record<string, unknown>, cur: Settings): Partial<Settings> {
  const patch: Partial<Settings> = {};
  if (b.authMode === 'claude-code' || b.authMode === 'api-key' || b.authMode === 'provider') patch.authMode = b.authMode;
  if (typeof b.apiKey === 'string') patch.apiKey = b.apiKey.trim();
  if (typeof b.baseUrl === 'string') patch.baseUrl = b.baseUrl.trim();
  if (b.provider && typeof b.provider === 'object') {
    const p = b.provider as Record<string, unknown>;
    patch.provider = {
      preset: str(p.preset) || cur.provider.preset,
      baseUrl: str(p.baseUrl).trim().replace(/\/+$/, ''),
      model: str(p.model).trim(),
      fastModel: str(p.fastModel).trim(),
    };
  }
  if (typeof b.providerToken === 'string' && b.providerToken.trim()) patch.providerToken = b.providerToken.trim();
  return patch;
}

/**
 * Where a recorded turn happened: the chat's workspace at the time, or its project folder. Never
 * another folder: restoring a workspace's snapshots over the project folder would clobber it.
 */
function turnProject(chatId: string, turnId: string) {
  return projects.get(turnSummary(chatId, turnId)?.projectId);
}

export function apiRouter() {
  const r = express.Router();
  r.use(express.json({ limit: '25mb' }));

  // `app` and `pid` let the desktop shell tell its own server apart from anything else on the port.
  r.get('/health', (_req, res) => res.json({ ok: true, app: 'crew', version: APP_VERSION, pid: process.pid }));
  r.get('/bootstrap', (_req, res) => res.json(bootstrap()));

  // ------------------------------------------------------------ auth & settings
  r.get('/auth', async (req, res) => res.json(await checkAuth(req.query.refresh !== undefined, req.query.refresh === '1')));

  r.post('/settings/push-test', async (_req, res) => {
    const url = settings.get().push?.barkUrl;
    if (!url) throw new HttpError(400, 'No Bark URL set yet');
    try {
      await sendBark(url, 'Crew', testPushText(settings.get().language));
    } catch (e) {
      throw new HttpError(502, `The push wasn't sent: ${(e as Error).message}`);
    }
    res.json({ ok: true });
  });
  r.patch('/settings', async (req, res) => {
    const b = body(SettingsPatch, req.body);
    const cur = settings.get();
    const patch: Partial<typeof cur> = connectionPatch(b, cur);
    if (typeof b.defaultModel === 'string') patch.defaultModel = b.defaultModel.trim();
    if (typeof b.lanEnabled === 'boolean') patch.lanEnabled = b.lanEnabled;
    if (typeof b.projectsRoot === 'string' && b.projectsRoot.trim()) patch.projectsRoot = path.resolve(b.projectsRoot.trim().replace(/^~(?=$|\/)/, os.homedir()));
    if (b.defaultPermission) patch.defaultPermission = b.defaultPermission;
    if (typeof b.maxHops === 'number') patch.maxHops = Math.max(0, Math.min(30, Math.round(b.maxHops)));
    if (isLogoId(b.logo)) patch.logo = b.logo;
    if (Array.isArray(b.denyRules)) {
      const rules = b.denyRules.map((r: unknown) => (typeof r === 'string' ? r.trim().slice(0, 300) : '')).filter(Boolean);
      patch.denyRules = [...new Set<string>(rules)].slice(0, 100);
    }
    if (b.routing) patch.routing = { mode: b.routing.mode, chosen: true };
    if (b.rotateAtTokens !== undefined) patch.rotateAtTokens = b.rotateAtTokens;
    if (b.wrapUpAtTokens !== undefined) patch.wrapUpAtTokens = b.wrapUpAtTokens;
    if (typeof b.updateCheck === 'boolean') patch.updateCheck = b.updateCheck;
    if (b.language !== undefined) patch.language = b.language;
    if (b.guideDone !== undefined) patch.guideDone = b.guideDone;
    if (b.push) {
      const prev = cur.push || { barkUrl: '', afterMinutes: 10 };
      const barkUrl = b.push.barkUrl === undefined ? prev.barkUrl : b.push.barkUrl.trim();
      if (barkUrl && !barkUrlOk(barkUrl)) throw new HttpError(400, "That Bark URL doesn't look right; it should look like https://api.day.app/your-key");
      patch.push = { barkUrl, afterMinutes: b.push.afterMinutes ?? prev.afterMinutes };
    }
    if (b.superAgent) {
      // Partial per source: a patch to one source's mode keeps its allow-list, and the other sources.
      const sources = { ...cur.superAgent.sources };
      for (const [k, v] of Object.entries(b.superAgent.sources || {}) as [FilteredSource, Partial<SourceRule> | undefined][]) if (v) sources[k] = { ...sources[k], ...v };
      patch.superAgent = normalizeSuperAgent({
        ...cur.superAgent,
        ...b.superAgent,
        sources,
        router: { ...cur.superAgent.router, ...b.superAgent.router },
        recall: { ...cur.superAgent.recall, ...b.superAgent.recall },
        watchdog: { ...cur.superAgent.watchdog, ...b.superAgent.watchdog },
        speculative: { ...cur.superAgent.speculative, ...b.superAgent.speculative },
      });
    }
    if (b.gateway || b.gatewayTokens) {
      patch.gateway = normalizeGateway({ ...cur.gateway, ...b.gateway });
      const tokens = { ...cur.gatewayTokens };
      for (const [k, v] of Object.entries(b.gatewayTokens || {})) {
        if (v.trim()) tokens[k] = v.trim();
        else delete tokens[k];
      }
      // A removed provider's key goes with it.
      for (const k of Object.keys(tokens)) if (!patch.gateway.providers.some((p) => p.id === k)) delete tokens[k];
      patch.gatewayTokens = tokens;
    }
    if (b.safety) patch.safety = normalizeSafety({ ...cur.safety, ...b.safety });
    if (b.sandbox) {
      patch.sandbox = { enabled: b.sandbox.enabled ?? cur.sandbox.enabled, allowedDomains: b.sandbox.allowedDomains ? cleanDomains(b.sandbox.allowedDomains) : cur.sandbox.allowedDomains };
    }
    if (b.pluginSecrets && typeof b.pluginSecrets === 'object') {
      const next = { ...cur.pluginSecrets };
      for (const [k, v] of Object.entries(b.pluginSecrets)) {
        if (typeof v === 'string' && v) next[k] = v;
        else delete next[k];
      }
      patch.pluginSecrets = next;
    }
    const lanChanged = patch.lanEnabled !== undefined && patch.lanEnabled !== cur.lanEnabled;
    const routesChanged = !!patch.gateway && sessionView(patch.gateway) !== sessionView(cur.gateway);
    const recallBefore = recallOn();
    const brokerBefore = !!brokerConnection(cur);
    settings.update(patch);
    // The key broker (ADR 104) stands in for a settings-held key while credentials are stripped.
    await syncBroker();
    const brokerChanged = brokerBefore !== !!brokerConnection(settings.get());
    // Sessions get the gateway's address, credential and target when they start.
    if (routesChanged) {
      await syncGateway();
      invalidateAllSessions();
      invalidateRouters();
      invalidateWatchdog();
      void checkAuth(true);
    }
    bus.emit({ t: 'settings', settings: settings.public() });
    if (patch.updateCheck !== undefined && patch.updateCheck !== (cur.updateCheck !== false)) syncUpdateCheck();
    // Claude Code gets the deny list when a session starts.
    // Recall's tool (and the system prompt that names it) is fixed when a session starts.
    const recallChanged = recallOn() !== recallBefore || (recallBefore && !!b.superAgent?.recall);
    // ...and its environment: stripping credentials (ADR 007) changes what every agent session starts with.
    const stripChanged = !!patch.safety && patch.safety.stripCredentials !== cur.safety.stripCredentials;
    if (patch.denyRules || patch.sandbox || recallChanged || stripChanged || brokerChanged) invalidateAllSessions();
    if (stripChanged || brokerChanged) invalidateWatchdog();
    // The Router's model and limits are in its session.
    if (b.superAgent?.router || b.superAgent?.enabled === false || recallChanged || stripChanged || brokerChanged) invalidateRouters();
    // A Worker's thread tools, prompt and event hook are fixed when its session starts.
    if (patch.superAgent && subscriptionsOn(patch.superAgent) !== subscriptionsOn(cur.superAgent)) refreshWorkerSessions(() => true);
    // The Watchdog's timer and limits follow the switches.
    if (b.superAgent) syncWatchdog();
    // So does GitHub polling (ADR 102): it runs only while the Super-agent is on.
    if (b.superAgent) syncGithub();
    if (patch.authMode || patch.apiKey !== undefined || patch.provider || patch.providerToken) void checkAuth(true);
    if (lanChanged) {
      await restartPreviews();
      bus.emit({
        t: 'notify',
        title: 'Phone access',
        body: patch.lanEnabled ? 'Turned on. Restart Crew for it to take effect (the server needs to listen on the LAN address).' : 'Turned off. Takes effect after a restart.',
        level: 'info',
      });
    }
    res.json({ settings: settings.public(), lanUrl: lanUrl() });
  });

  /** Asks GitHub now, whatever the day's schedule says; answers with what is known then. */
  r.post('/update/check', async (_req, res) => res.json({ update: await checkNow() }));

  // Tries the connection as entered on the Settings page (not saved yet): one tiny prompt.
  r.post('/settings/test-connection', async (req, res) => {
    const cur = settings.get();
    res.json(await testConnection({ ...cur, ...connectionPatch(body(SettingsPatch, req.body), cur) }));
  });

  r.get('/usage', (_req, res) => res.json(usageOf()));
  // Whether a bot can run on Codex here (ADR 111), and if not what to do: never the sign-in itself.
  r.get('/engines/codex', (_req, res) => {
    const r = codexReady();
    res.json(r.ok ? { ok: true } : { ok: false, why: r.why });
  });

  // ------------------------------------------------------------ model gateway (ADR 009)
  r.get('/gateway', (req, res) => res.json(gatewayReport(Math.max(1, Math.min(1000, Number(req.query.limit) || 100)))));
  r.post('/gateway/test', async (req, res) => res.json(await testGateway(body(GatewayTestBody, req.body).target)));
  r.post('/gateway/import-connection', async (_req, res) => {
    let provider: GatewayProvider;
    try {
      provider = addImportedProvider();
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    bus.emit({ t: 'settings', settings: settings.public() });
    if (gatewayOn()) {
      invalidateAllSessions();
      invalidateRouters();
      invalidateWatchdog();
    }
    res.json({ provider, settings: settings.public() });
  });
  r.get('/routing', (_req, res) => res.json(routingReport()));

  // ------------------------------------------------------------ triggers (Super-agent)
  // ------------------------------------------------------------ GitHub channel (ADR 102)
  r.get('/github', (_req, res) => res.json({ projects: githubStatuses() }));
  r.post('/github/poll', async (req, res) => res.json({ poll: await pollGithub(body(GithubPoll, req.body).projectId) }));

  r.get('/triggers', (req, res) =>
    res.json(
      listTriggers({
        source: str(req.query.source),
        verdict: str(req.query.verdict),
        threadId: str(req.query.thread),
        limit: Number(req.query.limit) || undefined,
        before: Number(req.query.before) || undefined,
      }),
    ),
  );
  r.get('/triggers/:id', (req, res) => {
    const d = triggerDetail(req.params.id);
    if (!d) throw new HttpError(404, 'Trigger not found (it may have aged out of the log)');
    res.json(d);
  });
  // Chain of recall (ADR 005): what an agent in this chat would read for an id.
  r.get('/recall/:id', (req, res) => {
    if (!recallOn()) throw new HttpError(404, 'The chain of recall is off');
    const chatId = str(req.query.chatId);
    if (!chatId || !chats.get(chatId)) throw new HttpError(400, 'chatId must name a chat');
    const r = recallText(req.params.id, { chatId }, Number(req.query.from) || 0);
    if ('error' in r) throw new HttpError(404, r.error);
    res.json(r);
  });
  r.post('/triggers/preview-console', (req, res) => {
    const b = body(PreviewConsole, req.body);
    res.json({ trigger: publishConsole({ project: getProject(b.projectId), chatId: b.chatId, page: b.page, entries: b.entries }) });
  });

  // ------------------------------------------------------------ speculative execution (ADR 008)
  r.get('/speculations', (req, res) =>
    res.json({ speculations: listSpeculations({ chatId: str(req.query.chatId) || undefined, projectId: str(req.query.projectId) || undefined }), spentTodayUsd: spentToday() }),
  );
  r.get('/speculations/:id', (req, res) => {
    const sp = getSpeculation(req.params.id);
    if (!sp) throw new HttpError(404, 'No such speculative run');
    res.json({ speculation: sp });
  });
  r.get('/speculations/:id/diff', async (req, res) => res.json({ diff: await speculationDiff(req.params.id) }));
  r.post('/speculations/:id/merge', async (req, res) => res.json({ speculation: await mergeSpeculation(req.params.id) }));
  r.post('/speculations/:id/discard', async (req, res) => res.json({ speculation: await discardSpeculation(req.params.id) }));

  // ------------------------------------------------------------ two-layer mode (Router and Workers)
  r.get('/workers', (req, res) => res.json(listWorkers(str(req.query.chatId) || undefined)));
  const worker = (id: string) => {
    const w = workers.get(id);
    if (!w) throw new HttpError(404, 'Worker not found');
    return w;
  };
  r.get('/workers/:id/messages', (req, res) => {
    const w = worker(req.params.id);
    res.json({ worker: w, messages: messages.list(req.params.id, { limit: 200 }), threads: threadsOf(w.threads) });
  });
  // The user takes a Worker off a thread: that thread's later events go to the Router again (ADR 003).
  r.post('/workers/:id/unsubscribe', (req, res) => {
    const w = worker(req.params.id);
    const { threadId } = body(WorkerUnsubscribe, req.body);
    if (!unsubscribeWorker(w, threadId)) throw new HttpError(404, 'The Worker does not subscribe to that thread');
    res.json(w);
  });
  r.post('/workers/:id/stop', async (req, res) => {
    await stopWorker(worker(req.params.id).id, { why: 'The user stopped the task' });
    res.json(worker(req.params.id));
  });
  r.post('/workers/:id/dismiss', async (req, res) => {
    const w = worker(req.params.id);
    if (WORKER_ACTIVE.has(w.status)) throw new HttpError(409, 'Stop the Worker first');
    await dismissWorker(w);
    res.json(w);
  });
  // ------------------------------------------------------------ full duplex: background jobs
  r.get('/jobs', (req, res) => res.json(listJobs(str(req.query.chatId) || undefined)));
  const job = (id: string) => {
    const j = getJob(id);
    if (!j) throw new HttpError(404, 'Job not found');
    return j;
  };
  r.get('/jobs/:id/log', (req, res) => {
    const j = job(req.params.id);
    const num = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
    res.json({ ...jobLog(j.id, num(req.query.from), num(req.query.lines)), messages: j.kind === 'task' ? messages.list(j.id, { limit: 50 }) : undefined });
  });
  r.post('/jobs/:id/stop', async (req, res) => {
    res.json(await stopJob(job(req.params.id).id, 'Stopped by the user'));
  });
  r.get('/chats/:id/router/messages', (req, res) => {
    if (!chats.get(req.params.id)) throw new HttpError(404, 'Chat not found');
    res.json({ messages: messages.list(routerLogId(req.params.id), { limit: 200 }) });
  });

  // ------------------------------------------------------------ the Watchdog (Super-agent)
  r.get('/watchdog', (_req, res) => res.json(watchdogOverview()));
  r.get('/watchdog/messages', (_req, res) => res.json({ messages: messages.list(WATCHDOG_LOG, { limit: 200 }) }));
  r.post('/watchdog/messages', (req, res) => res.json({ message: askWatchdog(body(WatchdogMessage, req.body).text) }));
  r.post('/watchdog/tick', async (_req, res) => {
    const t = await tick('manual');
    if (t.reason === 'off') throw new HttpError(409, 'The Watchdog is off. Turn it on in Settings → Super-agent.');
    res.json({ tick: t });
  });
  r.post('/watchdog/proposals/:id/accept', (req, res) => res.json({ proposal: acceptProposal(req.params.id) }));
  r.post('/watchdog/proposals/:id/reject', (req, res) => res.json({ proposal: rejectProposal(req.params.id) }));
  r.post('/watchdog/watches/:id/resolve', (req, res) => res.json({ watch: dismissWatch(req.params.id) }));

  // ------------------------------------------------------------ improvements
  r.get('/improvements', (_req, res) => res.json(listImprovements()));
  r.get('/friction', (req, res) => {
    const days = Math.max(1, Math.min(90, Math.round(Number(req.query.days) || 7)));
    // While the chain of recall is on, the bots read older messages with recall.
    res.json(frictionReport(days, Date.now(), recallOn() ? 'recall' : 'chat_history'));
  });
  r.post('/improvements/run', async (_req, res) => res.json(await proposeImprovements()));
  r.post('/improvements/:id/accept', (req, res) => res.json(acceptImprovement(req.params.id)));
  r.post('/improvements/:id/reject', (req, res) => res.json({ improvement: rejectImprovement(req.params.id, body(ImprovementReject, req.body).note) }));
  r.get('/skills/candidates', (_req, res) => res.json(skillCandidates()));
  r.post('/skills/draft', async (req, res) => {
    const b = body(SkillDraftRequest, req.body);
    res.json(await draftSkill(b.chatId, b.messageId));
  });
  // A skill draft is edited field by field; a change to a bot's setting gets a new value.
  r.patch('/improvements/:id', (req, res) => {
    const i = improvements.get(req.params.id);
    if (!i) throw new HttpError(404, 'Suggestion not found');
    if (i.field === 'skill') res.json({ improvement: editSkillDraft(i.id, body(DraftEdit, req.body)) });
    else res.json({ improvement: editSettingProposal(i.id, body(SettingEdit, req.body).value) });
  });
  r.post('/improvements/:id/revert', (req, res) => res.json(revertImprovement(req.params.id)));

  // ------------------------------------------------------------ traces
  r.get('/chats/:id/messages/:mid/trace', (req, res) => {
    const m = messages.get(req.params.id, req.params.mid);
    if (!m) throw new HttpError(404, 'Message not found');
    if (req.query.raw === '1') {
      const raw = m.meta?.trace ? turnTraceRaw(m.meta.trace) : null;
      if (raw === null) throw new HttpError(404, 'No session record for this turn');
      res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="trace-${m.id}.jsonl"`);
      res.send(raw);
      return;
    }
    res.json(turnTrace(m.meta?.trace));
  });
  r.get('/sandbox', (req, res) => res.json({ ...sandboxStatus(req.query.refresh === '1'), jail: jailAvailable(), jailNet: jailNetworkAvailable() }));

  r.get('/lan', async (_req, res) => {
    const url = lanUrl();
    const ts = tailscaleUrl();
    const qr = (u?: string) => (u ? QRCode.toString(u, { type: 'svg', margin: 1, width: 220 }) : null);
    res.json({ url, qr: await qr(url), tailscaleUrl: ts, tailscaleQr: await qr(ts), pluginSecretKeys: Object.keys(settings.get().pluginSecrets || {}) });
  });

  // ------------------------------------------------------------ bots
  r.post('/bots', (req, res) => res.json(createBot(body(BotCreate, req.body))));
  r.patch('/bots/:id', (req, res) => res.json(updateBot(req.params.id, body(BotPatch, req.body))));
  r.delete('/bots/:id', (req, res) => {
    deleteBot(req.params.id);
    res.json({ ok: true });
  });
  r.get('/bots/:id/memory', (req, res) => res.json({ text: readMemory(req.params.id) }));
  r.put('/bots/:id/memory', (req, res) => {
    if (!bots.get(req.params.id)) throw new HttpError(404, 'Bot not found');
    fs.writeFileSync(memoryFile(req.params.id), str(req.body?.text));
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ chats
  r.post('/chats', (req, res) => res.json(createGroup(body(GroupCreate, req.body))));
  r.patch('/chats/:id', (req, res) => res.json(updateChat(req.params.id, body(ChatPatch, req.body))));
  r.delete('/chats/:id', (req, res) => {
    deleteChat(req.params.id);
    res.json({ ok: true });
  });
  r.get('/chats/:id/messages', (req, res) => {
    if (!chats.get(req.params.id)) throw new HttpError(404, 'Chat not found');
    const before = req.query.before ? Number(req.query.before) : undefined;
    const limit = Math.min(Number(req.query.limit) || 60, 200);
    const list = messages.list(req.params.id, { beforeSeq: before, limit: limit + 1 });
    res.json({ messages: list.slice(-limit), hasMore: list.length > limit });
  });
  r.post('/chats/:id/messages', (req, res) => {
    const b = body(MessageSend, req.body);
    res.json(sendUserMessage(req.params.id, { text: b.text, attachments: b.attachments as Attachment[] | undefined }));
  });
  r.post('/chats/:id/stop', async (req, res) => {
    await stopChat(req.params.id);
    res.json({ ok: true });
  });
  r.post('/chats/:id/reset', (req, res) => {
    resetChat(req.params.id);
    res.json({ ok: true });
  });
  r.post('/chats/:id/read', (req, res) => {
    const c = chats.get(req.params.id);
    if (c?.unread) {
      c.unread = 0;
      chats.set(c);
      bus.emit({ t: 'chat', chat: c });
    }
    res.json({ ok: true });
  });
  r.get('/chats/:id/turns', (req, res) => res.json(listTurns(req.params.id)));
  r.get('/chats/:id/turns/:turnId/diff', async (req, res) => {
    const d = turnFileDiff(req.params.id, req.params.turnId, str(req.query.path));
    if (!d) throw new HttpError(404, 'No record for this file');
    let current: string | null | undefined;
    const project = turnProject(req.params.id, req.params.turnId);
    // A Word or PowerPoint file is compared by its text, so its bytes are no use as text here.
    if (project && isTextDoc(d.path)) return res.json({ ...d, currentText: await documentText(resolveInProject(project, d.path)) });
    if (project) {
      try {
        current = fs.readFileSync(resolveInProject(project, d.path), 'utf8');
      } catch {
        current = null;
      }
    }
    res.json({ ...d, current });
  });
  r.post('/chats/:id/turns/:turnId/revert', async (req, res) => {
    const chat = chats.get(req.params.id);
    const project = turnProject(req.params.id, req.params.turnId);
    if (!chat || !project) throw new HttpError(400, "The project or workspace for this turn's changes no longer exists");
    // Undoing a turn rewrites files on Crew's behalf, not the user's.
    const result = await quietly([project.id], () => revertTurn(chat.id, req.params.turnId, project.path, !!req.body?.force));
    if (!result.conflicts.length) {
      const msg = messages.get(chat.id, result.turn.messageId);
      if (msg?.changes) {
        msg.changes.reverted = true;
        messages.put(msg);
        bus.emit({ t: 'msg', msg });
      }
    }
    // The files changed back quietly (no outside-edit note): the bots are told here instead, or the
    // one whose turn it was goes on as if its edit were still there.
    const note = revertNotice(result.turn, bots.get(result.turn.botId)?.name ?? 'a bot', result.reverted);
    if (note) systemMessage(chat, note, { notice: 'revert' });
    res.json({ reverted: result.reverted, conflicts: result.conflicts, skipped: result.skipped });
  });

  // ------------------------------------------------------------ isolated workspaces
  r.get('/chats/:id/workspace', async (req, res) => res.json(await workspaceStatus(req.params.id)));
  r.post('/chats/:id/workspace', async (req, res) => res.json(decorate(await createWorkspace(req.params.id))));
  r.delete('/chats/:id/workspace', async (req, res) => {
    // Workers' changes are merged into this workspace's branch.
    if (activeWorkers(req.params.id).length) throw new HttpError(409, "Workers are running in this chat and merge their changes into this workspace's branch; stop them first");
    await removeWorkspace(req.params.id, req.query.deleteBranch === '1');
    res.json({ ok: true });
  });
  r.get('/chats/:id/workspace/diff', async (req, res) => {
    const rel = str(req.query.path);
    if (isTextDoc(rel)) return res.json({ diff: '', doc: await workspaceDocDiff(req.params.id, rel) });
    res.json({ diff: await workspaceDiff(req.params.id, rel) });
  });
  r.post('/chats/:id/workspace/merge', async (req, res) => res.json(await mergeWorkspace(req.params.id, str(req.body?.message) || undefined)));
  r.post('/chats/:id/workspace/commit-message', async (req, res) => res.json({ message: await suggestCommitMessage(req.params.id) }));
  r.post('/chats/:id/workspace/sync', async (req, res) => res.json(await syncWorkspace(req.params.id)));
  r.post('/chats/:id/workspace/resolve', async (req, res) => res.json(await resolveConflicts(req.params.id)));
  r.post('/chats/:id/workspace/abort', async (req, res) => {
    await abortSync(req.params.id);
    res.json({ ok: true });
  });

  r.post('/approvals/:id', (req, res) => {
    const { decision: d, message } = body(Approval, req.body);
    const ok = resolveApproval(req.params.id, { allow: d === 'allow' || d === 'always', always: d === 'always', message: message || undefined });
    if (!ok) throw new HttpError(410, 'This request has expired');
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ projects
  r.get('/projects/templates', (_req, res) => res.json(projectTemplates()));
  r.post('/projects', async (req, res) => {
    const b = body(ProjectOpen, req.body);
    if (b.mode === 'open') res.json(decorate(openExistingProject(b.path || '', b.name || undefined)));
    else res.json(decorate(await createProject({ name: b.name || '', template: b.template || 'static', parentDir: b.parentDir || undefined, folder: b.folder })));
  });
  r.patch('/projects/:id', (req, res) => {
    const patch = body(ProjectPatch, req.body);
    const p = updateProject(req.params.id, patch);
    // Rules and commit settings reach the bots through their sessions.
    invalidateProject(p.id);
    // The Routers list the project's skill families in their system prompt (ADR 007), and its GitHub channel (ADR 102).
    if (patch.skillFamilies || patch.github) invalidateRouters();
    if (patch.github) syncGithub();
    res.json(decorate(p));
  });
  r.delete('/projects/:id', async (req, res) => {
    if (getProject(req.params.id).workspace) throw new HttpError(400, "This is a chat's own workspace; close it from that chat");
    // Unbinding closes the chats' workspaces: not while a bot works in one.
    for (const c of chats.all()) if (c.projectId === req.params.id) assertWorkspaceIdle(c);
    await devServer(req.params.id).stop();
    for (const c of chats.all()) if (c.projectId === req.params.id) updateChat(c.id, { projectId: null });
    projects.delete(req.params.id);
    forgetDocBackups(req.params.id);
    syncGithub();
    bus.emit({ t: 'project_deleted', id: req.params.id });
    res.json({ ok: true });
  });
  // ------------------------------------------------------------ safety (ADR 007)
  r.get('/drafts', (req, res) => res.json({ drafts: listDrafts(str(req.query.chatId) || undefined) }));
  // A draft made by hand (or by a tool on the user's behalf); agents use draft_external_action.
  r.post('/drafts', async (req, res) => {
    const b = body(DraftInput, req.body);
    const chatId = str(req.query.chatId) || null;
    const chat = chats.get(chatId);
    const project = projects.get(chat ? chatProjectId(chat) : str(req.query.projectId));
    if (!project && b.kind !== 'message') throw new HttpError(400, 'A project (or a chat with one) is needed to run that in');
    try {
      res.json({ draft: await createDraft(b, { chatId: chat?.id ?? null, botId: null, cwd: project?.path || '' }) });
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  });
  r.post('/drafts/:id/approve', async (req, res) => res.json({ draft: await approveDraft(req.params.id) }));
  r.post('/drafts/:id/discard', (req, res) => res.json({ draft: discardDraft(req.params.id) }));
  r.get('/audit', (req, res) => {
    const event = str(req.query.event) as AuditEntry['event'] | '';
    res.json({ enabled: settings.get().safety.audit, entries: auditEntries(Number(req.query.limit) || 200, { chatId: str(req.query.chatId) || undefined, event: event || undefined }) });
  });
  // The guard's verdict for a command, without running it (Settings → Safety's tester).
  r.post('/guard/check', (req, res) => {
    const b = body(GuardCheck, req.body);
    const project = projects.get(b.projectId) ?? null;
    const cwd = project?.path || os.homedir();
    res.json({ enabled: settings.get().safety.guard, verdict: guardTool('Bash', { command: b.command }, guardContext(cwd, project)) });
  });

  // ------------------------------------------------------------ channels (ADR 103)
  channelRoutes(r);

  r.get('/projects/:id/tree', (req, res) => res.json(listDir(getProject(req.params.id), str(req.query.path))));
  r.get('/projects/:id/files', async (req, res) => res.json(await listProjectFiles(getProject(req.params.id))));
  r.get('/projects/:id/search', async (req, res) => {
    // The page asks again as the query changes: a search nobody waits for stops.
    let gone = false;
    res.on('close', () => {
      gone = true;
    });
    res.json(
      await searchProject(
        getProject(req.params.id),
        {
          query: str(req.query.q).slice(0, 500),
          regex: req.query.regex === '1',
          matchCase: req.query.case === '1',
          wholeWord: req.query.word === '1',
        },
        () => gone,
      ),
    );
  });
  // `peek`: read only to be looked at (a code peek), so a larger file is still read.
  r.get('/projects/:id/file', (req, res) => res.json(readProjectFile(getProject(req.params.id), str(req.query.path), req.query.peek === '1' ? MAX_PEEKED : undefined)));
  // Whether a file changed since it was read, for what the watcher doesn't watch (node_modules, dist…).
  r.get('/projects/:id/file-stamp', (req, res) => res.json({ stamp: projectFileStamp(getProject(req.params.id), str(req.query.path)) }));
  r.put('/projects/:id/file', (req, res) => {
    const project = getProject(req.params.id);
    noteEditorWrite(project.id, str(req.body?.path));
    writeProjectFile(project, str(req.body?.path), str(req.body?.content));
    res.json({ ok: true });
  });
  r.get('/projects/:id/raw', (req, res) => {
    const abs = resolveInProject(getProject(req.params.id), str(req.query.path));
    // A project's file (a bot wrote it): shown, never run as a page of Crew's own, which holds the access token.
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(abs, { dotfiles: 'allow' });
  });
  // Excel preview: one sheet at a time, as a grid of what its cells show (server/docText).
  r.get('/projects/:id/sheet-preview', async (req, res) => {
    const rel = str(req.query.path);
    if (!/\.(xlsx|csv|tsv)$/i.test(rel)) throw new HttpError(415, 'Only .xlsx, .csv and .tsv files can be shown as sheets');
    const sheet = Number(req.query.sheet ?? -1);
    const abs = resolveInProject(getProject(req.params.id), rel);
    const r = /\.xlsx$/i.test(rel) ? await sheetPreview(abs, { sheet: Number.isInteger(sheet) ? sheet : -1 }) : await csvPreview(abs);
    if ('workbook' in r) return res.json(r.workbook);
    const why: Record<typeof r.reason, [number, string]> = {
      missing: [404, 'File not found'],
      link: [422, "This file is a link to somewhere else. Crew doesn't follow links when it shows files."],
      'not-a-file': [400, 'This is not a file'],
      'too-big': [413, 'This workbook is too large to show here (over 50 MB).'],
      unreadable: [422, "This Excel file can't be read. It may be damaged, password-protected, or an older .xls saved as .xlsx."],
      timeout: [503, 'Reading this workbook took too long. Try again in a moment.'],
    };
    if (r.reason === 'unreadable' && !/\.xlsx$/i.test(rel)) throw new HttpError(422, "This file can't be read. Crew may not have permission to open it.");
    const [status, message] = why[r.reason];
    throw new HttpError(status, message);
  });
  // Document preview: Word, PowerPoint and PDF pages as images (server/docPreview).
  r.get('/projects/:id/doc-preview', async (req, res) => res.json(await docPreview(getProject(req.params.id), str(req.query.path))));
  r.get('/doc-preview/:key/:page', (req, res) => {
    const png = docPreviewPage(req.params.key, Number(req.params.page));
    res.type('png').sendFile(path.basename(png), { root: path.dirname(png) });
  });
  r.post('/projects/:id/preview', async (req, res) => res.json(await ensurePreview(req.params.id)));
  r.post('/projects/:id/preview-page', (req, res) => {
    setPreviewPage(req.params.id, str(req.body?.path) || '/');
    res.json({ ok: true });
  });
  r.post('/projects/:id/dev/:action', async (req, res) => {
    getProject(req.params.id);
    const ds = devServer(req.params.id);
    const a = req.params.action;
    if (a === 'start') await ds.start();
    else if (a === 'stop') await ds.stop();
    else if (a === 'restart') await ds.restart();
    else if (a === 'url') ds.setUrl(str(req.body?.url));
    else throw new HttpError(400, 'Unknown action');
    res.json(ds.state);
  });
  // The API tab: a request to the project's own dev server (server/apiRequest).
  r.post('/projects/:id/request', async (req, res) => res.json(await sendRequest(req.params.id, req.body ?? {})));
  // Errors in the dev server's output (server/logErrors), for the Terminal tab.
  r.get('/projects/:id/dev/errors', (req, res) => {
    getProject(req.params.id);
    res.json(devServer(req.params.id).errors());
  });
  r.delete('/projects/:id/dev/errors', (req, res) => {
    getProject(req.params.id);
    devServer(req.params.id).clearErrors();
    res.json({ ok: true });
  });
  r.get('/projects/:id/dev/logs', (req, res) => res.json({ logs: devServer(req.params.id).logs(60_000), state: devServer(req.params.id).state }));
  // The Tests tab (server/testRunner).
  r.get('/projects/:id/tests', (req, res) => res.json({ run: testRun(req.params.id).current() }));
  r.get('/projects/:id/tests/log', (req, res) => res.json({ logs: testRun(req.params.id).logs() }));
  r.post('/projects/:id/tests/run', (req, res) => res.json({ run: testRun(req.params.id).start(body(TestRunBody, req.body).files) }));
  r.post('/projects/:id/tests/stop', async (req, res) => {
    const run = testRun(req.params.id);
    await run.stop();
    res.json({ run: run.state });
  });
  // The Problems tab (server/checkRunner).
  r.get('/projects/:id/checks', (req, res) => res.json({ run: checkRun(req.params.id).current() }));
  r.get('/projects/:id/checks/log', (req, res) => res.json({ logs: checkRun(req.params.id).logs() }));
  r.post('/projects/:id/checks/run', (req, res) => res.json({ run: checkRun(req.params.id).start() }));
  r.post('/projects/:id/checks/stop', async (req, res) => {
    const run = checkRun(req.params.id);
    await run.stop();
    res.json({ run: run.state });
  });
  r.get('/projects/:id/terminals', (req, res) => res.json(listTerminals(req.params.id)));
  r.get('/projects/:id/git', async (req, res) => res.json(await gitStatus(getProject(req.params.id))));
  r.get('/projects/:id/git/diff', async (req, res) => {
    const p = getProject(req.params.id);
    const file = str(req.query.path);
    // git names files from the top of the repo, and a rename as "old -> new".
    if (isTextDoc(file.split(' -> ').pop() ?? file)) return res.json({ diff: '', doc: await headDocDiff(p.path, file) });
    const out = await git(p, ['diff', 'HEAD', '--', file]).catch(() => '');
    if (out) return res.json({ diff: out });
    // Untracked file: show it as all-new.
    try {
      const content = fs.readFileSync(resolveInProject(p, file), 'utf8');
      res.json({
        diff:
          `--- /dev/null\n+++ b/${file}\n` +
          content
            .split('\n')
            .map((l) => '+' + l)
            .join('\n'),
      });
    } catch {
      res.json({ diff: '' });
    }
  });
  r.post('/projects/:id/git/commit', async (req, res) => {
    const p = getProject(req.params.id);
    const message = str(req.body?.message).trim();
    if (!message) throw new HttpError(400, 'Enter a commit message');
    // In a workspace: under the chat's lock, and never with unresolved conflicts.
    if (p.workspace) {
      await commitWorkspace(p.workspace.chatId, message);
      return res.json(await gitStatus(p));
    }
    const st = await gitStatus(p);
    if ('refused' in st && st.refused) throw new HttpError(409, st.refused);
    if (!st.repo) await git(p, ['init', '-q']);
    await git(p, ['add', '-A']);
    await git(p, ['commit', '-q', '-m', message]);
    res.json(await gitStatus(p));
  });
  r.post('/projects/:id/screenshot', async (req, res) => {
    const device = ['desktop', 'tablet', 'mobile'].includes(req.body?.device) ? req.body.device : 'desktop';
    const shot = await screenshot({ projectId: req.params.id, path: str(req.body?.path) || '/', device, fullPage: !!req.body?.fullPage });
    res.json(saveUpload(shot.png, 'image/png', `Preview screenshot ${str(req.body?.path) || '/'}`));
  });

  // Folder picker for "open an existing project".
  r.get('/fs', (req, res) => {
    const dir = path.resolve(str(req.query.path).replace(/^~(?=$|\/)/, os.homedir()) || os.homedir());
    let entries: { name: string; path: string; isProject: boolean }[] = [];
    try {
      entries = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map((e) => {
          const full = path.join(dir, e.name);
          const isProject = ['package.json', 'index.html', '.git'].some((f) => fs.existsSync(path.join(full, f)));
          return { name: e.name, path: full, isProject };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      throw new HttpError(400, `Can't read the folder: ${(e as Error).message}`);
    }
    res.json({ path: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), home: os.homedir(), entries });
  });

  // ------------------------------------------------------------ skills
  r.post('/skills', (req, res) => {
    const b = body(SkillSave, req.body);
    res.json(skills.save(b, b.previousName || undefined));
  });
  r.delete('/skills/:name', (req, res) => {
    skills.remove(req.params.name);
    res.json({ ok: true });
  });
  r.post('/skills/from-recording', (req, res) => {
    const b = req.body || {};
    const steps = (Array.isArray(b.steps) ? b.steps : []) as RecordedStep[];
    if (!steps.length) throw new HttpError(400, 'No actions were recorded');
    res.json(
      skills.save({
        name: str(b.name),
        title: str(b.title) || str(b.name),
        icon: '🎬',
        description: str(b.goal) || `Replay the actions recorded on ${str(b.page) || '/'}`,
        argsHint: 'Additional notes (optional)',
        body: recordingToSkillBody(steps, str(b.page) || '/', str(b.goal)),
      }),
    );
  });

  // ------------------------------------------------------------ routines
  r.post('/routines', (req, res) => res.json(saveRoutine(body(RoutineSave, req.body))));
  r.patch('/routines/:id', (req, res) => {
    const cur = routines.get(req.params.id);
    if (!cur) throw new HttpError(404, 'Task not found');
    res.json(saveRoutine({ ...cur, ...body(RoutineSave.partial(), req.body), id: cur.id }));
  });
  r.delete('/routines/:id', (req, res) => {
    deleteRoutine(req.params.id);
    res.json({ ok: true });
  });
  r.post('/routines/:id/run', (req, res) => {
    const cur = routines.get(req.params.id);
    if (!cur) throw new HttpError(404, 'Task not found');
    runRoutine(cur, 'manual');
    res.json(routines.get(cur.id));
  });

  // ------------------------------------------------------------ uploads
  r.post('/uploads', (req, res) => {
    const b = body(Upload, req.body);
    if (!IMAGE_MIMES.has(b.mime)) throw new HttpError(400, 'Only PNG, JPEG, GIF and WebP images are supported');
    const buf = Buffer.from(b.data, 'base64');
    if (!buf.length || buf.length > 15 * 1024 * 1024) throw new HttpError(400, 'The image is empty or larger than 15MB');
    res.json(saveUpload(buf, b.mime, b.name || 'image'));
  });
  r.get('/uploads/:file', (req, res) => {
    const abs = uploadFile(req.params.file);
    if (!abs) throw new HttpError(404, 'not found');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(path.basename(abs), { root: path.dirname(abs) });
  });

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof HttpError ? err.status : (err as { status?: number })?.status || 500;
    const message = (err as Error)?.message || String(err);
    if (status >= 500) log.error(err);
    res.status(status).json({ error: message });
  });
  return r;
}
