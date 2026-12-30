import { ArrowLeft, Info, Play, Plus, Save, Search, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { familyInfo, SKILL_FAMILIES } from '../../../../shared/families';
import type { Skill, SkillFamily, SkillMode } from '../../../../shared/types';
import { api } from '../../api';
import { builtIn, tr, trx } from '../../i18n';
import { openChat, setDraft, toast, useStore } from '../../store';
import { cx, skillText } from '../../utils';
import { confirmDialog, Glyph } from '../ui';
import { PageHead } from './BotsView';

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const NEW = '__new__';

function slugify(v: string) {
  return v
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 40);
}

export function trySkill(name: string) {
  const id = useStore.getState().activeChatId;
  if (!id || !useStore.getState().chats[id]) {
    toast(tr('No chat open'), tr('Open a chat on the left first, then try the skill'), 'warn');
    return;
  }
  setDraft(id, { text: '/' + name + ' ' });
  openChat(id);
}

interface Form {
  name: string;
  title: string;
  icon: string;
  argsHint: string;
  description: string;
  body: string;
  /** '' = a general skill. */
  family: SkillFamily | '';
  modes: SkillMode[];
  readOnly: boolean;
}

const EMPTY: Form = { name: '', title: '', icon: '⚡', argsHint: '', description: '', body: '', family: '', modes: ['chat', 'worker'], readOnly: false };

const MODES: { id: SkillMode; label: string; title: string }[] = [
  { id: 'chat', label: tr('Chat'), title: tr('You type it as a slash command') },
  { id: 'worker', label: tr('Worker'), title: tr('The Router hands it to a Worker as its playbook (family skills only, in projects that enabled the family)') },
  { id: 'speculative', label: tr('Speculative'), title: tr('Silent background runs that reproduce and fix a reported problem (the triage, reproduce and draft-fix families)') },
];

function toForm(skill: Skill): Form {
  return {
    name: skill.name,
    title: skill.title,
    icon: skill.icon,
    argsHint: skill.argsHint || '',
    description: skill.description,
    body: skill.body,
    family: skill.family || '',
    modes: skill.modes || ['chat', 'worker'],
    readOnly: !!skill.readOnly,
  };
}

function SkillEditor({ skill, onSaved, onDeleted, onBack }: { skill: Skill | null; onSaved: (name: string) => void; onDeleted: () => void; onBack: () => void }) {
  const [f, setF] = useState<Form>(() => (skill ? toForm(skill) : EMPTY));
  const [saving, setSaving] = useState(false);
  const isNew = !skill;
  const nameOk = SKILL_NAME_RE.test(f.name);
  const dirty = skill ? JSON.stringify(f) !== JSON.stringify(toForm(skill)) : true;
  const toggleMode = (m: SkillMode) => set({ modes: f.modes.includes(m) ? f.modes.filter((x) => x !== m) : MODES.map((x) => x.id).filter((x) => x === m || f.modes.includes(x)) });
  const set = (p: Partial<Form>) => setF((cur) => ({ ...cur, ...p }));

  const save = async () => {
    if (!nameOk) {
      toast(tr('Invalid skill name'), tr('Use only lowercase letters, digits and hyphens, starting with a letter or digit (max 40 characters)'), 'error');
      return;
    }
    if (!f.body.trim()) {
      toast(tr('Skill content cannot be empty'), undefined, 'error');
      return;
    }
    setSaving(true);
    try {
      const saved = await api.saveSkill({
        name: f.name,
        title: f.title.trim() || f.name,
        icon: f.icon.trim() || '⚡',
        argsHint: f.argsHint,
        description: f.description,
        body: f.body,
        previousName: skill && !skill.builtin ? skill.name : undefined,
        family: f.family || null,
        modes: f.modes,
        readOnly: f.readOnly,
      });
      // Apply locally right away (the server does not announce the old name when a skill is renamed).
      const prev = skill && !skill.builtin ? skill.name : null;
      useStore.setState((s) => ({ skills: [...s.skills.filter((k) => k.name !== saved.name && k.name !== prev), saved] }));
      toast(isNew ? tr('Created /{name}', { name: saved.name }) : tr('Saved /{name}', { name: saved.name }), undefined, 'success');
      onSaved(saved.name);
    } catch (e) {
      toast(tr('Save failed'), (e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!skill) return;
    const ok = await confirmDialog({
      title: tr('Delete skill /{name}?', { name: skill.name }),
      body: tr("This can't be undone. If it overrides a built-in skill with the same name, the built-in version comes back."),
      ok: tr('Delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSkill(skill.name);
      toast(tr('Deleted /{name}', { name: skill.name }), undefined, 'success');
      onDeleted();
    } catch (e) {
      toast(tr('Delete failed'), (e as Error).message, 'error');
    }
  };

  return (
    <div className="card skill-editor">
      <div className="se-head">
        <button className="icon-btn split-back" onClick={onBack} aria-label={tr('Back to list')}>
          <ArrowLeft size={18} />
        </button>
        <span className="se-icon">
          <Glyph emoji={f.icon || '⚡'} size={22} />
        </span>
        <div className="se-title">
          <div className="se-cmd mono">/{f.name || 'new-skill'}</div>
          <div className="muted">{isNew ? tr('New skill') : skill.builtin ? tr('Built-in skill') : tr('Custom skill')}</div>
        </div>
        <span className="spacer" />
        {skill && (
          <button className="btn sm" onClick={() => trySkill(skill.name)} title={tr("Fills this command into the current chat's input box")}>
            <Play size={13} /> {tr('Try in current chat')}
          </button>
        )}
      </div>

      {skill?.builtin && (
        <div className="note accent">
          <Info size={14} />
          <span>{tr('This is a built-in skill. Saving changes creates a custom version with the same name that overrides it; delete that custom version to restore the original.')}</span>
        </div>
      )}

      <div className="form-grid">
        <div className="field">
          <label>{tr('Command name')}</label>
          <div className="input-prefix">
            <span className="mono">/</span>
            <input className={cx('input mono', f.name && !nameOk && 'invalid')} value={f.name} placeholder="my-skill" onChange={(e) => set({ name: slugify(e.target.value) })} />
          </div>
          <div className={cx('hint', f.name && !nameOk && 'error-text')}>{tr('Lowercase letters, digits and hyphens, e.g. fix-console')}</div>
        </div>
        <div className="field">
          <label>{tr('Title')}</label>
          <div className="row">
            <input className="input emoji-input" value={f.icon} maxLength={8} title={tr('Icon (emoji)')} onChange={(e) => set({ icon: e.target.value })} />
            <input className="input" value={f.title} placeholder={tr('e.g. Fix console errors')} onChange={(e) => set({ title: e.target.value })} />
          </div>
        </div>
      </div>
      <div className="form-grid">
        <div className="field">
          <label>{tr('Description')}</label>
          <input className="input" value={f.description} placeholder={tr('One line on what it does (shown in the / menu)')} onChange={(e) => set({ description: e.target.value })} />
        </div>
        <div className="field">
          <label>{tr('Argument hint')}</label>
          <input className="input" value={f.argsHint} placeholder={tr('e.g. page path (optional)')} onChange={(e) => set({ argsHint: e.target.value })} />
        </div>
        <div className="field">
          <label>{tr('Lifecycle family')}</label>
          <select className="select" value={f.family} onChange={(e) => set({ family: e.target.value as SkillFamily | '' })}>
            <option value="">{tr('None (a general skill, always listed)')}</option>
            {SKILL_FAMILIES.map((x) => (
              <option key={x.id} value={x.id}>
                {tr('{family}: {description}', { family: builtIn('families', x.title), description: builtIn('families', x.description) })}
              </option>
            ))}
          </select>
          <div className="hint">{tr('A family skill is listed to bots only in projects that enabled its family (project settings), so it costs no context elsewhere.')}</div>
        </div>
        <div className="field">
          <label>{tr('Runs in')}</label>
          <div className="family-chips">
            {MODES.map((m) => (
              <label key={m.id} className="check-row" title={m.title}>
                <input type="checkbox" checked={f.modes.includes(m.id)} onChange={() => toggleMode(m.id)} /> {m.label}
              </label>
            ))}
            <label className="check-row" title={tr('A Worker running it cannot edit files')}>
              <input type="checkbox" checked={f.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} /> {tr('Read-only')}
            </label>
          </div>
        </div>
      </div>
      <div className="field">
        <label>{tr('Skill content (the prompt sent to the bot)')}</label>
        <textarea
          className="textarea mono tall"
          spellCheck={false}
          value={f.body}
          placeholder={tr(
            'For example:\nCheck the layout of the {{args}} page on phone, tablet and desktop:\n1. Take a screenshot of each with preview_screenshot\n2. Find misalignment, overflow and tap targets that are too small\n3. Fix them, then screenshot again to confirm',
          )}
          onChange={(e) => set({ body: e.target.value })}
        />
        <div className="hint">
          {trx('Use <code>{{args}}</code> for whatever is typed after the command; without <code>{{args}}</code>, that text is appended at the end', {
            code: (words) => <code className="inline-code">{words}</code>,
          })}
        </div>
      </div>

      <div className="row se-actions">
        {skill && !skill.builtin && (
          <button className="btn danger" onClick={remove}>
            <Trash2 size={14} /> {tr('Delete')}
          </button>
        )}
        <span className="spacer" />
        {!isNew && dirty && <span className="muted se-dirty">{tr('Unsaved changes')}</span>}
        <button className="btn primary" disabled={saving || (!isNew && !dirty)} onClick={save}>
          {saving ? <span className="spinner" /> : <Save size={14} />} {isNew ? tr('Create skill') : skill.builtin ? tr('Save as custom version') : tr('Save')}
        </button>
      </div>
    </div>
  );
}

export function SkillsView() {
  const skills = useStore((s) => s.skills);
  const list = useMemo(() => [...skills].sort((a, b) => a.name.localeCompare(b.name)), [skills]);
  // On wide screens, show the first skill straight away; on phones start with the list.
  const [selected, setSelected] = useState<string | null>(() => (window.innerWidth > 760 && list.length ? list[0].name : null));
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    // Found by what is shown as well as by what is saved.
    return list.filter((s) => [s.name, s.title, s.description, skillText(s, 'title'), skillText(s, 'description')].join(' ').toLowerCase().includes(q));
  }, [list, query]);

  const current = selected && selected !== NEW ? list.find((s) => s.name === selected) || null : null;
  const showEditor = selected === NEW || !!current;

  return (
    <div className="page">
      <div className="page-inner">
        <PageHead title={tr('Skills')} sub={tr('Slash commands: type / in the input box to use one. Capture common workflows and team conventions as skills any bot can use')}>
          <button className="btn primary" onClick={() => setSelected(NEW)}>
            <Plus size={15} /> {tr('New skill')}
          </button>
        </PageHead>

        <div className={cx('split', showEditor && 'has-sel')}>
          <div className="split-list">
            <div className="list-search">
              <Search size={14} />
              <input placeholder={tr('Search skills')} value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <div className="card list-card">
              {filtered.map((s) => (
                <button key={s.name} className={cx('skill-item', selected === s.name && 'on')} onClick={() => setSelected(s.name)}>
                  <span className="si-icon">
                    <Glyph emoji={s.icon} size={17} />
                  </span>
                  <div className="si-text">
                    <div className="si-cmd mono">/{s.name}</div>
                    <div className="si-title">{skillText(s, 'title')}</div>
                  </div>
                  {s.family && (
                    <span className="badge" title={builtIn('families', familyInfo(s.family).description)}>
                      {builtIn('families', familyInfo(s.family).title)}
                    </span>
                  )}
                  <span className={cx('badge', s.builtin ? '' : 'accent')}>{s.builtin ? tr('Built-in') : tr('Custom')}</span>
                </button>
              ))}
              {selected === NEW && (
                <button className="skill-item on">
                  <span className="si-icon">
                    <Glyph emoji="✨" size={17} />
                  </span>
                  <div className="si-text">
                    <div className="si-cmd mono">{tr('New skill')}</div>
                    <div className="si-title">{tr('Unsaved')}</div>
                  </div>
                </button>
              )}
              {!filtered.length && selected !== NEW && <div className="empty">{tr('No matching skills')}</div>}
            </div>
            <div className="tip-card">
              <Glyph emoji="💡" size={13} /> {tr('Click "Record demo" in the browser preview to turn a demo into a skill in one click (like Grokbot\'s Teach a task)')}
            </div>
          </div>

          <div className="split-main">
            {showEditor ? (
              <SkillEditor key={selected!} skill={current} onSaved={(name) => setSelected(name)} onDeleted={() => setSelected(null)} onBack={() => setSelected(null)} />
            ) : (
              <div className="card empty">
                <div className="big">
                  <Glyph emoji="⚡" size={26} />
                </div>
                <h3>{tr('Select a skill')}</h3>
                <div>{tr('Pick a skill on the left to view and edit it, or create a new one.')}</div>
                <button className="btn primary" onClick={() => setSelected(NEW)}>
                  <Plus size={15} /> {tr('New skill')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
