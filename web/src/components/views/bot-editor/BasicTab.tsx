import { useEffect, useState } from 'react';
import type { Bot, BotEngine, Effort } from '../../../../../shared/types';
import { api } from '../../../api';
import { fromServer, tr } from '../../../i18n';
import { cx, EFFORT_OPTIONS } from '../../../utils';
import { Toggle } from '../../ui';
import { ProjectSelect } from '../ProjectsView';
import { ColorPicker, MonoAvatarHint } from './identity';
import { ModelPicker } from './ModelPicker';

export function BasicTab({ draft, patch, nameOk }: { draft: Bot; patch: (p: Partial<Bot>) => void; nameOk: boolean }) {
  return (
    <div className="tab-body">
      <div className="identity-row">
        <div className="field emoji-field">
          <label>{tr('Avatar')}</label>
          <input className="input emoji-input" value={draft.emoji} maxLength={8} onChange={(e) => patch({ emoji: e.target.value })} />
        </div>
        <div className="field grow">
          <label>{tr('Color')}</label>
          <ColorPicker value={draft.color} onChange={(color) => patch({ color })} />
          <MonoAvatarHint />
        </div>
      </div>
      <div className="form-grid">
        <div className="field">
          <label>{tr('Name')}</label>
          <input className={cx('input', !nameOk && 'invalid')} value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
          <div className={cx('hint', !nameOk && 'error-text')}>{tr('Used for @mentions, no spaces')}</div>
        </div>
        <div className="field">
          <label>{tr('Title')}</label>
          <input className="input" value={draft.title} placeholder={tr('e.g. Frontend engineer · pages and interaction')} onChange={(e) => patch({ title: e.target.value })} />
        </div>
      </div>
      <div className="field">
        <label>{tr('Role description (becomes its system prompt)')}</label>
        <textarea
          className="textarea tall"
          value={draft.description}
          onChange={(e) => patch({ description: e.target.value })}
          placeholder={tr("Describe its expertise, what it's responsible for and how it works.")}
        />
      </div>
      <EngineField engine={draft.engine ?? 'claude-code'} onChange={(engine) => patch({ engine })} />
      <div className="form-grid">
        <div className="field">
          <label>{tr('Model')}</label>
          {draft.engine === 'codex' ? (
            <input
              className="input"
              // A Claude model means nothing to Codex: shown empty, Codex's own default.
              value={CLAUDE_MODEL.test(draft.model) ? '' : draft.model}
              placeholder={tr("Codex's default")}
              onChange={(e) => patch({ model: e.target.value })}
            />
          ) : (
            <ModelPicker value={draft.model} onChange={(model) => patch({ model })} />
          )}
        </div>
        <div className="field">
          <label>{tr('Effort')}</label>
          <select className="select" value={draft.effort} onChange={(e) => patch({ effort: e.target.value as Effort })}>
            {EFFORT_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Start each turn in a new session')}</div>
          <div className="hint">
            {tr(
              "Doesn't resume the previous conversation; each turn reads only new messages, so costs don't snowball. Good for roles like QA or review that only need the current state. Leave it off for roles that need to remember earlier context.",
            )}
          </div>
        </div>
        <Toggle on={!!draft.freshSession} onChange={(freshSession) => patch({ freshSession })} />
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Full duplex: run long work in the background')}</div>
          <div className="hint">
            {tr(
              'Gives it start, stop and status tools: builds, test suites and sub-tasks run in the background under the same approvals and sandbox as its commands, and their results come back as new messages. Messages you send while it works reach it after its current step instead of after the whole turn.',
            )}
          </div>
        </div>
        <Toggle label={tr('Full duplex (background jobs)')} on={!!draft.fullDuplex} onChange={(fullDuplex) => patch({ fullDuplex })} />
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr("Judge results only, not teammates' notes (adversarial review)")}</div>
          <div className="hint">
            {tr(
              "Each turn it gets only the user's request and the changes themselves. Teammates' notes are hidden so it isn't swayed by the author's reasoning. Its verdict is recorded on the isolated workspace and can gate merging.",
            )}
          </div>
        </div>
        <Toggle on={!!draft.blindReview} onChange={(blindReview) => patch({ blindReview })} />
      </div>
      <div className="field">
        <label>{tr('Default project')}</label>
        <ProjectSelect value={draft.projectId} onChange={(projectId) => patch({ projectId })} noneLabel={tr('None')} />
        <div className="hint">{tr('Its direct chat uses this project')}</div>
      </div>
    </div>
  );
}

const CLAUDE_MODEL = /claude|opus|sonnet|haiku|fable/i;

/** The engine the bot's turns run on (ADR 111): Claude Code, or the Codex on this computer. */
function EngineField({ engine, onChange }: { engine: BotEngine; onChange: (e: BotEngine) => void }) {
  const [status, setStatus] = useState<{ ok: boolean; why?: string } | null>(null);
  useEffect(() => {
    if (engine !== 'codex') return;
    let live = true;
    api
      .codexStatus()
      .then((s) => live && setStatus(s))
      .catch((e) => live && setStatus({ ok: false, why: (e as Error).message }));
    return () => {
      live = false;
    };
  }, [engine]);
  return (
    <div className="field">
      <label htmlFor="bot-engine">{tr('Engine')}</label>
      <select id="bot-engine" className="select" value={engine} onChange={(e) => onChange(e.target.value as BotEngine)}>
        <option value="claude-code">Claude Code</option>
        <option value="codex">Codex</option>
      </select>
      {engine === 'codex' && (
        <>
          {status && (
            <div className={cx('hint engine-status', !status.ok && 'error-text')}>
              {status.ok
                ? tr("Ready: it runs the Codex installed on this computer with your Codex sign-in, in Crew's jail, reaching only OpenAI. Its commands and edits go through the same approvals.")
                : tr("Can't run here yet: {why}", { why: fromServer(status.why ?? '') })}
            </div>
          )}
          <div className="hint engine-missing">
            {tr(
              'Not on Codex yet: plugins and custom MCP servers, the command sandbox setting (the jail stands in for it), background jobs, Workers and the Router, the AI reviewer (Review asks you instead), cost, and the context meter. Plan mode refuses its edits outright. Switching engines starts a new conversation.',
            )}
          </div>
        </>
      )}
    </div>
  );
}
