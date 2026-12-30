// What the UI says about the update check (server/update). Four states that must not blur: a newer
// release, up to date, a check that failed, and a check that is off.
import { UPDATE_RELEASES_LISTED as LISTED } from '../../shared/defaults';
import type { UpdateStatus } from '../../shared/types';
import { fromServer, tr, trn } from './i18n';
import { fmtRelative } from './utils';

export interface UpdateNotice {
  kind: 'available' | 'current' | 'checking' | 'failed' | 'off';
  title: string;
  detail?: string;
}

/** A check that is on found a newer release (also when a later check failed: the release is still out). */
export function updateAvailable(u: UpdateStatus | null): boolean {
  return !!u?.enabled && (u.behind ?? 0) > 0;
}

export function updateNotice(u: UpdateStatus | null): UpdateNotice {
  if (!u?.enabled) return { kind: 'off', title: tr('Not checking for newer versions'), ...(u?.locked ? { detail: tr('Turned off where Crew was started (CREW_UPDATE_CHECK=0).') } : {}) };
  // A failure is that `error` is there, whatever it says.
  const failed = u.error !== undefined;
  const why = fromServer(u.error) || tr('The check failed');
  if (u.behind === undefined)
    return failed ? { kind: 'failed', title: tr("Couldn't check for a newer version"), detail: tr('{why}.', { why }) } : { kind: 'checking', title: tr('Checking for a newer version…') };
  if (u.behind > 0) {
    // The server reads the newest releases only: from their number on, the count is a lower bound.
    // Past the releases read, nothing is known about security fixes either: say so instead of nothing.
    const behind =
      u.behind >= LISTED
        ? u.security
          ? tr('{n} or more releases newer than yours, with security fixes.', { n: LISTED })
          : tr('{n} or more releases newer than yours (only the newest {n} were read for security fixes).', { n: LISTED })
        : u.security
          ? trn(u.behind, '1 release newer than yours, with security fixes.', '{n} releases newer than yours, with security fixes.')
          : trn(u.behind, '1 release newer than yours.', '{n} releases newer than yours.');
    const detail = failed ? tr('{behind} The latest check failed ({why}).', { behind, why }) : behind;
    return { kind: 'available', title: u.latest ? tr('Crew {latest} is out', { latest: u.latest }) : tr('A newer Crew is out'), detail };
  }
  // An old "up to date" is not the state now once a check has failed since.
  if (failed) return { kind: 'failed', title: tr("Couldn't check for a newer version"), detail: tr('{why}. It was up to date at the last check that answered.', { why }) };
  return { kind: 'current', title: tr('Up to date') };
}

/**
 * When the check last answered, for the line under the notice; '' when there is nothing true to say.
 * After a failure the time is the last answer's, not the failed check's. `now` is the page's clock,
 * read once a minute: an answer up to a minute newer is "just now", one dated further ahead (the
 * computer's clock was set back) gets no time.
 */
export function checkedNote(u: UpdateStatus | null, now: number): string {
  if (!u?.enabled || !u.checkedAt || u.checkedAt - now > 60_000) return '';
  const when = now - u.checkedAt < 60_000 ? tr('just now') : fmtRelative(u.checkedAt, now);
  return u.error === undefined ? tr('Checked {when}.', { when }) : tr('Last answer {when}.', { when });
}
