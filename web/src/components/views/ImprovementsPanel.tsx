import { Check, ChevronRight, Lightbulb, Pencil, RotateCcw, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type { Effort, FrictionKind, FrictionReport, ImprovableField, Improvement, ImprovementEffect, PermissionLevel, SkillCandidate, SkillDraft } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr, trn, trx } from '../../i18n';
import { openChat, toast, useStore } from '../../store';
import { chatTitle, cx, EFFORT_OPTIONS, fmtUsd, fmtWhen, PERMISSION_INFO } from '../../utils';
import { Toggle } from '../ui';
import { ModelPicker } from './bot-editor/ModelPicker';

const FIELD_LABEL: Record<ImprovableField, string> = {
  description: tr('role description'),
  model: tr('model'),
  effort: tr('effort'),
  permission: tr('permission level'),
  allowRules: tr('auto-allow rules'),
  askRules: tr('always-ask rules'),
  editScope: tr('editable paths'),
  freshSession: tr('fresh session per turn'),
  monthlyBudgetUsd: tr('monthly budget'),
  skill: tr('new skill'),
};

const STATUS_LABEL: Record<Improvement['status'], string> = { pending: tr('Pending'), accepted: tr('Accepted'), rejected: tr('Rejected'), reverted: tr('Reverted'), stale: tr('Outdated') };

const show = (v: unknown) => (v === null || v === undefined || v === '' ? tr('(default)') : typeof v === 'string' ? v : JSON.stringify(v));

/** Proposed changes to the bots, backed by real turns: the user accepts or rejects each one. */
export function ImprovementsPanel() {
  const [items, setItems] = useState<Improvement[] | null>(null);
  const [effects, setEffects] = useState<Record<string, ImprovementEffect>>({});
  const [running, setRunning] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const load = useCallback(() => {
    api
      .improvements()
      .then((r) => {
        setItems(r.items);
        setEffects(r.effects);
      })
      .catch(() => setItems([]));
  }, []);
  useEffect(load, [load]);

  const run = async () => {
    setRunning(true);
    try {
      const r = await api.runImprovements();
      const cost = r.costUsd ? fmtUsd(r.costUsd) : '';
      const reasons = r.dropped.map((d) => fromServer(d)).join('; ');
      if (r.added.length)
        toast(
          cost ? trn(r.added.length, '1 new suggestion (cost {cost})', '{n} new suggestions (cost {cost})', { cost }) : trn(r.added.length, '1 new suggestion', '{n} new suggestions'),
          reasons ? tr('{n} more failed the checks: {reasons}', { n: r.dropped.length, reasons }) : undefined,
          'success',
        );
      else
        toast(
          cost ? tr('Nothing worth changing this time (cost {cost})', { cost }) : tr('Nothing worth changing this time'),
          reasons ? tr('Failed the checks: {reasons}', { reasons }) : tr('No recurring problems in how the bots did lately.'),
          'info',
        );
      load();
    } catch (e) {
      toast(tr('Analysis failed'), (e as Error).message, 'error');
    } finally {
      setRunning(false);
    }
  };

  const pending = (items || []).filter((i) => i.status === 'pending');
  const done = (items || []).filter((i) => i.status !== 'pending');
  return (
    <section className="card improve-card">
      <div className="sc-head">
        <span className="sc-icon">
          <Lightbulb size={18} />
        </span>
        <h2>{tr('Suggested improvements')}</h2>
        <span className="spacer" />
        <button
          className="btn sm"
          disabled={running}
          onClick={run}
          title={tr('Reads recent turns, costs, refutation results and your approvals, and proposes up to 3 small changes (uses Sonnet, about $0.05–0.15)')}
        >
          {running ? <span className="spinner tiny" /> : <Lightbulb size={13} />} {tr('Analyze recent performance')}
        </button>
      </div>
      <div className="hint improve-hint">
        {tr('Each one changes a single setting on one bot, backed by real turns as evidence. You decide whether to accept it; once accepted, you can compare before and after, or revert it.')}
      </div>
      {pending.map((i) => (
        <ProposalCard key={i.id} item={i} onDone={load} />
      ))}
      {items && !pending.length && <div className="muted improve-empty">{tr('No pending suggestions right now.')}</div>}
      <SkillCandidates onDrafted={load} />
      <FrictionReportView />
      {done.length > 0 && (
        <>
          <button className="link-btn improve-toggle" onClick={() => setShowDone(!showDone)}>
            <ChevronRight size={12} className={cx('chev', showDone && 'open')} /> {tr('{n} handled', { n: done.length })}
          </button>
          {showDone && done.map((i) => <DecidedRow key={i.id} item={i} effect={effects[i.id]} onDone={load} />)}
        </>
      )}
    </section>
  );
}

function Change({ item }: { item: Improvement }) {
  if (item.field === 'skill') {
    const d = item.after as SkillDraft;
    return (
      <div className="improve-skill">
        <div className="mono">
          /{d.name} · {d.title}
        </div>
        <div className="hint">{d.description}</div>
        {d.flags.length > 0 && (
          <div className="improve-flags">
            {d.flags.map((f) => (
              <div key={f}>{tr('Note: {note}', { note: fromServer(f) })}</div>
            ))}
          </div>
        )}
        <pre className="improve-diff">{d.body}</pre>
      </div>
    );
  }
  if (item.field === 'description') {
    const before = String(item.before || '').split('\n');
    const after = String(item.after || '').split('\n');
    const b = new Set(before);
    const a = new Set(after);
    return (
      <pre className="improve-diff">
        {before
          .filter((l) => !a.has(l))
          .map((l, k) => (
            <div key={`d${k}`} className="del">
              - {l}
            </div>
          ))}
        {after
          .filter((l) => !b.has(l))
          .map((l, k) => (
            <div key={`a${k}`} className="add">
              + {l}
            </div>
          ))}
      </pre>
    );
  }
  return (
    <div className="improve-change mono">
      <span className="del">{show(item.before)}</span> → <span className="add">{show(item.after)}</span>
    </div>
  );
}

function ProposalCard({ item, onDone }: { item: Improvement; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast(ok, undefined, 'success');
    } catch (e) {
      toast(tr('Action failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
      onDone();
    }
  };
  return (
    <div className="improve-item">
      <div className="improve-title">{trx('{bot}: {field}', { bot: <b>{item.botName}</b>, field: FIELD_LABEL[item.field] })}</div>
      {editing && item.field !== 'skill' ? (
        <SettingEditor
          item={item}
          onCancel={() => setEditing(false)}
          onSave={async (value) => {
            try {
              await api.editImprovement(item.id, { value });
              toast(tr('Suggestion updated'), tr('Review it before accepting'), 'success');
              setEditing(false);
              onDone();
            } catch (e) {
              toast(tr("Couldn't save changes"), (e as Error).message, 'error');
            }
          }}
        />
      ) : editing && item.field === 'skill' ? (
        <SkillEditor
          draft={item.after as SkillDraft}
          onCancel={() => setEditing(false)}
          onSave={async (d) => {
            try {
              await api.editImprovement(item.id, d);
              toast(tr('Draft updated'), tr('Safety checks ran again. Review it before accepting'), 'success');
              setEditing(false);
              onDone();
            } catch (e) {
              toast(tr("Couldn't save changes"), (e as Error).message, 'error');
            }
          }}
        />
      ) : (
        <Change item={item} />
      )}
      {item.original !== undefined && (
        <div className="hint">
          {item.field === 'skill'
            ? tr('You edited this draft. If you accept it, future skill drafts will learn from your edits.')
            : tr('You edited this suggestion (the model originally proposed {original}). The next analysis will learn from your edit.', { original: show(item.original) })}
        </div>
      )}
      <div className="improve-why">{item.rationale}</div>
      {item.expected && <div className="hint">{tr('Expected: {expected}', { expected: item.expected })}</div>}
      <div className="improve-evidence">
        {item.evidence.map((e) => (
          <button key={e.messageId} className="link-btn" onClick={() => openChat(e.chatId)} title={tr('Open this chat')}>
            {e.note || tr('View this turn')}
          </button>
        ))}
      </div>
      {rejecting ? (
        <div className="row">
          <input className="input" autoFocus placeholder={tr('Why not? (optional, used by the next analysis)')} value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn sm danger solid" disabled={busy} onClick={() => act(() => api.rejectImprovement(item.id, note), tr('Rejected'))}>
            {tr('Reject')}
          </button>
          <button className="btn sm" onClick={() => setRejecting(false)}>
            {tr('Back')}
          </button>
        </div>
      ) : (
        <div className="row">
          <button className="btn sm primary" disabled={busy} onClick={() => act(() => api.acceptImprovement(item.id), tr('Applied to {botName}', { botName: item.botName }))}>
            <Check size={13} /> {tr('Accept')}
          </button>
          <button className="btn sm" disabled={busy} onClick={() => setRejecting(true)}>
            <X size={13} /> {tr('Reject')}
          </button>
          {!editing && (
            <button className="btn sm" disabled={busy} onClick={() => setEditing(true)}>
              <Pencil size={13} /> {tr('Edit')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function effectText({ before, after }: ImprovementEffect): string {
  const costs = { after: fmtUsd(after.avgCostUsd), before: fmtUsd(before.avgCostUsd) };
  return after.refuted || before.refuted
    ? trn(after.turns, '1 turn since: avg {after}, before {before}; refuted {was}→{now}', '{n} turns since: avg {after}, before {before}; refuted {was}→{now}', {
        ...costs,
        was: before.refuted,
        now: after.refuted,
      })
    : trn(after.turns, '1 turn since: avg {after}, before {before}', '{n} turns since: avg {after}, before {before}', costs);
}

function DecidedRow({ item, effect, onDone }: { item: Improvement; effect?: ImprovementEffect; onDone: () => void }) {
  const revert = async () => {
    try {
      await api.revertImprovement(item.id);
      toast(tr('Reverted this change to {botName}', { botName: item.botName }), undefined, 'success');
    } catch (e) {
      toast(tr('Revert failed'), (e as Error).message, 'error');
    }
    onDone();
  };
  return (
    <div className="improve-row">
      <span className={cx('badge', item.status === 'accepted' && 'accent')}>{STATUS_LABEL[item.status]}</span>
      <span>
        {tr('{bot}: {field}: {value}', { bot: item.botName, field: FIELD_LABEL[item.field], value: show(item.after).slice(0, 60) })}
        {item.decidedAt ? ` · ${fmtWhen(item.decidedAt)}` : ''}
        {item.note ? ` · ${tr('You said: {note}', { note: item.note })}` : ''}
      </span>
      <span className="spacer" />
      {effect && (
        <span className="muted improve-effect" title={tr('Compared with the same number of turns before the change')}>
          {effect.after.turns ? effectText(effect) : tr('No turns since')}
        </span>
      )}
      {item.status === 'accepted' && (
        <button className="btn sm ghost" onClick={revert} title={tr('Change this setting back')}>
          <RotateCcw size={12} /> {tr('Revert')}
        </button>
      )}
    </div>
  );
}

/** Turns worth learning from: drafting one into a skill costs a small Sonnet call, so it is on request. */
function SkillCandidates({ onDrafted }: { onDrafted: () => void }) {
  const [list, setList] = useState<SkillCandidate[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => {
    api
      .skillCandidates()
      .then(setList)
      .catch(() => {});
  }, []);
  useEffect(load, [load]);
  if (!list.length) return null;
  const draft = async (c: SkillCandidate) => {
    setBusy(c.messageId);
    try {
      const r = await api.draftSkill(c.chatId, c.messageId);
      const cost = r.costUsd ? fmtUsd(r.costUsd) : '';
      if ('skipped' in r) toast(cost ? tr('No draft written (cost {cost})', { cost }) : tr('No draft written'), r.skipped, 'info');
      else toast(cost ? tr('Draft ready (cost {cost})', { cost }) : tr('Draft ready'), tr("It's in the suggestions above. Review it before deciding"), 'success');
      onDrafted();
    } catch (e) {
      toast(tr('Drafting failed'), (e as Error).message, 'error');
    } finally {
      setBusy(null);
      load();
    }
  };
  return (
    <div className="improve-candidates">
      <div className="hint">
        {tr('These turns did a lot, finished cleanly, and held up under adversarial review. You can turn the approach into a skill (about $0.02–0.05 each; nothing is saved until you accept it):')}
      </div>
      {list.map((c) => (
        <div key={c.messageId} className="improve-row">
          <span>{tr('{bot} in "{chat}": {ask}', { bot: c.botName, chat: c.chatTitle, ask: c.ask || tr('(no request recorded)') })}</span>
          <span className="spacer" />
          <span className="muted">{trn(c.tools, '1 tool call', '{n} tool calls')}</span>
          <button className="btn sm" disabled={!!busy} onClick={() => draft(c)}>
            {busy === c.messageId ? <span className="spinner tiny" /> : null} {tr('Draft a skill')}
          </button>
        </div>
      ))}
    </div>
  );
}

/** Editing a skill draft before accepting it: the fields the skill will be saved with. */
function SkillEditor({ draft, onSave, onCancel }: { draft: SkillDraft; onSave: (d: Omit<SkillDraft, 'flags' | 'icon'>) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState({ name: draft.name, title: draft.title, description: draft.description, argsHint: draft.argsHint, body: draft.body });
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof d) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });
  return (
    <div className="improve-editor">
      <div className="form-grid">
        <div className="field">
          <label>{tr('Name (invoke with /name)')}</label>
          <input className="input mono" value={d.name} onChange={set('name')} />
        </div>
        <div className="field">
          <label>{tr('Title')}</label>
          <input className="input" value={d.title} onChange={set('title')} />
        </div>
      </div>
      <div className="field">
        <label>{tr('When to use')}</label>
        <input className="input" value={d.description} onChange={set('description')} />
      </div>
      <div className="field">
        <label>{tr('Argument hint')}</label>
        <input className="input" value={d.argsHint} onChange={set('argsHint')} />
      </div>
      <div className="field">
        <label>{tr('Skill content ({placeholder} stands for the arguments given when invoked)', { placeholder: '{{args}}' })}</label>
        <textarea className="textarea tall mono" value={d.body} onChange={set('body')} />
      </div>
      <div className="row">
        <span className="spacer" />
        <button className="btn sm" onClick={onCancel}>
          {tr('Cancel')}
        </button>
        <button
          className="btn sm primary"
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            await onSave(d);
            setSaving(false);
          }}
        >
          {saving ? <span className="spinner tiny" /> : null} {tr('Save changes')}
        </button>
      </div>
    </div>
  );
}

const lines = (v: unknown) => (Array.isArray(v) ? v.join('\n') : '');

/** Editing a proposed change to a bot's setting: the same kind of control the bot's settings use. */
function SettingEditor({ item, onSave, onCancel }: { item: Improvement; onSave: (value: unknown) => Promise<void>; onCancel: () => void }) {
  const field = item.field;
  const [value, setValue] = useState<unknown>(item.after);
  const [text, setText] = useState(lines(item.after));
  const [saving, setSaving] = useState(false);
  const isList = field === 'allowRules' || field === 'askRules' || field === 'editScope';
  const next = isList
    ? text
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean)
    : value;
  // Same as the bot has now (an unset switch is off): nothing to accept, so nothing to save.
  const unchanged = typeof next === 'boolean' ? !!item.before === next : JSON.stringify(next ?? null) === JSON.stringify(item.before ?? null);
  let control: ReactNode;
  if (field === 'description') control = <textarea className="textarea tall" value={String(value ?? '')} onChange={(e) => setValue(e.target.value)} />;
  else if (field === 'model') control = <ModelPicker value={String(value ?? '')} onChange={setValue} />;
  else if (field === 'effort')
    control = (
      <select className="select" value={String(value ?? '')} onChange={(e) => setValue(e.target.value as Effort)}>
        {EFFORT_OPTIONS.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    );
  else if (field === 'permission')
    control = (
      <select className="select" value={String(value)} onChange={(e) => setValue(e.target.value as PermissionLevel)}>
        {(Object.keys(PERMISSION_INFO) as PermissionLevel[]).map((k) => (
          <option key={k} value={k}>
            {PERMISSION_INFO[k].label}
          </option>
        ))}
      </select>
    );
  else if (isList) control = <textarea className="textarea mono" rows={5} value={text} placeholder={tr('One per line')} onChange={(e) => setText(e.target.value)} />;
  else if (field === 'freshSession')
    control = (
      <div className="setting-row">
        <span>{tr('Start each turn in a fresh session')}</span>
        <Toggle on={!!value} onChange={setValue} />
      </div>
    );
  else
    control = (
      <input
        className="input num-input"
        type="number"
        min={0}
        step={1}
        value={value === null || value === undefined ? '' : String(value)}
        placeholder={tr('No limit')}
        onChange={(e) => setValue(e.target.value === '' ? null : Math.max(0, Number(e.target.value)))}
      />
    );
  return (
    <div className="improve-editor">
      <div className="field">
        <label>{tr('Change to')}</label>
        {control}
      </div>
      {unchanged && <div className="hint">{tr("This is the same as now. If you don't want a change, just reject the suggestion.")}</div>}
      <div className="row">
        <span className="spacer" />
        <button className="btn sm" onClick={onCancel}>
          {tr('Cancel')}
        </button>
        <button
          className="btn sm primary"
          disabled={saving || unchanged}
          onClick={async () => {
            setSaving(true);
            await onSave(next);
            setSaving(false);
          }}
        >
          {saving ? <span className="spinner tiny" /> : null} {tr('Save changes')}
        </button>
      </div>
    </div>
  );
}

/** Friction whose detail is in Crew's own words; the others quote a message or a command. */
const CREW_WORDED = new Set<FrictionKind>(['hop-limit', 'approval-slow', 'turn-error']);

/**
 * Where Crew got in the way lately, grouped by cause, with a button that hands the report to a
 * group working on Crew's own code. Nothing is sent until the user picks the group and clicks.
 */
function FrictionReportView() {
  const [days, setDays] = useState(7);
  const [report, setReport] = useState<FrictionReport | null>(null);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState('');
  const [sending, setSending] = useState(false);
  const chats = useStore((s) => s.chats);
  const bots = useStore((s) => s.bots);
  const groups = Object.values(chats).filter((c) => c.kind === 'group' && c.leadBotId && bots[c.leadBotId]);

  useEffect(() => {
    if (!open) return;
    api
      .friction(days)
      .then(setReport)
      .catch((e) => toast(tr("Couldn't load the friction report"), (e as Error).message, 'error'));
  }, [open, days]);

  const send = async () => {
    const chat = chats[target];
    const lead = chat?.leadBotId ? bots[chat.leadBotId] : undefined;
    if (!report?.brief || !chat || !lead) return;
    setSending(true);
    try {
      await api.send(chat.id, report.brief.replace('{lead}', lead.name), []);
      toast(tr('Handed to "{title}"', { title: chatTitle(chat) }), tr('{name} will pick one to fix', { name: lead.name }), 'success');
      openChat(chat.id);
    } catch (e) {
      toast(tr('Send failed'), (e as Error).message, 'error');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="friction">
      <button className="link-btn improve-toggle friction-toggle" onClick={() => setOpen(!open)}>
        <ChevronRight size={12} className={cx('chev', open && 'open')} /> {tr('Friction report: where Crew got in the way')}
      </button>
      {open && (
        <div className="friction-body">
          <div className="row wrap">
            <span className="hint">{tr('Last')}</span>
            {[7, 14, 30].map((d) => (
              <button key={d} className={cx('btn sm', days === d && 'primary')} onClick={() => setDays(d)}>
                {trn(d, '1 day', '{n} days')}
              </button>
            ))}
          </div>
          {!report && <span className="spinner tiny" />}
          {report && !report.kinds.length && <div className="muted improve-empty">{tr('No friction recorded in this period.')}</div>}
          {report?.kinds.map((k) => (
            <div key={k.kind} className="friction-kind">
              <div className="sr-title">
                {fromServer(k.label)} <span className="badge">{k.count}</span>
              </div>
              {k.groups.map((g) => (
                <div key={g.key} className="friction-group">
                  <span className="mono">{k.kind === 'outside-edit' ? g.key : fromServer(g.key)}</span> <span className="muted">× {g.count}</span>
                  {g.examples[0] && (
                    <div className="hint">
                      {CREW_WORDED.has(k.kind) ? fromServer(g.examples[0].detail) : g.examples[0].detail}
                      {g.examples[0].chatId && chats[g.examples[0].chatId] && (
                        <>
                          {' '}
                          <button className="link-btn" onClick={() => openChat(g.examples[0].chatId!)}>
                            {tr('Open "{title}"', { title: chatTitle(chats[g.examples[0].chatId]) })}
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}
          {report && report.kinds.length > 0 && (
            <div className="row wrap">
              <select className="input sm" value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">{tr('Pick a group chat that fixes Crew…')}</option>
                {groups.map((c) => (
                  <option key={c.id} value={c.id}>
                    {tr('{title} (led by {name})', { title: c.title, name: bots[c.leadBotId!].name })}
                  </option>
                ))}
              </select>
              <button
                className="btn sm primary"
                disabled={!target || sending}
                onClick={send}
                title={tr("Sends the report to this group's lead so the team picks one to fix. Merging, building and restarting stay with you")}
              >
                {tr('Hand to the team to fix')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
