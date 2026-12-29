// What the UI says about the update check (web/src/updateNotice.ts): a newer release, up to date,
// a failed check and a check that is off are four different things, and a failure is never "up to date".
import { describe, expect, it } from 'vitest';
import type { UpdateStatus } from '../../shared/types';
import { checkedNote, updateAvailable, updateNotice } from '../../web/src/updateNotice';

const on: UpdateStatus = { enabled: true, current: '0.3.1' };

describe('updateNotice', () => {
  it('names the newer release, how far behind this one is, and security fixes', () => {
    expect(updateNotice({ ...on, latest: '0.4.0', behind: 2, security: true, url: 'u', checkedAt: 1 })).toEqual({
      kind: 'available',
      title: 'Crew 0.4.0 is out',
      detail: '2 releases newer than yours, with security fixes.',
    });
    expect(updateNotice({ ...on, latest: '0.3.2', behind: 1, security: false, url: 'u', checkedAt: 1 })).toEqual({
      kind: 'available',
      title: 'Crew 0.3.2 is out',
      detail: '1 release newer than yours.',
    });
    // The list holds the newest 20: more than that cannot be counted.
    // Nor can it be said that none of them fixes security: only the 20 read were looked at for that.
    expect(updateNotice({ ...on, latest: '3.0.0', behind: 20, security: false, checkedAt: 1 }).detail).toBe('20 or more releases newer than yours (only the newest 20 were read for security fixes).');
    expect(updateNotice({ ...on, latest: '3.0.0', behind: 20, security: true, checkedAt: 1 }).detail).toBe('20 or more releases newer than yours, with security fixes.');
    expect(updateNotice({ ...on, latest: '3.0.0', behind: 19, security: false, checkedAt: 1 }).detail).toBe('19 releases newer than yours.');
  });
  it('says up to date only after an answer that says so', () => {
    expect(updateNotice({ ...on, latest: '0.3.1', behind: 0, security: false, checkedAt: 1 })).toEqual({ kind: 'current', title: 'Up to date' });
    // No release at all is still an answer.
    expect(updateNotice({ ...on, behind: 0, security: false, checkedAt: 1 })).toEqual({ kind: 'current', title: 'Up to date' });
  });
  it('says a check is under way before the first answer', () => {
    expect(updateNotice(on)).toEqual({ kind: 'checking', title: 'Checking for a newer version…' });
  });
  it('keeps a failed check apart from an answer', () => {
    expect(updateNotice({ ...on, error: 'HTTP 403' })).toEqual({ kind: 'failed', title: "Couldn't check for a newer version", detail: 'HTTP 403.' });
    // After an earlier "up to date": that is said as old news, not as the state now.
    const stale = updateNotice({ ...on, latest: '0.3.1', behind: 0, security: false, checkedAt: 1, error: 'HTTP 500' });
    expect(stale).toEqual({ kind: 'failed', title: "Couldn't check for a newer version", detail: 'HTTP 500. It was up to date at the last check that answered.' });
    // After an earlier "newer release": that still stands, with the failure next to it.
    const behind = updateNotice({ ...on, latest: '0.4.0', behind: 1, security: true, url: 'u', checkedAt: 1, error: 'HTTP 500' });
    expect(behind).toEqual({ kind: 'available', title: 'Crew 0.4.0 is out', detail: '1 release newer than yours, with security fixes. The latest check failed (HTTP 500).' });
  });
  it('takes an error without words for the failure it is', () => {
    expect(updateNotice({ ...on, error: '' })).toEqual({ kind: 'failed', title: "Couldn't check for a newer version", detail: 'The check failed.' });
    expect(updateNotice({ ...on, latest: '0.3.1', behind: 0, security: false, checkedAt: 1, error: '' }).kind).toBe('failed');
  });
  it('says when the check is off, and when the setting cannot turn it on', () => {
    expect(updateNotice({ enabled: false, current: '0.3.1' })).toEqual({ kind: 'off', title: 'Not checking for newer versions' });
    expect(updateNotice({ enabled: false, locked: true, current: '0.3.1' })).toEqual({
      kind: 'off',
      title: 'Not checking for newer versions',
      detail: 'Turned off where Crew was started (CREW_UPDATE_CHECK=0).',
    });
    expect(updateNotice(null)).toEqual({ kind: 'off', title: 'Not checking for newer versions' });
  });
});

describe('updateAvailable', () => {
  it('is true only for a check that is on and found a newer release', () => {
    expect(updateAvailable({ ...on, latest: '0.4.0', behind: 1, security: false, checkedAt: 1 })).toBe(true);
    expect(updateAvailable({ ...on, latest: '0.4.0', behind: 1, security: false, checkedAt: 1, error: 'HTTP 500' })).toBe(true);
    expect(updateAvailable({ ...on, latest: '0.3.1', behind: 0, security: false, checkedAt: 1 })).toBe(false);
    expect(updateAvailable({ ...on, error: 'HTTP 403' })).toBe(false);
    expect(updateAvailable(on)).toBe(false);
    expect(updateAvailable({ enabled: false, current: '0.3.1' })).toBe(false);
    expect(updateAvailable(null)).toBe(false);
  });
});

describe('checkedNote', () => {
  const now = 1_800_000_000_000;
  const answered = { ...on, latest: '0.3.1', behind: 0, security: false };
  it('says when the last check answered', () => {
    expect(checkedNote({ ...answered, checkedAt: now - 5_000 }, now)).toBe('Checked just now.');
    expect(checkedNote({ ...answered, checkedAt: now - 180_000 }, now)).toBe('Checked 3 minutes ago.');
    // The page's clock is read once a minute: an answer a little newer than it is still "just now".
    expect(checkedNote({ ...answered, checkedAt: now + 30_000 }, now)).toBe('Checked just now.');
  });
  it("calls it the last answer once a check has failed since: the time is not the failed check's", () => {
    expect(checkedNote({ ...answered, checkedAt: now - 3 * 3_600_000, error: 'HTTP 500' }, now)).toBe('Last answer 3 hours ago.');
  });
  it('gives no time for an answer dated ahead of the clock, or without one, or when off', () => {
    expect(checkedNote({ ...answered, checkedAt: now + 3_600_000 }, now)).toBe('');
    expect(checkedNote({ ...on, error: 'HTTP 403' }, now)).toBe('');
    expect(checkedNote({ enabled: false, current: '0.3.1' }, now)).toBe('');
    expect(checkedNote(null, now)).toBe('');
  });
});
