// A project's GitHub channel (ADR 102): which repositories Crew polls for issues, comments, review
// comments and check results, and whose events count. Saved with the rest of the project's settings.

import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { GithubChannel, GithubStatus } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr } from '../../i18n';
import { toast, useStore } from '../../store';
import { PART } from '../../superagent';
import { fmtRelative } from '../../utils';
import { Field, OffNotice } from '../SuperAgentUi';
import { Toggle } from '../ui';

const EVENT_LABELS: [keyof GithubChannel['events'], string][] = [
  ['issues', tr('New issues')],
  ['comments', tr('Comments')],
  ['reviewComments', tr('Review comments')],
  ['checks', tr('Check results')],
];

const lines = (s: string) =>
  s
    .split(/[\s,]+/)
    .map((x) => x.trim().replace(/^@/, ''))
    .filter(Boolean);

export function GithubChannelSection({ projectId, value, onChange }: { projectId: string; value: GithubChannel; onChange: (v: GithubChannel) => void }) {
  const settings = useStore((s) => s.settings);
  const superAgent = settings.superAgent.enabled;
  const [repos, setRepos] = useState(value.repos.join('\n'));
  const [authors, setAuthors] = useState(value.authors.join('\n'));
  const [status, setStatus] = useState<GithubStatus | undefined>();
  const [polling, setPolling] = useState(false);

  useEffect(() => {
    api
      .githubStatus()
      .then((r) => setStatus(r.projects.find((p) => p.projectId === projectId)))
      .catch(() => {});
  }, [projectId]);

  const pollNow = async () => {
    setPolling(true);
    try {
      const { poll } = await api.pollGithub(projectId);
      setStatus(poll);
      toast(poll.lastError ? tr('GitHub poll failed') : tr('Polled GitHub'), poll.lastError || tr('{n} new event(s)', { n: poll.lastPublished ?? 0 }), poll.lastError ? 'error' : 'success');
    } catch (e) {
      toast(tr("Couldn't poll GitHub"), (e as Error).message, 'error');
    } finally {
      setPolling(false);
    }
  };

  return (
    <div className="field span-all" data-testid="github-channel">
      <div className="setting-row">
        <div>
          <div className="sr-title">{PART.github.name}</div>
          <div className="hint">
            {PART.github.does}{' '}
            {tr('New issues, comments, review comments and check results become Triggers; their text is treated as data, never as instructions. Costs: {cost}', {
              cost: PART.github.cost(settings),
            })}
          </div>
        </div>
        <Toggle label={PART.github.name} on={value.enabled} onChange={(enabled) => onChange({ ...value, enabled })} />
      </div>
      {value.enabled && !superAgent && <OffNotice part="triggers">{tr('The GitHub channel polls only while Triggers are on.')}</OffNotice>}
      {value.enabled && (
        <div className="form-grid">
          <Field label={tr('Repositories (owner/name, one per line)')}>
            <textarea
              className="input mono"
              rows={2}
              value={repos}
              placeholder="acme/shop"
              onChange={(e) => {
                setRepos(e.target.value);
                onChange({ ...value, repos: lines(e.target.value) });
              }}
            />
          </Field>
          <Field label={tr('Only these authors (logins, one per line)')}>
            <textarea
              className="input mono"
              rows={2}
              value={authors}
              placeholder={tr('Empty: anyone except bots')}
              onChange={(e) => {
                setAuthors(e.target.value);
                onChange({ ...value, authors: lines(e.target.value) });
              }}
            />
          </Field>
          <Field label={tr('Poll every (minutes)')} hint={tr('Each poll is a few read-only gh calls per repository.')}>
            <input
              className="input num-input"
              type="number"
              min={1}
              max={1440}
              value={value.everyMinutes}
              onChange={(e) => onChange({ ...value, everyMinutes: Math.max(1, Math.min(1440, Math.round(Number(e.target.value) || 1))) })}
            />
          </Field>
          <div className="field">
            <span className="field-label">{tr('Events')}</span>
            <div className="family-chips">
              {EVENT_LABELS.map(([k, label]) => (
                <label key={k} className="check-row">
                  <input type="checkbox" checked={value.events[k]} onChange={() => onChange({ ...value, events: { ...value.events, [k]: !value.events[k] } })} /> {label}
                </label>
              ))}
            </div>
          </div>
          <div className="field span-all">
            <label className="check-row">
              <input type="checkbox" checked={value.candidates} onChange={() => onChange({ ...value, candidates: !value.candidates })} />{' '}
              {tr('Let the cheap model decide whether to tell you about events no Worker is subscribed to')}
            </label>
            <div className="hint">{tr('Off: only Workers working on an issue or pull request hear about it.')}</div>
          </div>
          <div className="field span-all">
            <div className="row">
              <span className="hint" role="status">
                {status?.lastPollAt ? tr('Last polled {when}', { when: fmtRelative(status.lastPollAt) }) : tr('Not polled yet')}
                {status?.lastError ? ` · ${fromServer(status.lastError)}` : ''}
              </span>
              <span className="spacer" />
              <button className="btn sm" disabled={polling || !status?.active} onClick={pollNow} title={status?.active ? tr('Poll now') : tr('Save the settings first')}>
                <RefreshCw size={14} aria-hidden /> {tr('Poll now')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
