import { Film, Send, Trash2, Zap } from 'lucide-react';
import { useState } from 'react';
import type { RecordedStep } from '../../../../shared/types';
import { api } from '../../api';
import { tr, trx } from '../../i18n';
import { addAttachment, attachmentId, previewOf, setDraft, toast, updatePreview, useStore } from '../../store';
import { cx } from '../../utils';
import { Modal } from '../ui';

function describe(s: RecordedStep) {
  const target = s.text ? <b>"{s.text}"</b> : <code>{s.selector}</code>;
  const value = <b>"{s.value}"</b>;
  switch (s.type) {
    case 'click':
      return trx('Click {target}', { target });
    case 'fill':
      return trx('Type {value} into {target}', { value, target });
    case 'select':
      return trx('Select {value}', { value });
    case 'check':
      return trx(s.value === 'true' ? 'Check {target}' : 'Uncheck {target}', { target });
    case 'press':
      return trx('Press {key}', { key: <kbd>{s.key}</kbd> });
    case 'submit':
      return tr('Submit form');
    case 'navigate':
      return trx('Go to {url}', { url: <code>{s.url}</code> });
    default:
      return s.type;
  }
}

export function SaveRecordingDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const pv = useStore((s) => s.preview[projectId]);
  const chatId = useStore((s) => s.activeChatId);
  const [steps, setSteps] = useState<RecordedStep[]>(() => pv?.steps || []);
  const [mode, setMode] = useState<'skill' | 'send'>('skill');
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const page = previewOf(projectId).path || '/';

  const finish = () => {
    updatePreview(projectId, { steps: [] });
    onClose();
  };

  const saveSkill = async () => {
    setBusy(true);
    try {
      const skill = await api.skillFromRecording({ name: name.trim(), title: title.trim() || name.trim(), goal: goal.trim(), page, steps });
      toast(tr('Skill saved'), tr('Type /{name} to have a bot replay these steps', { name: skill.name }), 'success');
      finish();
    } catch (e) {
      toast(tr('Save failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const send = () => {
    if (!chatId) return toast(tr('Open a chat first'), undefined, 'warn');
    addAttachment(chatId, { kind: 'recording', id: attachmentId(), page, steps });
    setDraft(chatId, { text: goal.trim() || tr('Write a Playwright end-to-end test from the steps I recorded, and run it until it passes.') });
    toast(tr('Attached to input'), tr('Check the text, then send it to the bot'), 'success');
    finish();
  };

  return (
    <Modal
      title={tr('Save recorded demo')}
      icon={<Film size={18} />}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn danger" onClick={finish}>
            <Trash2 size={14} /> {tr('Discard')}
          </button>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            {tr('Cancel')}
          </button>
          {mode === 'skill' ? (
            <button className="btn primary" disabled={busy || !name.trim() || !steps.length} onClick={saveSkill}>
              <Zap size={14} /> {tr('Save as skill')}
            </button>
          ) : (
            <button className="btn primary" disabled={!steps.length} onClick={send}>
              <Send size={14} /> {tr('Send to bot')}
            </button>
          )}
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        {trx(
          steps.length === 1
            ? 'Recorded 1 step on {page}. Save it as a skill (later, one /command has a bot replay and verify this flow), or send it straight to a bot to turn into an automated test.'
            : 'Recorded {n} steps on {page}. Save it as a skill (later, one /command has a bot replay and verify this flow), or send it straight to a bot to turn into an automated test.',
          { n: steps.length, page: <code>{page}</code> },
        )}
      </p>
      <ol className="rec-steps">
        {steps.map((s, i) => (
          <li key={i}>
            <span className="rec-step">{describe(s)}</span>
            <button className="icon-btn sm" title={tr('Delete this step')} onClick={() => setSteps(steps.filter((_, j) => j !== i))}>
              <Trash2 size={12} />
            </button>
          </li>
        ))}
      </ol>
      <div className="segmented" style={{ margin: '6px 0 14px' }}>
        <button className={cx(mode === 'skill' && 'on')} onClick={() => setMode('skill')}>
          <Zap size={13} /> {tr('Save as skill')}
        </button>
        <button className={cx(mode === 'send' && 'on')} onClick={() => setMode('send')}>
          <Send size={13} /> {tr('Send to bot')}
        </button>
      </div>
      {mode === 'skill' ? (
        <>
          <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
            <div className="field" style={{ flex: 1 }}>
              <label>{tr('Command name')}</label>
              <input className="input mono" placeholder={tr('e.g. check-login')} value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} />
              <span className="hint">{tr('Usage: /{name}', { name: name || 'check-login' })}</span>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>{tr('Display name')}</label>
              <input className="input" placeholder={tr('e.g. Check login flow')} value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>
          </div>
          <div className="field">
            <label>{tr('What should this flow achieve?')}</label>
            <textarea
              className="textarea"
              rows={2}
              placeholder={tr('e.g. Confirm a user can log in with the test account and see their profile page. Take a screenshot if any step fails.')}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
            />
          </div>
        </>
      ) : (
        <div className="field">
          <label>{tr('What should the bot do?')}</label>
          <textarea
            className="textarea"
            rows={2}
            placeholder={tr('Write a Playwright end-to-end test from the steps I recorded, and run it until it passes.')}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
          />
        </div>
      )}
    </Modal>
  );
}
