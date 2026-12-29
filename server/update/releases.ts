// The update check's pure parts and its one request: the project's release list on GitHub, read as
// untrusted data. Only versions, a count and one yes/no come out of an answer, the link to a release
// is built here from its version, and a failure says one of a few fixed sentences (UpdateError, at
// most with the HTTP status number): nothing the other side wrote reaches the UI.

import { UPDATE_RELEASES_LISTED } from '../../shared/defaults';
import { upstream } from '../gateway/upstream';

const REPO = '721AndrewWang/VibeCrew';
export const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=${UPDATE_RELEASES_LISTED}`;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/**
 * The most a release list is read to. Each release carries its notes, which GitHub caps at 125,000
 * characters; on the wire that is up to four bytes a character, more where JSON escapes them. This
 * leaves room for a full list of long ones, so that notes growing don't make every check fail from
 * then on, and still bounds what a wrong answer can make Crew hold. (Three releases today: 58 KB.)
 */
const MAX_BODY = 16 * 1024 * 1024;
const MAX_REDIRECTS = 2;

/** Why a check failed, in words of Crew's own: the only error text the UI is given. */
export class UpdateError extends Error {}

export type Version = [number, number, number];

const read = (re: RegExp, text: unknown): Version | null => {
  const m = typeof text === 'string' ? re.exec(text) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

/** "0.3.1" or "v0.3.1", nothing else (no pre-release or build suffix). */
export function parseVersion(text: unknown): Version | null {
  return read(/^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/, text);
}

/** A release's tag: the release workflow runs on `v*` tags only, and releaseUrl counts on the v. */
const parseTag = (tag: unknown) => read(/^v(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/, tag);
/** A version as Crew writes it itself: digits only. */
const parsePlain = (text: unknown) => read(/^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/, text);

const cmp = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Of two versions parseVersion takes. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) throw new Error(`not a version: ${x ? b : a}`);
  return cmp(x, y);
}

export function releaseUrl(version: string): string {
  return `https://github.com/${REPO}/releases/tag/v${version}`;
}

export interface Found {
  /** The newest release in the list; null when it holds none. */
  latest: string | null;
  /** Releases newer than the running version. */
  behind: number;
  /** One of those lists security fixes. */
  security: boolean;
}

/** Release notes are the CHANGELOG's section for the version (desktop/release-notes.mjs): its Security heading. */
const SECURITY = /^#{2,4}[ \t]+Security[ \t]*\r?$/m;

/** Reads GitHub's release list against the running version. Drafts, prereleases and tags that are not `vX.Y.Z` don't count. */
export function readReleases(json: unknown, current: string): Found {
  if (!Array.isArray(json)) throw new UpdateError('the answer is not a list of releases');
  const cur = parseVersion(current);
  if (!cur) throw new UpdateError("can't read this version of Crew");
  let latest: Version | null = null;
  let behind = 0;
  let security = false;
  for (const r of json as unknown[]) {
    if (!r || typeof r !== 'object') continue;
    const { tag_name, draft, prerelease, body } = r as Record<string, unknown>;
    const v = draft || prerelease ? null : parseTag(tag_name);
    if (!v) continue;
    if (!latest || cmp(v, latest) > 0) latest = v;
    if (cmp(v, cur) <= 0) continue;
    behind++;
    if (typeof body === 'string' && SECURITY.test(body)) security = true;
  }
  return { latest: latest ? latest.join('.') : null, behind, security };
}

/** An answer as it is kept between starts. */
export interface Saved extends Found {
  checkedAt: number;
  /** The version that was running: the count is against it. */
  for: string;
  /** A check has failed since this answer: kept with it, so that a restart does not turn the failure back into the answer. */
  failedSince?: true;
}

/**
 * The saved answer from its file's text, or null. The file is only a cache and is checked as hard as
 * the network's answer: every field's shape, and that they can all be true at once (a count ahead
 * needs a newer latest, security fixes need a count, the date is not in the future).
 */
export function readSaved(text: string, now: number): Saved | null {
  let s: Record<string, unknown>;
  try {
    s = JSON.parse(text);
  } catch {
    return null;
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const { checkedAt, latest, behind, security } = s;
  const cur = parsePlain(s.for);
  if (!cur || typeof checkedAt !== 'number' || !Number.isFinite(checkedAt) || checkedAt <= 0 || checkedAt > now) return null;
  if (typeof behind !== 'number' || !Number.isInteger(behind) || behind < 0 || typeof security !== 'boolean') return null;
  const newest = latest === null ? null : parsePlain(latest);
  if (latest !== null && !newest) return null;
  const ahead = !!newest && cmp(newest, cur) > 0;
  if (ahead !== behind > 0 || (security && !behind)) return null;
  if (s.failedSince !== undefined && typeof s.failedSince !== 'boolean') return null;
  return { checkedAt, for: s.for as string, latest: latest as string | null, behind, security, ...(s.failedSince ? { failedSince: true as const } : {}) };
}

/**
 * Milliseconds until the saved answer is a day old and the next check is due: 0 without an answer
 * for this version, and for one dated in the future (the clock was set back since), which is not trusted.
 */
export function answerDueIn(last: { checkedAt: number; for: string } | null, now: number, current: string): number {
  return last && last.for === current && last.checkedAt <= now ? Math.max(0, DAY_MS - (now - last.checkedAt)) : 0;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function checked(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UpdateError('the address of the release list is not a URL');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new UpdateError('the update check asks over https only');
  return u;
}

async function exchange(first: URL, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  let target = first;
  for (let hop = 0; ; hop++) {
    const res = await upstream({
      url: target.href,
      method: 'GET',
      // No version and no name: the request says only that some Crew asked.
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'Crew', 'x-github-api-version': '2022-11-28' },
      body: Buffer.alloc(0),
      signal,
      // Past the deadline in fetchReleases, which is the one that speaks.
      headersTimeoutMs: timeoutMs + 1000,
    });
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.destroy();
      if (hop >= MAX_REDIRECTS) throw new UpdateError('too many redirects');
      let next: URL;
      try {
        next = new URL(res.headers.location, target);
      } catch {
        throw new UpdateError('a redirect could not be read');
      }
      // A renamed repository redirects within the site; anywhere else is not GitHub's answer.
      if (checked(next.href).origin !== target.origin) throw new UpdateError('a redirect to another site was refused');
      target = next;
      continue;
    }
    if (status !== 200) {
      res.destroy();
      throw new UpdateError(`HTTP ${status}`);
    }
    // A body cut short, or one the deadline ends, throws out of the loop.
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.destroy();
        throw new UpdateError('the answer is too large for a release list');
      }
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new UpdateError('the answer is not JSON');
    }
  }
}

/**
 * The release list as parsed JSON, through the proxy in HTTPS_PROXY when one is set. Fails (never an
 * empty list) on any status but 200, a body cut short, too large or not JSON, and a redirect that
 * leaves the site. It always ends within `timeoutMs`, whatever the connection does: the deadline is
 * this function's own, since a proxy's tunnel that opens and then stalls is out of the request's
 * reach (gateway/upstream.ts) and would otherwise leave the check waiting for good.
 * Every failure is an UpdateError; what went wrong underneath is its `cause`, for the log only.
 */
export async function fetchReleases(url: string, opts: { timeoutMs?: number } = {}): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const target = checked(url);
  const abort = new AbortController();
  let deadline: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => {
      reject(new UpdateError('no answer in time'));
      abort.abort();
    }, timeoutMs);
  });
  const answer = exchange(target, abort.signal, timeoutMs).catch((e: unknown) => {
    if (e instanceof UpdateError) throw e;
    throw new UpdateError(abort.signal.aborted ? 'no answer in time' : "couldn't reach the release list", { cause: e });
  });
  // Past the deadline nobody waits for it any more: its late failure is not an unhandled one.
  answer.catch(() => {});
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(deadline);
  }
}
