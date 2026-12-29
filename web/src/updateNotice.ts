// What the UI says about the update check (server/update). Four states that must not blur: a newer
// release, up to date, a check that failed, and a check that is off.
import { UPDATE_RELEASES_LISTED as LISTED } from '../../shared/defaults';
import type { UpdateStatus } from '../../shared/types';
import { plural } from './utils';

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
  if (!u?.enabled) return { kind: 'off', title: 'Not checking for newer versions', ...(u?.locked ? { detail: 'Turned off where Crew was started (CREW_UPDATE_CHECK=0).' } : {}) };
  // A failure is that `error` is there, whatever it says.
  const failed = u.error !== undefined;
  const why = u.error || 'The check failed';
  if (u.behind === undefined) return failed ? { kind: 'failed', title: "Couldn't check for a newer version", detail: `${why}.` } : { kind: 'checking', title: 'Checking for a newer version…' };
  if (u.behind > 0) {
    // The server reads the newest releases only: from their number on, the count is a lower bound.
    const full = u.behind >= LISTED;
    const count = full ? `${LISTED} or more releases` : plural(u.behind, 'release');
    // Past the releases read, nothing is known about security fixes either: say so instead of nothing.
    const fixes = u.security ? ', with security fixes' : full ? ` (only the newest ${LISTED} were read for security fixes)` : '';
    const detail = `${count} newer than yours${fixes}.${failed ? ` The latest check failed (${why}).` : ''}`;
    return { kind: 'available', title: u.latest ? `Crew ${u.latest} is out` : 'A newer Crew is out', detail };
  }
  // An old "up to date" is not the state now once a check has failed since.
  if (failed) return { kind: 'failed', title: "Couldn't check for a newer version", detail: `${why}. It was up to date at the last check that answered.` };
  return { kind: 'current', title: 'Up to date' };
}

/**
 * When the check last answered, for the line under the notice; '' when there is nothing true to say.
 * After a failure the time is the last answer's, not the failed check's. `now` is the page's clock,
 * read once a minute: an answer up to a minute newer is "just now", one dated further ahead (the
 * computer's clock was set back) gets no time.
 */
export function checkedNote(u: UpdateStatus | null, now: number): string {
  if (!u?.enabled || !u.checkedAt || u.checkedAt - now > 60_000) return '';
  const ms = now - u.checkedAt;
  const [size, unit] = ms < 3_600_000 ? [60_000, 'minute'] : ms < 86_400_000 ? [3_600_000, 'hour'] : [86_400_000, 'day'];
  const when = ms < 60_000 ? 'just now' : `${plural(Math.round(ms / size), unit)} ago`;
  return `${u.error === undefined ? 'Checked' : 'Last answer'} ${when}.`;
}
