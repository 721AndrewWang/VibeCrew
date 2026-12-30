import { ExternalLink, Info } from 'lucide-react';
import { useState } from 'react';
import { api } from '../../../api';
import { tr, trx } from '../../../i18n';
import { showGuide, toast, useStore } from '../../../store';
import { checkedNote, updateNotice } from '../../../updateNotice';
import { cx } from '../../../utils';
import { Logo, Toggle, useNow } from '../../ui';
import { Section } from './Section';

const TONE = { available: 'orange', current: 'green', checking: '', failed: '', off: '' } as const;

export function AboutSection() {
  const version = useStore((s) => s.version);
  return (
    <Section icon={<Info size={18} />} title={tr('About')}>
      <div className="about">
        <Logo size={40} />
        <div>
          <div className="sr-title">Crew {version}</div>
          <div className="hint">{tr('Inspired by xAI Grokbot, built on Claude Code / Claude Agent SDK')}</div>
        </div>
        <span className="spacer" />
        <button className="btn sm" onClick={showGuide}>
          {tr('Show the guide')}
        </button>
      </div>
      <UpdateRow />
    </Section>
  );
}

/** The update check (server/update): what it found, a way to ask now, and its switch. */
function UpdateRow() {
  const update = useStore((s) => s.update);
  const on = useStore((s) => s.settings.updateCheck);
  const [busy, setBusy] = useState(false);
  // Keeps "Checked N minutes ago" current.
  const now = useNow(60_000);
  const notice = updateNotice(update);
  const checked = checkedNote(update, now);

  const check = async () => {
    setBusy(true);
    try {
      useStore.setState({ update: (await api.checkUpdate()).update });
    } catch (e) {
      toast(tr("Couldn't check for a newer version"), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  // The server answers with the settings and sends the check's new state as an event of its own.
  const toggle = (v: boolean) =>
    void api
      .updateSettings({ updateCheck: v })
      .then((r) => useStore.setState({ settings: r.settings }))
      .catch((e) => toast(tr("Couldn't save"), (e as Error).message, 'error'));

  return (
    <>
      <div className="setting-row">
        <div>
          <div className="sr-title">
            <span className={cx('badge', TONE[notice.kind])}>{notice.title}</span>
          </div>
          <div className="hint">
            {[notice.detail, checked].filter(Boolean).join(' ')}
            {notice.kind === 'available' && update?.url && (
              <>
                {' '}
                <a href={update.url} target="_blank" rel="noreferrer">
                  {tr('Release notes and download')} <ExternalLink size={12} aria-hidden />
                </a>
                <br />
                {trx(
                  'Desktop app: download the AppImage there and put it in place of yours. From source: <code>git pull</code>, then <code>npm install</code> and <code>npm run desktop:install</code>.',
                  { code: (words) => <code>{words}</code> },
                )}
              </>
            )}
          </div>
        </div>
        <button className="btn sm" disabled={busy || !update?.enabled} onClick={() => void check()}>
          {busy ? tr('Checking…') : tr('Check now')}
        </button>
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Check for newer versions')}</div>
          <div className="hint">
            {tr(
              'Once a day Crew asks GitHub for its list of releases and tells you here when a newer one is out. The request names neither you nor your version (GitHub sees your network address, as with any request), and nothing is downloaded or installed.',
            )}
          </div>
        </div>
        <Toggle
          on={on && !update?.locked}
          disabled={!!update?.locked}
          onChange={toggle}
          label={tr('Check for newer versions')}
          title={update?.locked ? tr('Turned off where Crew was started (CREW_UPDATE_CHECK=0)') : undefined}
        />
      </div>
    </>
  );
}
