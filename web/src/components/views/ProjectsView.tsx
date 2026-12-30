import { ArrowUp, Check, Copy, CornerDownLeft, ExternalLink, Folder, FolderGit2, FolderOpen, FolderPlus, GitBranch, House, MoreHorizontal, Play, Settings, Square, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { defaultAutoChallenge } from '../../../../shared/challenge';
import { DEFAULT_GITHUB, DEFAULT_PROJECT_SPECULATIVE } from '../../../../shared/defaults';
import { SKILL_FAMILIES } from '../../../../shared/families';
import type { DevServerState, GithubChannel, Project, ProjectSpeculative, SkillFamily } from '../../../../shared/types';
import { api } from '../../api';
import { builtIn, fromServer, tr, trn, trx } from '../../i18n';
import { listProjects, openChat, toast, useStore } from '../../store';
import { chatTitle, copyText, cx, shortPath, toggled } from '../../utils';
import { showWorkspaceChanges } from '../../workspace';
import { confirmDialog, Glyph, MenuButton, Modal, Toggle } from '../ui';
import { PageHead } from './BotsView';
import { GithubChannelSection } from './GithubChannelSection';
import { ProjectWebhook } from './ProjectWebhook';

// ---------------------------------------------------------------- shared bits

/** Project picker used by the bot editor and the chat dialogs. */
export function ProjectSelect({ value, onChange, noneLabel = tr('No project') }: { value: string | null; onChange: (v: string | null) => void; noneLabel?: string }) {
  const projects = useStore((s) => s.projects);
  const list = useMemo(() => listProjects(projects), [projects]);
  return (
    <select className="select" value={value || ''} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">{noneLabel}</option>
      {list.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name} — {shortPath(p.path)}
        </option>
      ))}
      {value && !projects[value] && <option value={value}>{tr('(project removed)')}</option>}
    </select>
  );
}

function devBadge(st: DevServerState | undefined) {
  switch (st?.status) {
    case 'running':
      return { cls: 'green', text: tr('Running') };
    case 'starting':
      return { cls: 'orange', text: tr('Starting') };
    case 'installing':
      return { cls: 'orange', text: tr('Installing dependencies') };
    case 'error':
      return { cls: 'red', text: tr('Error') };
    default:
      return { cls: '', text: tr('Stopped') };
  }
}

// ---------------------------------------------------------------- project card

const SPEC_SIGNALS: { key: keyof ProjectSpeculative['signals']; label: string; hint: string }[] = [
  { key: 'failingChecks', label: tr('Failing checks'), hint: tr("A full-duplex bot's background test, lint or build run that failed") },
  { key: 'consoleErrors', label: tr('Console errors'), hint: tr("Errors the preview's page logs") },
  { key: 'bugReports', label: tr('Bug reports'), hint: tr('A message describing a problem that does not ask for the fix yet') },
];

function ProjectSettingsForm({ project, onDone }: { project: Project; onDone: () => void }) {
  const [name, setName] = useState(project.name);
  const [devCommand, setDevCommand] = useState(project.devCommand || '');
  const [staticRoot, setStaticRoot] = useState(project.staticRoot || '');
  const [setupCommand, setSetupCommand] = useState(project.setupCommand || '');
  const [testCommand, setTestCommand] = useState(project.testCommand || '');
  const [testReport, setTestReport] = useState(project.testReport || '');
  const [testEnv, setTestEnv] = useState(project.testEnv || '');
  const [testEnvFromDotenv, setTestEnvFromDotenv] = useState(!!project.testEnvFromDotenv);
  const [checkCommand, setCheckCommand] = useState(project.checkCommand || '');
  const [checkReport, setCheckReport] = useState(project.checkReport || '');
  const [commitGuide, setCommitGuide] = useState(project.commitGuide || '');
  const [noAttribution, setNoAttribution] = useState(!!project.noAttribution);
  const [askRules, setAskRules] = useState((project.askRules || []).join('\n'));
  const [allowedDomains, setAllowedDomains] = useState((project.allowedDomains || []).join('\n'));
  const [requireChallenge, setRequireChallenge] = useState(!!project.requireChallenge);
  const [auto, setAuto] = useState(project.autoChallenge || { ...defaultAutoChallenge(), enabled: false });
  const [autoPaths, setAutoPaths] = useState(auto.paths.join('\n'));
  const [families, setFamilies] = useState<SkillFamily[]>(project.skillFamilies || []);
  const [passEnv, setPassEnv] = useState((project.passEnv || []).join('\n'));
  const [localPorts, setLocalPorts] = useState((project.localPorts || []).join(', '));
  const [spec, setSpec] = useState<ProjectSpeculative>(project.speculative || DEFAULT_PROJECT_SPECULATIVE);
  const setSignal = (k: keyof ProjectSpeculative['signals'], v: boolean) => setSpec({ ...spec, signals: { ...spec.signals, [k]: v } });
  const [github, setGithub] = useState<GithubChannel>(project.github || DEFAULT_GITHUB);
  const [saving, setSaving] = useState(false);
  const toggleFamily = (id: SkillFamily) => setFamilies(toggled(families, id));

  const save = async () => {
    setSaving(true);
    try {
      const rules = askRules
        .split('\n')
        .map((r) => r.trim())
        .filter(Boolean);
      const domains = allowedDomains
        .split('\n')
        .map((d) => d.trim())
        .filter(Boolean);
      await api.updateProject(project.id, {
        name,
        devCommand,
        staticRoot,
        setupCommand,
        testCommand,
        testReport,
        testEnv,
        testEnvFromDotenv,
        checkCommand,
        checkReport,
        commitGuide,
        noAttribution,
        askRules: rules,
        allowedDomains: domains,
        requireChallenge,
        skillFamilies: families,
        speculative: spec,
        ...(project.github || github.enabled ? { github } : {}),
        // Not a port: refused by the server, which says so.
        localPorts: localPorts
          .split(/[\s,]+/)
          .filter(Boolean)
          .map(Number),
        passEnv: passEnv
          .split(/[\s,]+/)
          .map((x) => x.trim())
          .filter(Boolean),
        autoChallenge: {
          ...auto,
          paths: autoPaths
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
        },
      });
      toast(tr('Project settings saved'), undefined, 'success');
      onDone();
    } catch (e) {
      toast(tr('Save failed'), (e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pc-settings">
      <div className="form-grid">
        <div className="field">
          <label>{tr('Name')}</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label>{tr('Dev command')}</label>
          <input className="input mono" value={devCommand} placeholder={tr('Auto-detected (e.g. npm run dev); enter static for a static site')} onChange={(e) => setDevCommand(e.target.value)} />
        </div>
        <div className="field">
          <label>{tr('Static files folder')}</label>
          <input className="input mono" value={staticRoot} placeholder={tr('Static files folder, defaults to the project root')} onChange={(e) => setStaticRoot(e.target.value)} />
          <div className="hint">{tr('Without a dev server, the preview serves this folder directly (relative to the project root, e.g. public or dist).')}</div>
        </div>
        <div className="field">
          <label>{tr('Workspace setup command')}</label>
          <input className="input mono" value={setupCommand} placeholder={tr('e.g. npm ci, or uv sync && cd frontend && bun install')} onChange={(e) => setSetupCommand(e.target.value)} />
          <div className="hint">{tr('Runs in every new isolated workspace (e.g. to install dependencies) before the bot starts working.')}</div>
        </div>
        <div className="field">
          <label>{tr('Test command')}</label>
          <input className="input mono" value={testCommand} placeholder={tr('e.g. go test -v ./... 2>&1 | go-junit-report > report.xml')} onChange={(e) => setTestCommand(e.target.value)} />
          <div className="hint">
            {tr(
              "For tests Crew doesn't find by itself (Vitest, Playwright and pytest it does). The Tests tab runs this instead, then reads the report below. A runner that can't write JUnit XML itself needs a converter installed (go-junit-report or gotestsum for Go).",
            )}
          </div>
        </div>
        <div className="field">
          <label>{tr('Test report file')}</label>
          <input className="input mono" value={testReport} placeholder={tr('e.g. report.xml')} onChange={(e) => setTestReport(e.target.value)} />
          <div className="hint">{tr('The JUnit XML or CTRF JSON file the command writes, relative to the project root.')}</div>
        </div>
        <div className="field span-all">
          <label>{tr('Test environment')}</label>
          <textarea className="input mono" rows={3} value={testEnv} placeholder={tr('One per line, e.g.\nDATABASE_URL=postgresql://localhost/app_test')} onChange={(e) => setTestEnv(e.target.value)} />
          <div className="hint">
            {tr(
              "Variables for every test run, yours and the bots', and for every command a bot runs here, ahead of the project's .env. Crew won't run tests (nor let a bot run them itself) while a .env, or its own environment, names a database or service connection that isn't set here, so the tests can't reach a real one by accident. A default written in the code isn't seen: set the variable here to cover it.",
            )}
          </div>
          <Toggle label={tr("Let the tests use the connections in .env and Crew's environment")} on={testEnvFromDotenv} onChange={setTestEnvFromDotenv} />
        </div>
        <div className="field">
          <label>{tr('Check command')}</label>
          <input className="input mono" value={checkCommand} placeholder={tr('e.g. golangci-lint run --output.sarif.path=lint.sarif')} onChange={(e) => setCheckCommand(e.target.value)} />
          <div className="hint">{tr("For checkers Crew doesn't find by itself (TypeScript, ESLint and Ruff it does). The Problems tab runs this instead, then reads the report below.")}</div>
        </div>
        <div className="field">
          <label>{tr('Check report file')}</label>
          <input className="input mono" value={checkReport} placeholder={tr('e.g. lint.sarif')} onChange={(e) => setCheckReport(e.target.value)} />
          <div className="hint">{tr('The SARIF file the command writes, relative to the project root.')}</div>
        </div>
        <div className="field span-all">
          <label>{tr('Commit message guidelines')}</label>
          <textarea
            className="input"
            rows={2}
            value={commitGuide}
            placeholder={tr('e.g. English, imperative mood, first line under 72 characters, body explains why')}
            onChange={(e) => setCommitGuide(e.target.value)}
          />
          <div className="hint">{tr('Bots follow this when committing. Merge messages for isolated workspaces must follow it too, and can be generated in one click.')}</div>
        </div>
        <div className="field span-all">
          <label>{tr('Actions that need approval')}</label>
          <textarea className="input mono" rows={3} value={askRules} placeholder={tr('One per line, e.g.\nBash(ssh:*)\nBash(docker compose down:*)')} onChange={(e) => setAskRules(e.target.value)} />
          <div className="hint">{tr('Every bot working in this project must ask you before these actions. Same syntax as "Needs approval" in bot settings.')}</div>
        </div>
        <div className="field span-all">
          <label>{tr('Allowed domains in the sandbox')}</label>
          <textarea className="input mono" rows={2} value={allowedDomains} placeholder={tr('One per line, e.g.\napi.example.com\n10.0.0.5:8080')} onChange={(e) => setAllowedDomains(e.target.value)} />
          <div className="hint">{tr('On top of the global list in Settings → Sandbox, commands in this project can also reach these hosts.')}</div>
        </div>
        <div className="field span-all" data-testid="skill-families">
          <label>{tr('Lifecycle skill families')}</label>
          <div className="family-chips">
            {SKILL_FAMILIES.map((f) => (
              <label key={f.id} className="check-row" title={builtIn('families', f.description)}>
                <input type="checkbox" checked={families.includes(f.id)} onChange={() => toggleFamily(f.id)} /> {builtIn('families', f.title)}
                {f.readOnly ? <span className="muted"> {tr('(read-only)')}</span> : null}
              </label>
            ))}
          </div>
          <div className="hint">
            {tr(
              "Bots here see these families' skills, and the Router can hand them to Workers. Each one adds to every prompt, so turn on only what this project uses. Their slash commands work anywhere.",
            )}
          </div>
        </div>
        <div className="field span-all">
          <label>{tr('Pass these credentials through to bots')}</label>
          <textarea className="input mono" rows={1} value={passEnv} placeholder={tr('Variable names, e.g. NPM_TOKEN')} onChange={(e) => setPassEnv(e.target.value)} />
          <div className="hint">{tr("Crew keeps tokens and keys from its environment out of bot sessions (Settings → Safety). Name one here only if this project's commands really need it.")}</div>
        </div>
        <div className="field span-all">
          <label>{tr("Local services the project's code may reach")}</label>
          <input className="input mono" value={localPorts} placeholder={tr('Ports, e.g. 5432, 6379')} onChange={(e) => setLocalPorts(e.target.value)} />
          <div className="hint">
            {tr(
              "The dev server, test runs and bots' jobs run in a jail with a network of its own where the machine has pasta: they reach the internet, but no service on this machine's localhost (the desktop, Crew, a browser's debugging port) other than the ports named here, such as a local database. Don't name a proxy: it would take the code anywhere on localhost.",
            )}
          </div>
        </div>
        {!project.workspace && <ProjectWebhook project={project} />}
        <GithubChannelSection projectId={project.id} value={github} onChange={setGithub} />
        <div className="field span-all">
          <div className="setting-row">
            <div>
              <div className="sr-title">{tr('No AI attribution in commits')}</div>
              <div className="hint">{tr("Bot commits and PRs carry no Co-Authored-By or similar lines, and merge commits don't mention Crew.")}</div>
            </div>
            <Toggle label={tr('No AI attribution in commits')} on={noAttribution} onChange={setNoAttribution} />
          </div>
          <div className="setting-row">
            <div>
              <div className="sr-title">{tr('Require adversarial review before merge')}</div>
              <div className="hint">
                {tr('Before an isolated workspace merges, Skeptic reviews the latest commit, and it can only merge if nothing is overturned (/challenge). Costs about $0.3–0.6 each time.')}
              </div>
            </div>
            <Toggle label={tr('Require adversarial review before merge')} on={requireChallenge} onChange={setRequireChallenge} />
          </div>
          <div className="setting-row">
            <div>
              <div className="sr-title">{tr('Auto adversarial review by rules')}</div>
              <div className="hint">
                {tr(
                  'When a chain of bot work finishes and the changes touch the files below or exceed the line count, Skeptic reviews automatically. At most twice per request (review, fix, re-review), and the same changes are never reviewed twice. The rules are fixed; the model doesn\'t decide what is "risky".',
                )}
              </div>
            </div>
            <Toggle label={tr('Auto adversarial review by rules')} on={auto.enabled} onChange={(enabled) => setAuto({ ...auto, enabled })} />
          </div>
          {auto.enabled && (
            <div className="form-grid">
              <div className="field">
                <label>{tr('Review when these files change (one per line)')}</label>
                <textarea className="input mono" rows={5} value={autoPaths} onChange={(e) => setAutoPaths(e.target.value)} />
              </div>
              <div className="field">
                <label>{tr('Or when at least this many lines change')}</label>
                <input className="input num-input" type="number" min={0} step={10} value={auto.minLines} onChange={(e) => setAuto({ ...auto, minLines: Math.max(0, Number(e.target.value) || 0) })} />
                <div className="hint">{tr('Added plus deleted lines. 0 means no line threshold.')}</div>
              </div>
            </div>
          )}
          <div className="setting-row" data-testid="project-speculative">
            <div>
              <div className="sr-title">{tr('Speculative fixes')}</div>
              <div className="hint">
                {tr(
                  'When a check fails, the preview logs an error, or someone describes a problem without asking for the fix yet, Crew may start a background run in a throwaway worktree that tries to reproduce it and find a small fix. You only hear about it when the check command below fails without the fix and passes with it; then the chat shows the diff with a one-click merge. Anything else is thrown away quietly. Needs Triggers on; the budget and limits all projects share are in Settings → Super-agent → Speculative fixes.',
                )}
              </div>
            </div>
            <Toggle label={tr('Speculative fixes')} on={spec.enabled} onChange={(enabled) => setSpec({ ...spec, enabled })} />
          </div>
          {spec.enabled && (
            <div className="form-grid">
              <div className="field">
                <label>{tr('Check command')}</label>
                <input
                  className="input mono"
                  value={spec.checkCommand}
                  placeholder={tr('e.g. npm test, or npm run lint && npm test')}
                  onChange={(e) => setSpec({ ...spec, checkCommand: e.target.value })}
                />
                <div className="hint">{tr('Crew runs it in the throwaway worktree. Empty: npm test, when package.json has a real test script.')}</div>
              </div>
              <div className="field">
                <label>{tr('Act on')}</label>
                <div className="day-chips">
                  {SPEC_SIGNALS.map((x) => (
                    <button key={x.key} className={cx('preset-chip sm', spec.signals[x.key] && 'on')} title={x.hint} onClick={() => setSignal(x.key, !spec.signals[x.key])}>
                      {x.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field">
                <label>{tr('Largest fix to show (changed lines)')}</label>
                <input
                  className="input num-input"
                  type="number"
                  min={1}
                  max={2000}
                  step={10}
                  value={spec.maxFixLines}
                  onChange={(e) => setSpec({ ...spec, maxFixLines: Math.max(1, Math.min(2000, Number(e.target.value) || 1)) })}
                />
                <div className="hint">{tr('Outside the reproduction. A bigger fix is not something to merge on one click.')}</div>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="row">
        <span className="spacer" />
        <button className="btn" onClick={onDone}>
          {tr('Cancel')}
        </button>
        <button className="btn primary" disabled={saving} onClick={save}>
          {saving ? <span className="spinner" /> : <Check size={15} />} {tr('Save')}
        </button>
      </div>
    </div>
  );
}

/** The chats working on this project in their own branch. */
function WorkspaceList({ workspaces }: { workspaces: Project[] }) {
  const chats = useStore((s) => s.chats);
  if (!workspaces.length) return null;
  return (
    <div className="pc-workspaces">
      <span className="muted">{tr('Isolated workspaces:')}</span>
      {workspaces.map((w) => {
        const chat = chats[w.workspace!.chatId];
        return (
          <button
            key={w.id}
            className="branch-pill"
            title={`${w.path}\n${tr('Open chat "{title}" to see changes', { title: chatTitle(chat) ?? '' })}`}
            onClick={() => {
              if (!chat) return;
              openChat(chat.id);
              showWorkspaceChanges();
            }}
          >
            <GitBranch size={12} />
            <span>{w.workspace!.branch}</span>
            {chat && <span className="muted">· {chatTitle(chat)}</span>}
          </button>
        );
      })}
    </div>
  );
}

function ProjectCard({ project, chatCount, workspaces }: { project: Project; chatCount: number; workspaces: Project[] }) {
  const dev = useStore((s) => s.devServers[project.id]);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const status = dev?.status || 'stopped';
  const active = status === 'running' || status === 'starting' || status === 'installing';
  const badge = devBadge(dev);
  // devDetected === null: a plain static site (served directly, no dev server needed).
  const isStatic = project.devDetected === null && !active;

  // A status change from the server means the click took effect.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear the pending flag when a new status arrives
  useEffect(() => setPending(false), [status]);

  const toggleDev = () => {
    setPending(true);
    api
      .dev(project.id, active ? 'stop' : 'start')
      .then((st) => {
        if (st.status === 'error' && st.error) toast(tr('Dev server failed to start'), fromServer(st.error), 'warn');
      })
      .catch((e) => toast(active ? tr('Failed to stop') : tr('Failed to start'), (e as Error).message, 'error'))
      .finally(() => setPending(false));
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: tr('Remove "{name}" from the list?', { name: project.name }),
      body: workspaces.length
        ? trn(
            workspaces.length,
            'This only removes it from Crew; no files are deleted. Chats using this project will be unbound, and their 1 isolated workspace will be closed (unmerged changes stay on their branches).',
            'This only removes it from Crew; no files are deleted. Chats using this project will be unbound, and their {n} isolated workspaces will be closed (unmerged changes stay on their branches).',
          )
        : tr('This only removes it from Crew; no files are deleted. Chats using this project will be unbound.'),
      ok: tr('Remove'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.removeProject(project.id);
      toast(tr('Removed from list'), project.name, 'success');
    } catch (e) {
      toast(tr('Remove failed'), (e as Error).message, 'error');
    }
  };

  return (
    <div className={cx('card project-card', editing && 'editing')}>
      <div className="pc-row">
        <div className="pc-icon">
          <FolderGit2 size={20} />
        </div>
        <div className="pc-info">
          <div className="pc-name">
            <span className="ellipsis">{project.name}</span>
            {project.framework && <span className="badge accent">{project.framework}</span>}
          </div>
          <div className="pc-path mono" title={project.path}>
            {shortPath(project.path)}
          </div>
          <div className="pc-meta">
            <span className="pc-dev">
              {tr('Dev server:')}{' '}
              {isStatic ? (
                <span className="badge">{tr('Not needed · static site previews directly')}</span>
              ) : (
                <>
                  <span className={cx('badge', badge.cls)}>
                    {(status === 'starting' || status === 'installing') && <span className="spinner tiny" />}
                    {badge.text}
                  </span>
                  {status === 'running' && dev?.url ? (
                    <a href={dev.url} target="_blank" rel="noreferrer" className="mono pc-url">
                      {dev.url.replace(/^https?:\/\//, '')} <ExternalLink size={11} />
                    </a>
                  ) : (
                    (dev?.command || project.devDetected) && <span className="mono muted pc-cmd">{dev?.command || project.devDetected}</span>
                  )}
                </>
              )}
            </span>
            <span className="muted">{chatCount ? trn(chatCount, 'Used by 1 chat', 'Used by {n} chats') : tr('Not used by any chat')}</span>
          </div>
          <WorkspaceList workspaces={workspaces} />
          {status === 'error' && dev?.error && <div className="pc-error">{fromServer(dev.error)}</div>}
        </div>
        <div className="pc-actions">
          {!isStatic && (
            <button className="btn sm" disabled={pending} onClick={toggleDev} title={active ? tr('Stop dev server') : tr('Start dev server')}>
              {pending ? <span className="spinner tiny" /> : active ? <Square size={12} /> : <Play size={13} />}
              {active ? tr('Stop') : tr('Start')}
            </button>
          )}
          <button className={cx('btn sm', editing && 'on')} onClick={() => setEditing((v) => !v)}>
            <Settings size={13} /> {tr('Settings')}
          </button>
          <MenuButton
            align="right"
            title={tr('More')}
            items={[
              {
                label: tr('Copy path'),
                icon: <Copy size={15} />,
                onClick: () => void copyText(project.path).then(() => toast(tr('Path copied'), project.path, 'success')),
              },
              { separator: true },
              { label: tr('Remove from list'), icon: <Trash2 size={15} />, danger: true, onClick: () => void remove() },
            ]}
          >
            <MoreHorizontal size={18} />
          </MenuButton>
        </div>
      </div>
      {editing && <ProjectSettingsForm project={project} onDone={() => setEditing(false)} />}
    </div>
  );
}

export function ProjectsView() {
  const projects = useStore((s) => s.projects);
  const chats = useStore((s) => s.chats);
  const [dialog, setDialog] = useState<null | 'create' | 'open'>(null);
  const list = useMemo(() => listProjects(projects), [projects]);
  const workspaces = useMemo(() => {
    const m: Record<string, Project[]> = {};
    for (const p of Object.values(projects))
      if (p.workspace) {
        m[p.workspace.parentId] ??= [];
        m[p.workspace.parentId].push(p);
      }
    return m;
  }, [projects]);
  const counts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const c of Object.values(chats)) if (c.projectId) m[c.projectId] = (m[c.projectId] || 0) + 1;
    return m;
  }, [chats]);

  return (
    <div className="page">
      <div className="page-inner">
        <PageHead title={tr('Projects')} sub={tr('Each chat is bound to a project folder. Bots work inside it, with a live preview in the right panel.')}>
          <button className="btn" onClick={() => setDialog('open')}>
            <FolderOpen size={15} /> {tr('Open folder')}
          </button>
          <button className="btn primary" onClick={() => setDialog('create')}>
            <FolderPlus size={15} /> {tr('New project')}
          </button>
        </PageHead>

        {list.length === 0 ? (
          <div className="card empty">
            <div className="big">
              <Glyph emoji="📁" size={26} />
            </div>
            <h3>{tr('No projects yet')}</h3>
            <div>{tr('Create a new site, or open an existing project folder on your computer, and bots can work in it.')}</div>
            <div className="row">
              <button className="btn" onClick={() => setDialog('open')}>
                <FolderOpen size={15} /> {tr('Open folder')}
              </button>
              <button className="btn primary" onClick={() => setDialog('create')}>
                <FolderPlus size={15} /> {tr('New project')}
              </button>
            </div>
          </div>
        ) : (
          <div className="stack">
            {list.map((p) => (
              <ProjectCard key={p.id} project={p} chatCount={counts[p.id] || 0} workspaces={workspaces[p.id] || []} />
            ))}
          </div>
        )}
      </div>
      {dialog && <NewProjectDialog initialTab={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- new / open dialog

type FsListing = Awaited<ReturnType<typeof api.fs>>;
type ProjectTemplateInfo = Awaited<ReturnType<typeof api.projectTemplates>>[number];

function FolderBrowser({ listing, loading, onGo }: { listing: FsListing | null; loading: boolean; onGo: (path?: string) => void }) {
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (listing) setTyped(listing.path);
  }, [listing]);

  return (
    <div className="folder-browser">
      <div className="fb-bar">
        <button className="icon-btn" title={tr('Up one level')} disabled={!listing?.parent || loading} onClick={() => listing?.parent && onGo(listing.parent)}>
          <ArrowUp size={16} />
        </button>
        <button className="icon-btn" title={tr('Home folder')} disabled={loading} onClick={() => onGo(listing?.home)}>
          <House size={16} />
        </button>
        <input
          className="input mono"
          value={typed}
          placeholder={tr('Paste a folder path, e.g. ~/code/my-site')}
          onChange={(e) => setTyped(e.target.value)}
          // The box starts out holding the current folder, so typing or pasting a path would append
          // to it. Clicking in selects it all, and a pasted full path replaces it whatever is selected.
          onMouseDown={(e) => {
            if (document.activeElement === e.currentTarget) return;
            e.preventDefault();
            e.currentTarget.focus();
          }}
          onFocus={(e) => e.currentTarget.select()}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData('text').trim();
            if (!/^(~|\/|[A-Za-z]:[\\/])/.test(pasted)) return;
            e.preventDefault();
            setTyped(pasted);
          }}
          onKeyDown={(e) => e.key === 'Enter' && typed.trim() && onGo(typed.trim())}
        />
        <button className="btn" disabled={!typed.trim() || loading} onClick={() => onGo(typed.trim())}>
          <CornerDownLeft size={14} /> {tr('Go')}
        </button>
      </div>
      <div className="fb-list">
        {loading && !listing && (
          <div className="fb-empty">
            <span className="spinner" />
          </div>
        )}
        {listing && listing.entries.length === 0 && <div className="fb-empty muted">{tr('No subfolders in this folder')}</div>}
        {listing?.entries.map((e) => (
          <button key={e.path} className="fb-item" onClick={() => onGo(e.path)} disabled={loading}>
            {e.isProject ? <FolderGit2 size={16} className="fb-ico proj" /> : <Folder size={16} className="fb-ico" />}
            <span className="ellipsis">{e.name}</span>
            {e.isProject && <span className="badge accent">{tr('Project')}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

export function NewProjectDialog({ onClose, initialTab = 'create' }: { onClose: () => void; initialTab?: 'create' | 'open' }) {
  const settings = useStore((s) => s.settings);
  const activeChatId = useStore((s) => s.activeChatId);
  const activeChat = useStore((s) => (s.activeChatId ? s.chats[s.activeChatId] : undefined));
  const [tab, setTab] = useState<'create' | 'open'>(initialTab);
  const [busy, setBusy] = useState(false);
  const [useInChat, setUseInChat] = useState(!!activeChat);

  // create
  const [name, setName] = useState('');
  const [templates, setTemplates] = useState<ProjectTemplateInfo[] | null>(null);
  const [template, setTemplate] = useState('static');

  // open
  const [listing, setListing] = useState<FsListing | null>(null);
  const [loadingFs, setLoadingFs] = useState(false);

  useEffect(() => {
    api
      .projectTemplates()
      .then((list) => {
        setTemplates(list);
        if (list.length && !list.some((t) => t.id === 'static')) setTemplate(list[0].id);
      })
      .catch((e) => {
        setTemplates([]);
        toast(tr('Failed to load project templates'), (e as Error).message, 'error');
      });
  }, []);

  const go = async (path?: string) => {
    setLoadingFs(true);
    try {
      setListing(await api.fs(path));
    } catch (e) {
      toast(tr('Could not open folder'), (e as Error).message, 'error');
    } finally {
      setLoadingFs(false);
    }
  };

  useEffect(() => {
    if (tab !== 'open' || listing) return;
    (async () => {
      setLoadingFs(true);
      try {
        setListing(await api.fs(settings.projectsRoot || undefined));
      } catch {
        try {
          setListing(await api.fs());
        } catch (e) {
          toast(tr('Could not read folder'), (e as Error).message, 'error');
        }
      } finally {
        setLoadingFs(false);
      }
    })();
  }, [tab, listing, settings.projectsRoot]);

  const finish = async (project: Project, done: string) => {
    if (useInChat && activeChatId) {
      try {
        await api.updateChat(activeChatId, { projectId: project.id });
      } catch (e) {
        toast(tr('Failed to switch chat project'), (e as Error).message, 'error');
      }
    }
    toast(done, useInChat && activeChat ? tr('Now used in "{title}"', { title: chatTitle(activeChat) }) : shortPath(project.path), 'success');
    onClose();
  };

  const create = async () => {
    setBusy(true);
    try {
      const p = await api.createProject({ name: name.trim() || tr('My site'), template });
      await finish(p, tr('Created project "{name}"', { name: p.name }));
    } catch (e) {
      toast(tr('Failed to create project'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const open = async () => {
    if (!listing) return;
    setBusy(true);
    try {
      const p = await api.openProject(listing.path);
      await finish(p, tr('Opened project "{name}"', { name: p.name }));
    } catch (e) {
      toast(tr('Failed to open project'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const tpl = templates?.find((t) => t.id === template);

  return (
    <Modal
      title={tr('New or open project')}
      icon={<FolderPlus size={20} className="modal-icon" />}
      onClose={onClose}
      wide
      footer={
        <>
          {activeChat && (
            <label className="check-row foot-left">
              <input type="checkbox" checked={useInChat} onChange={(e) => setUseInChat(e.target.checked)} />
              <span>{trx('Use in current chat {title}', { title: <span className="muted">{tr('"{title}"', { title: chatTitle(activeChat) })}</span> })}</span>
            </label>
          )}
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            {tr('Cancel')}
          </button>
          {tab === 'create' ? (
            <button className="btn primary" disabled={busy || !templates?.length} onClick={create}>
              {busy ? <span className="spinner" /> : <FolderPlus size={15} />} {tr('Create project')}
            </button>
          ) : (
            <button className="btn primary" disabled={busy || loadingFs || !listing} onClick={open}>
              {busy ? <span className="spinner" /> : <Check size={15} />} {tr('Use this folder')}
            </button>
          )}
        </>
      }
    >
      <div className="tabs">
        <button className={cx('tab', tab === 'create' && 'on')} onClick={() => setTab('create')}>
          <FolderPlus size={15} /> {tr('New')}
        </button>
        <button className={cx('tab', tab === 'open' && 'on')} onClick={() => setTab('open')}>
          <FolderOpen size={15} /> {tr('Open existing folder')}
        </button>
      </div>

      {tab === 'create' ? (
        <div className="tab-body">
          <div className="field">
            <label>{tr('Project name')}</label>
            <input className="input" autoFocus value={name} placeholder={tr('My site')} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !busy && void create()} />
          </div>
          <div className="field">
            <label>{tr('Template')}</label>
            {!templates ? (
              <div className="row muted">
                <span className="spinner" /> {tr('Loading templates…')}
              </div>
            ) : (
              <div className="choice-grid">
                {templates.map((t) => (
                  <button key={t.id} className={cx('choice-card', template === t.id && 'on')} onClick={() => setTemplate(t.id)}>
                    <div className="cc-head">
                      <span className="cc-title">{builtIn('templates', t.name)}</span>
                      {t.needsInstall && <span className="badge orange">{tr('Needs install')}</span>}
                      <span className="spacer" />
                      <span className="cc-check">{template === t.id && <Check size={13} />}</span>
                    </div>
                    <div className="cc-desc">{builtIn('templates', t.description)}</div>
                  </button>
                ))}
              </div>
            )}
            {tpl?.needsInstall && <div className="hint">{tr('Dependencies install automatically the first time the dev server starts, which may take a minute or two.')}</div>}
          </div>
          <div className="note">
            <Folder size={14} />
            <span>
              {trx('Will be created in {folder} (changeable in Settings), with a Git repo initialized automatically.', {
                folder: <span className="mono">{shortPath(settings.projectsRoot) || tr('projects folder')}/</span>,
              })}
            </span>
          </div>
        </div>
      ) : (
        <div className="tab-body">
          <FolderBrowser listing={listing} loading={loadingFs} onGo={go} />
          {listing && (
            <div className="note">
              <FolderOpen size={14} />
              <span>
                {trx(listing.entries.length > 0 ? 'Will open {folder} (click a subfolder to open it)' : 'Will open {folder}', {
                  folder: <span className="mono">{shortPath(listing.path)}</span>,
                })}
              </span>
            </div>
          )}
        </div>
      )}
      {!activeChat && (
        <div className="hint" style={{ marginTop: 10 }}>
          {tr('You can bind the project to any chat later in Chat settings.')}
        </div>
      )}
    </Modal>
  );
}
