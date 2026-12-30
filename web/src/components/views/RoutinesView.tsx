import { CalendarClock, Clock, FileClock, GitCommitHorizontal, Hand, MessageCircle, Pencil, Play, Plus, Save, Timer, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { Bot, Chat, Routine, RoutineTrigger } from '../../../../shared/types';
import { api } from '../../api';
import { builtIn, lang, tr, trn, trx } from '../../i18n';
import { dmOf, openChat, toast, useStore } from '../../store';
import { chatTitle, cx, fmtRelative, fmtShort } from '../../utils';
import { Avatar, confirmDialog, Glyph, Modal, Toggle, useNow } from '../ui';
import { PageHead } from './BotsView';

type TriggerType = RoutineTrigger['type'];

const TRIGGER_TYPES: { id: TriggerType; label: string; icon: typeof Clock }[] = [
  { id: 'interval', label: tr('Interval'), icon: Timer },
  { id: 'daily', label: tr('Daily'), icon: Clock },
  { id: 'cron', label: tr('Cron'), icon: CalendarClock },
  { id: 'file_change', label: tr('File change'), icon: FileClock },
  { id: 'git_commit', label: tr('Git commit'), icon: GitCommitHorizontal },
  { id: 'manual', label: tr('Manual'), icon: Hand },
];

/** Weekday chips in Monday-first order, mapped to cron day numbers. */
const WEEK: { day: number; label: string }[] = [
  { day: 1, label: tr('Mon') },
  { day: 2, label: tr('Tue') },
  { day: 3, label: tr('Wed') },
  { day: 4, label: tr('Thu') },
  { day: 5, label: tr('Fri') },
  { day: 6, label: tr('Sat') },
  { day: 0, label: tr('Sun') },
];
const ORDER = WEEK.map((w) => w.day);

/** The days it runs on, or '' for every day. */
function weekdaysText(days?: number[]): string {
  if (!days?.length) return '';
  const uniq = [...new Set(days)].filter((d) => ORDER.includes(d)).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  if (!uniq.length || uniq.length === 7) return '';
  if (uniq.length === 2 && uniq[0] === 6 && uniq[1] === 0) return tr('weekends');
  const idx = uniq.map((d) => ORDER.indexOf(d));
  const contiguous = idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  const label = (d: number) => WEEK.find((w) => w.day === d)!.label;
  if (contiguous && uniq.length >= 3) return tr('{from}–{to}', { from: label(uniq[0]), to: label(uniq[uniq.length - 1]) });
  return uniq.map(label).join(lang() === 'zh' ? '、' : ', ');
}

export function describeTrigger(t: RoutineTrigger): string {
  switch (t.type) {
    case 'interval':
      return t.minutes >= 60 && t.minutes % 60 === 0 ? trn(t.minutes / 60, 'Every 1 hour', 'Every {n} hours') : trn(t.minutes, 'Every 1 minute', 'Every {n} minutes');
    case 'daily': {
      const time = t.time || '09:00';
      const days = weekdaysText(t.days);
      return days ? tr('Daily at {time} ({days})', { time, days }) : tr('Daily at {time}', { time });
    }
    case 'cron':
      return tr('Cron: {expr}', { expr: t.expr });
    case 'file_change':
      return tr('After you save a file (wait {seconds}s)', { seconds: t.debounceSec });
    case 'git_commit':
      return tr('After every Git commit');
    case 'manual':
      return tr('Manual only');
    default:
      return '';
  }
}

const STATUS_BADGE: Record<NonNullable<Routine['lastStatus']>, { cls: string; text: string }> = {
  ok: { cls: 'green', text: tr('Success') },
  error: { cls: 'red', text: tr('Failed') },
  running: { cls: 'accent', text: tr('Running') },
  skipped: { cls: '', text: tr('Skipped') },
};

// ---------------------------------------------------------------- editor

interface Form {
  name: string;
  botId: string;
  chatId: string | null;
  prompt: string;
  type: TriggerType;
  minutes: number;
  time: string;
  days: number[];
  expr: string;
  debounceSec: number;
}

interface Preset {
  label: string;
  icon: string;
  form: Partial<Form>;
}

const PRESETS: Preset[] = [
  { label: tr('Check console errors daily at 9'), icon: '🩺', form: { name: tr('Daily console error check'), type: 'daily', time: '09:00', days: [], prompt: '/fix-console' } },
  { label: tr('Code review after each commit'), icon: '🔍', form: { name: tr('Post-commit code review'), type: 'git_commit', prompt: '/review' } },
  {
    label: tr('Check page after saving'),
    icon: '👀',
    form: {
      name: tr('Check page after save'),
      type: 'file_change',
      debounceSec: 10,
      prompt: tr('Use preview_console to check the current page for new errors. If there are any, fix them and tell me.'),
    },
  },
];

function formFrom(r: Routine | undefined, defaultBot: string): Form {
  const base: Form = { name: '', botId: defaultBot, chatId: null, prompt: '', type: 'daily', minutes: 60, time: '09:00', days: [], expr: '0 9 * * 1-5', debounceSec: 10 };
  if (!r) return base;
  const t = r.trigger;
  return {
    ...base,
    name: r.name,
    botId: r.botId,
    chatId: r.chatId,
    prompt: r.prompt,
    type: t.type,
    ...(t.type === 'interval' ? { minutes: t.minutes } : {}),
    ...(t.type === 'daily' ? { time: t.time, days: t.days || [] } : {}),
    ...(t.type === 'cron' ? { expr: t.expr } : {}),
    ...(t.type === 'file_change' ? { debounceSec: t.debounceSec } : {}),
  };
}

function triggerFrom(f: Form): RoutineTrigger {
  switch (f.type) {
    case 'interval':
      return { type: 'interval', minutes: Math.max(1, Math.round(f.minutes) || 1) };
    case 'daily':
      return { type: 'daily', time: f.time || '09:00', ...(f.days.length ? { days: [...f.days].sort((a, b) => a - b) } : {}) };
    case 'cron':
      return { type: 'cron', expr: f.expr.trim() };
    case 'file_change':
      return { type: 'file_change', debounceSec: Math.max(2, Math.round(f.debounceSec) || 10) };
    case 'git_commit':
      return { type: 'git_commit' };
    default:
      return { type: 'manual' };
  }
}

const CRON_EXAMPLES = [
  { expr: '0 9 * * 1-5', label: tr('Weekdays at 9') },
  { expr: '*/30 * * * *', label: tr('Every 30 min') },
  { expr: '0 18 * * 5', label: tr('Fridays at 18:00') },
  { expr: '0 0 1 * *', label: tr('1st of month, midnight') },
];

function RoutineEditor({ routine, preset, onClose }: { routine?: Routine; preset?: Preset; onClose: () => void }) {
  const bots = useStore((s) => s.bots);
  const chats = useStore((s) => s.chats);
  const projects = useStore((s) => s.projects);
  const botList = useMemo(() => Object.values(bots).sort((a, b) => a.createdAt - b.createdAt), [bots]);
  const [f, setF] = useState<Form>(() => ({ ...formFrom(routine, botList[0]?.id || ''), ...preset?.form }));
  const [saving, setSaving] = useState(false);
  const set = (p: Partial<Form>) => setF((cur) => ({ ...cur, ...p }));

  const bot = bots[f.botId];
  const groups = useMemo(() => Object.values(chats).filter((c) => c.kind === 'group' && c.botIds.includes(f.botId)), [chats, f.botId]);
  const targetChat: Chat | undefined = f.chatId ? chats[f.chatId] : Object.values(chats).find((c) => c.kind === 'dm' && c.botIds[0] === f.botId);
  const targetProject = targetChat?.projectId ? projects[targetChat.projectId] : undefined;

  const save = async () => {
    if (!bot) return toast(tr('Choose a bot'), undefined, 'error');
    if (!f.prompt.trim()) return toast(tr('Enter the task'), tr('Tell the bot what to do each time'), 'error');
    if (f.type === 'cron' && !f.expr.trim()) return toast(tr('Enter a cron expression'), undefined, 'error');
    if (f.type === 'interval' && !(f.minutes >= 1)) return toast(tr('Interval must be at least 1 minute'), undefined, 'error');
    const payload: Partial<Routine> = {
      name: f.name.trim() || f.prompt.trim().split('\n')[0].slice(0, 24),
      botId: f.botId,
      chatId: f.chatId && groups.some((g) => g.id === f.chatId) ? f.chatId : null,
      prompt: f.prompt.trim(),
      trigger: triggerFrom(f),
    };
    setSaving(true);
    try {
      if (routine) await api.updateRoutine(routine.id, payload);
      else await api.saveRoutine({ ...payload, enabled: true });
      toast(routine ? tr('Routine saved') : tr('Routine created'), payload.name, 'success');
      onClose();
    } catch (e) {
      toast(tr('Save failed'), (e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={routine ? tr('Edit routine') : tr('New routine')}
      icon={<Clock size={20} className="modal-icon" />}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {tr('Cancel')}
          </button>
          <button className="btn primary" disabled={saving || !botList.length} onClick={save}>
            {saving ? <span className="spinner" /> : <Save size={15} />} {routine ? tr('Save') : tr('Create')}
          </button>
        </>
      }
    >
      {!routine && (
        <div className="field">
          <label>{tr('Quick start')}</label>
          <div className="preset-row">
            {PRESETS.map((p) => (
              <button key={p.label} className="preset-chip" onClick={() => set(p.form)}>
                <Glyph emoji={p.icon} size={14} /> {p.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="field">
        <label>{tr('Name')}</label>
        <input className="input" value={f.name} placeholder={tr('e.g. Daily console error check')} onChange={(e) => set({ name: e.target.value })} />
      </div>

      <div className="form-grid">
        <div className="field">
          <label>{tr('Bot')}</label>
          <select
            className="select"
            value={f.botId}
            onChange={(e) => {
              const botId = e.target.value;
              const keep = f.chatId && chats[f.chatId]?.botIds.includes(botId);
              set({ botId, chatId: keep ? f.chatId : null });
            }}
          >
            {botList.map((b) => (
              <option key={b.id} value={b.id}>
                {b.emoji} {b.name} — {builtIn('bots', b.title)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>{tr('Run in chat')}</label>
          <select className="select" value={f.chatId || ''} onChange={(e) => set({ chatId: e.target.value || null })}>
            <option value="">{bot ? tr('Direct chat with {name}', { name: bot.name }) : tr('Direct chat')}</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {tr('Group chat: {title}', { title: chatTitle(g) })}
              </option>
            ))}
          </select>
          <div className="hint">{targetProject ? tr('Project: {name}', { name: targetProject.name }) : tr('This chat has no project bound yet')}</div>
        </div>
      </div>

      <div className="field">
        <label>{tr('Task')}</label>
        <textarea className="textarea" rows={4} value={f.prompt} placeholder={tr('Message sent to the bot on each run')} onChange={(e) => set({ prompt: e.target.value })} />
        <div className="hint">{trx('You can write /skill-name directly, e.g. <code>/fix-console</code>', { code: (words) => <code className="inline-code">{words}</code> })}</div>
      </div>

      <div className="field">
        <label>{tr('When to run')}</label>
        <div className="segmented wrap">
          {TRIGGER_TYPES.map((t) => (
            <button key={t.id} className={cx(f.type === t.id && 'on')} onClick={() => set({ type: t.id })}>
              <t.icon size={13} /> {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="trigger-box">
        {f.type === 'interval' && (
          <div className="row wrap">
            {trx('Every {minutes} minutes', {
              minutes: <input className="input num-input" type="number" min={1} value={f.minutes} onChange={(e) => set({ minutes: Number(e.target.value) })} />,
            })}
          </div>
        )}
        {f.type === 'daily' && (
          <>
            <div className="row wrap">
              <span>{tr('Time')}</span>
              <input className="input time-input" type="time" value={f.time} onChange={(e) => set({ time: e.target.value })} />
            </div>
            <div className="row wrap" style={{ marginTop: 10 }}>
              <span>{tr('Days')}</span>
              <div className="day-chips">
                {WEEK.map((w) => {
                  const on = f.days.includes(w.day);
                  return (
                    <button key={w.day} className={cx('day-chip', on && 'on')} onClick={() => set({ days: on ? f.days.filter((d) => d !== w.day) : [...f.days, w.day] })}>
                      {w.label}
                    </button>
                  );
                })}
              </div>
              {f.days.length > 0 && (
                <button className="btn ghost sm" onClick={() => set({ days: [] })}>
                  {tr('Every day')}
                </button>
              )}
            </div>
            <div className="hint" style={{ marginTop: 8 }}>
              {f.days.length ? describeTrigger(triggerFrom(f)) : tr('None selected means every day')}
            </div>
          </>
        )}
        {f.type === 'cron' && (
          <>
            <input className="input mono" value={f.expr} placeholder={tr('min hour day month weekday, e.g. 0 9 * * 1-5')} onChange={(e) => set({ expr: e.target.value })} />
            <div className="preset-row" style={{ marginTop: 8 }}>
              {CRON_EXAMPLES.map((c) => (
                <button key={c.expr} className="preset-chip sm" onClick={() => set({ expr: c.expr })}>
                  <span className="mono">{c.expr}</span> <span className="muted">{c.label}</span>
                </button>
              ))}
            </div>
          </>
        )}
        {f.type === 'file_change' && (
          <>
            <div className="row wrap">
              {trx('After you save a file, wait {seconds} seconds, then run', {
                seconds: <input className="input num-input" type="number" min={2} value={f.debounceSec} onChange={(e) => set({ debounceSec: Number(e.target.value) })} />,
              })}
            </div>
            <div className="hint" style={{ marginTop: 8 }}>
              {tr("Watches the project bound to the target chat. Files changed by bots don't trigger it, and repeated saves within the wait run only once.")}
            </div>
          </>
        )}
        {f.type === 'git_commit' && <div className="hint">{tr('Runs once for every Git commit in the project bound to the target chat. Good for code review or updating docs.')}</div>}
        {f.type === 'manual' && <div className="hint">{tr('Never runs automatically; only when you click "Run now" in the list. Good for saving one-click workflows.')}</div>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- list

function RoutineCard({ routine, bot, chat, onEdit }: { routine: Routine; bot?: Bot; chat?: Chat; onEdit: () => void }) {
  const [busy, setBusy] = useState(false);
  const TypeIcon = TRIGGER_TYPES.find((t) => t.id === routine.trigger.type)?.icon || Clock;
  const status = routine.lastStatus ? STATUS_BADGE[routine.lastStatus] : null;

  const setEnabled = async (enabled: boolean) => {
    useStore.setState((s) => ({ routines: { ...s.routines, [routine.id]: { ...routine, enabled } } }));
    try {
      await api.updateRoutine(routine.id, { enabled });
    } catch (e) {
      useStore.setState((s) => ({ routines: { ...s.routines, [routine.id]: routine } }));
      toast(tr('Toggle failed'), (e as Error).message, 'error');
    }
  };

  const run = async () => {
    setBusy(true);
    try {
      const r = await api.runRoutine(routine.id);
      if (r?.lastStatus === 'error') toast(tr('Run failed'), tr('Target chat not found, or the bot is no longer in that group chat'), 'error');
      else toast(tr('Run started'), tr('{bot} is working on "{routine}"', { bot: bot?.name || tr('Bot'), routine: routine.name }), 'success');
    } catch (e) {
      toast(tr('Run failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const view = () => {
    const id = chat?.id || dmOf(routine.botId)?.id;
    if (id) openChat(id);
    else toast(tr('Chat not found'), undefined, 'warn');
  };

  const remove = async () => {
    const ok = await confirmDialog({ title: tr('Delete routine "{name}"?', { name: routine.name }), body: tr('Chat history from past runs will be kept.'), ok: tr('Delete'), danger: true });
    if (!ok) return;
    try {
      await api.deleteRoutine(routine.id);
      toast(tr('Routine deleted'), routine.name, 'success');
    } catch (e) {
      toast(tr('Delete failed'), (e as Error).message, 'error');
    }
  };

  return (
    <div className={cx('card routine-card', !routine.enabled && 'disabled')}>
      <div className="rc-head">
        <span className="rc-icon">
          <TypeIcon size={18} />
        </span>
        <div className="rc-title">
          <div className="rc-name">{routine.name}</div>
          <div className="rc-trigger">{describeTrigger(routine.trigger)}</div>
        </div>
        <Toggle on={routine.enabled} onChange={setEnabled} title={routine.enabled ? tr('Enabled') : tr('Paused')} />
      </div>

      <div className={cx('rc-prompt', routine.prompt.startsWith('/') && 'mono')}>{routine.prompt}</div>

      <div className="rc-meta">
        <span className="rc-bot">
          <Avatar bot={bot} size={20} />
          {bot?.name || tr('(bot deleted)')}
          <span className="muted">· {chat ? chatTitle(chat) : tr('Direct chat')}</span>
        </span>
        {routine.enabled && routine.nextRunAt ? <span>{tr('Next: {time}', { time: fmtRelative(routine.nextRunAt) })}</span> : null}
        {!routine.enabled && <span className="muted">{tr('Paused')}</span>}
        {routine.lastRunAt ? (
          <span className="rc-last">
            {tr('Last: {time}', { time: fmtShort(routine.lastRunAt) })}
            {status && <span className={cx('badge', status.cls)}>{status.text}</span>}
          </span>
        ) : (
          <span className="muted">{tr('Never run')}</span>
        )}
        {routine.runCount > 0 && <span className="muted">{trn(routine.runCount, 'Ran 1 time', 'Ran {n} times')}</span>}
      </div>

      <div className="rc-actions">
        <button className="btn sm primary" disabled={busy || !bot} onClick={run}>
          {busy ? <span className="spinner tiny" /> : <Play size={13} />} {tr('Run now')}
        </button>
        <button className="btn sm" onClick={view}>
          <MessageCircle size={13} /> {tr('View chat')}
        </button>
        <button className="btn sm" onClick={onEdit}>
          <Pencil size={13} /> {tr('Edit')}
        </button>
        <span className="spacer" />
        <button className="icon-btn sm danger-hover" title={tr('Delete')} onClick={remove}>
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  );
}

export function RoutinesView() {
  const routines = useStore((s) => s.routines);
  const bots = useStore((s) => s.bots);
  const chats = useStore((s) => s.chats);
  const hasBots = useStore((s) => Object.keys(s.bots).length > 0);
  const [editing, setEditing] = useState<null | { routine?: Routine; preset?: Preset }>(null);
  useNow(30_000);

  const list = useMemo(() => Object.values(routines).sort((a, b) => a.createdAt - b.createdAt), [routines]);

  return (
    <div className="page">
      <div className="page-inner">
        <PageHead title={tr('Routines')} sub={tr('Have bots work automatically on a schedule or when events happen')}>
          <button className="btn primary" disabled={!hasBots} onClick={() => setEditing({})}>
            <Plus size={15} /> {tr('New routine')}
          </button>
        </PageHead>

        {list.length === 0 ? (
          <div className="card empty routines-empty">
            <div className="big">
              <Glyph emoji="⏰" size={26} />
            </div>
            <h3>{tr('No routines yet')}</h3>
            <div>
              {trx(
                'Routines have a bot do something automatically at a set time, on an interval, after you save a file, or after each Git commit,{br}like checking for errors every morning or reviewing code after a commit. Results show up in the matching chat.',
                { br: <br className="wide-only" /> },
              )}
            </div>
            {hasBots ? (
              <div className="preset-row center">
                {PRESETS.map((p) => (
                  <button key={p.label} className="preset-chip" onClick={() => setEditing({ preset: p })}>
                    <Glyph emoji={p.icon} size={14} /> {p.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="muted">{tr('Add a bot first.')}</div>
            )}
          </div>
        ) : (
          <div className="routine-grid">
            {list.map((r) => (
              <RoutineCard key={r.id} routine={r} bot={bots[r.botId]} chat={r.chatId ? chats[r.chatId] : undefined} onEdit={() => setEditing({ routine: r })} />
            ))}
          </div>
        )}
      </div>
      {editing && <RoutineEditor routine={editing.routine} preset={editing.preset} onClose={() => setEditing(null)} />}
    </div>
  );
}
