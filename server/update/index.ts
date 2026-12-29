// The update check: once a day Crew asks GitHub for the project's releases and tells the UI when
// this version is behind, and whether a newer one fixes security. It only tells: nothing is
// downloaded or installed. Off with Settings → About, or for good with CREW_UPDATE_CHECK=0.
//
// A failure is a state of its own (`failed`), never the absence of an answer: the UI shows it next
// to what was last known, and cannot read it as "up to date". The last answer is saved, so
// restarts don't ask again within its day; that a check has failed since is saved with it, so a
// restart does not turn the failure back into the answer.
//
// When it asks: at start (and when turned on) if a check is due, which is when the last one failed
// or the answer is a day old; after every check, an hour later at the earliest. So a failure is
// tried again hourly, whoever started the check that failed and whatever the clock did meanwhile:
// there is no count and no time of failures to go wrong.

import fs from 'node:fs';
import type { UpdateStatus } from '../../shared/types';
import { bus } from '../bus';
import { APP_VERSION, DATA } from '../config';
import { replaceFile } from '../dataFiles';
import { logger } from '../log';
import { settings } from '../store';
import { answerDueIn, fetchReleases, HOUR_MS, parseVersion, RELEASES_API, readReleases, readSaved, releaseUrl, type Saved, UpdateError } from './releases';

const log = logger('update');

/** Off whatever the setting says: test servers, and installs whose packager updates them. */
const LOCKED = /^(0|false|off|no)$/i.test((process.env.CREW_UPDATE_CHECK || '').trim());
/** Another address with the same answer (the tests' stand-in). */
const source = () => process.env.CREW_UPDATE_URL || RELEASES_API;
/**
 * How often the timer looks at the clock, and how long after a check the next one may come. Timers
 * stand still while the computer sleeps and the day is the wall clock's, so a laptop that sleeps at
 * night still checks daily.
 */
const LOOK_MS = HOUR_MS;

let saved: Saved | null = null;
/** Why the latest check failed; null once one has answered. */
let failed: string | null = null;
let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

const enabled = () => !LOCKED && settings.get().updateCheck !== false;
const answerDue = () => answerDueIn(saved, Date.now(), APP_VERSION);
const due = () => failed !== null || answerDue() <= 0;

export function updateStatus(): UpdateStatus {
  if (!enabled()) return { enabled: false, ...(LOCKED ? { locked: true } : {}), current: APP_VERSION };
  const out: UpdateStatus = { enabled: true, current: APP_VERSION };
  // An answer counted against another version says nothing about this one.
  if (saved && saved.for === APP_VERSION) {
    if (saved.latest) out.latest = saved.latest;
    out.behind = saved.behind;
    out.security = saved.security;
    if (saved.behind > 0 && saved.latest) out.url = releaseUrl(saved.latest);
    out.checkedAt = saved.checkedAt;
  }
  if (failed !== null) out.error = failed;
  return out;
}

/** Keeps the answer, with whether a check has failed since, for the next start. */
function save() {
  if (!saved) return;
  try {
    replaceFile(DATA.update, JSON.stringify(failed === null ? saved : { ...saved, failedSince: true }));
  } catch (e) {
    log.warn("couldn't save the answer:", (e as Error).message);
  }
}

async function check(): Promise<void> {
  try {
    // A build whose version is not x.y.z has nothing to compare an answer with: GitHub is not asked.
    if (!parseVersion(APP_VERSION)) throw new UpdateError("can't read this version of Crew");
    const found = readReleases(await fetchReleases(source()), APP_VERSION);
    saved = { ...found, checkedAt: Date.now(), for: APP_VERSION };
    failed = null;
  } catch (e) {
    // Only Crew's own sentences go to the UI; what an unexpected error says stays in the log.
    failed = (e instanceof UpdateError && e.message) || 'the check failed';
    const cause = e instanceof UpdateError ? e.cause : e;
    log.info(`check failed: ${failed}`, ...(cause ? [String((cause as Error).message || cause)] : []));
  }
  save();
}

function arm(delay: number) {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!enabled()) return;
  timer = setTimeout(look, delay);
  timer.unref();
}

/** The timer's turn: checks when one is due by the clock, and otherwise looks again within the hour. */
function look() {
  timer = null;
  if (!enabled()) return;
  if (due()) void checkNow();
  else arm(Math.min(LOOK_MS, answerDue()));
}

/**
 * Asks now (one request at a time) and resolves with what is known then. Off: asks nobody; a request
 * already on its way when the check is turned off is left to end, and its answer is kept for when
 * the check is on again.
 */
export function checkNow(): Promise<UpdateStatus> {
  if (!enabled()) return Promise.resolve(updateStatus());
  running ??= check().finally(() => {
    running = null;
    // Never sooner, also after a failure and after an answer the clock makes look old: no check can follow another at once.
    arm(LOOK_MS);
    bus.emit({ t: 'update', update: updateStatus() });
  });
  return running.then(updateStatus);
}

/** At startup: takes up the saved answer and checks when one is due. */
export function startUpdateCheck() {
  try {
    saved = readSaved(fs.readFileSync(DATA.update, 'utf8'), Date.now());
  } catch {
    saved = null;
  }
  // A failure from before the restart is still one: the check it calls for is sent by look().
  if (saved?.failedSince && saved.for === APP_VERSION) failed = 'the check failed';
  look();
}

/**
 * After the setting changed. A failure stays one until a check answers: turned on, that check is sent
 * at once, unless a request from before is still running (its result counts, and sets the next look).
 */
export function syncUpdateCheck() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!running) look();
  bus.emit({ t: 'update', update: updateStatus() });
}
