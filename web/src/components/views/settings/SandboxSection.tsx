import { Save, Shield } from 'lucide-react';
import { useState } from 'react';
import { api } from '../../../api';
import { fromServer, tr } from '../../../i18n';
import { toast, useStore } from '../../../store';
import { Toggle } from '../../ui';
import { CodeLine, Section } from './Section';

export function SandboxSection() {
  const settings = useStore((s) => s.settings);
  const status = useStore((s) => s.features.sandbox);
  const [enabled, setEnabled] = useState(settings.sandbox.enabled);
  const [domains, setDomains] = useState(settings.sandbox.allowedDomains.join('\n'));
  const [saving, setSaving] = useState(false);
  const list = domains
    .split('\n')
    .map((d) => d.trim())
    .filter(Boolean);
  const dirty = enabled !== settings.sandbox.enabled || list.join('\n') !== settings.sandbox.allowedDomains.join('\n');

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.updateSettings({ sandbox: { enabled, allowedDomains: list } });
      useStore.setState({ settings: r.settings });
      setDomains(r.settings.sandbox.allowedDomains.join('\n'));
      toast(tr('Sandbox settings saved'), tr('Takes effect from the next turn'), 'success');
    } catch (e) {
      toast(tr('Save failed'), (e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section icon={<Shield size={18} />} title={tr('Sandbox')}>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Run bot commands in a sandbox')}</div>
          <div className="hint">
            {tr(
              'Commands can only write to the project folder, and the network can only reach this machine and the domains listed below. This is a real boundary: "Forbidden actions" only guard against mistakes, while the sandbox can\'t be bypassed at all. Bots can\'t turn it off themselves.',
            )}
          </div>
        </div>
        <Toggle on={enabled} onChange={setEnabled} />
      </div>
      {enabled && !status.available && (
        <div className="notice warn" data-testid="sandbox-unavailable">
          <div>
            {tr("The sandbox isn't available on this machine yet, so bot commands are not isolated right now.")} {fromServer(status.hint)}
          </div>
          {status.missing.length > 0 && <CodeLine code={`sudo apt install ${status.missing.join(' ')}`} />}
        </div>
      )}
      {status.jail === false ? (
        <div className="notice warn" data-testid="jail-unavailable">
          <div>
            {tr(
              "bubblewrap can't run here, so the project's code Crew starts itself (the dev server, test and check runs, bots' background jobs when the sandbox is off) runs as you: it can read your credentials (~/.ssh and the like) and write anywhere you can, such as a program in ~/.local/bin that your own shell runs later. Code a bot wrote runs there. On Linux, install bubblewrap to confine it.",
            )}
          </div>
        </div>
      ) : (
        status.jail && (
          <div className="hint" data-testid="jail-on">
            {tr(
              "The project's code Crew starts itself (the dev server, test and check runs, bots' background jobs) runs in a jail: it can't read your credentials or see your other programs, and it writes only to its project, a temp folder of its own and package caches. Your toolchains, ~/.local/bin and other projects are read only to it.",
            )}
            {status.jailNet && (
              <>
                {' '}
                {tr(
                  "It has a network of its own: it reaches the internet, but not this machine's localhost services (Crew, a browser's debugging port) nor the desktop, except the ports a project lets it reach.",
                )}
              </>
            )}
          </div>
        )
      )}
      {status.jail && status.jailNet === false && (
        <div className="notice warn" data-testid="jail-net-shared">
          <div>
            {tr(
              "That jail shares this machine's network: the project's code can reach every service on localhost and the desktop's display (an X server lets your own programs in), which could type into your terminal. Install passt to give it a network of its own.",
            )}
          </div>
          <CodeLine code="sudo apt install passt" />
        </div>
      )}
      <div className="field span-all">
        <label>{tr('Allowed domains')}</label>
        <textarea
          className="input mono"
          rows={5}
          value={domains}
          placeholder={tr('One per line, e.g.\nregistry.npmjs.org\n*.githubusercontent.com\n10.0.0.5:8080')}
          onChange={(e) => setDomains(e.target.value)}
        />
        <div className="hint">{tr('This machine (localhost) is always allowed. Each project can add more domains in its own settings. Format: domain, *.domain or IP, optionally with a port.')}</div>
      </div>
      <div className="row">
        <span className="spacer" />
        <button className="btn primary" disabled={saving || !dirty} onClick={save}>
          {saving ? <span className="spinner" /> : <Save size={14} />} {tr('Save')}
        </button>
      </div>
    </Section>
  );
}
