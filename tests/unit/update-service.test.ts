// The update check's schedule and state (server/update/index.ts), on a fake clock with the request
// stubbed: when it asks, what it reports after a failure, and that every failure reads as one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-update-unit-'));
const file = path.join(dir, 'update.json');
const state = { on: true, version: '1.0.0' };
const events: { t: string; update?: unknown }[] = [];
const fetchMock = vi.fn<(url: string) => Promise<unknown>>();

vi.mock('../../server/config', () => ({
  get APP_VERSION() {
    return state.version;
  },
  DATA: { update: file },
}));
vi.mock('../../server/store', () => ({ settings: { get: () => ({ updateCheck: state.on }) } }));
vi.mock('../../server/bus', () => ({ bus: { emit: (e: { t: string }) => events.push(e) } }));
vi.mock('../../server/log', () => ({ logger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../server/update/releases', async (original) => ({ ...(await original<typeof import('../../server/update/releases')>()), fetchReleases: (url: string) => fetchMock(url) }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const rel = (tag: string, body = '') => ({ tag_name: tag, draft: false, prerelease: false, body });
const NEWER = [rel('v2.0.0', '### Security\n\n- A hole closed.'), rel('v1.0.0')];

type Service = typeof import('../../server/update');
/** A fresh copy of the service (its state is the module's), as a server start would have it. */
async function start(): Promise<Service> {
  vi.resetModules();
  const service = await import('../../server/update');
  service.startUpdateCheck();
  return service;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2027-01-10T12:00:00Z'));
  fs.rmSync(file, { force: true });
  state.on = true;
  state.version = '1.0.0';
  events.length = 0;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(NEWER);
  delete process.env.CREW_UPDATE_CHECK;
  delete process.env.CREW_UPDATE_URL;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('what a failed check reports', () => {
  it('is a failure even when the error has no words of its own', async () => {
    // Node's AggregateError (every address of a name refused) has an empty message.
    fetchMock.mockRejectedValue(new AggregateError([new Error('x')], ''));
    const s = await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(s.updateStatus().error).toBeTruthy();
    expect(s.updateStatus()).not.toHaveProperty('behind');
  });
  it('stays a failure after an earlier answer said up to date', async () => {
    fetchMock.mockResolvedValueOnce([rel('v1.0.0')]);
    const s = await start();
    await pass(0);
    expect(s.updateStatus()).toMatchObject({ behind: 0, latest: '1.0.0' });
    expect(s.updateStatus().error).toBeUndefined();
    fetchMock.mockRejectedValue(new AggregateError([], ''));
    const after = await s.checkNow();
    expect(after).toMatchObject({ behind: 0, latest: '1.0.0' });
    expect(after.error).toBeTruthy();
  });
  it('never passes on the words of an error it did not expect', async () => {
    fetchMock.mockRejectedValue(new Error("Hostname/IP does not match certificate's altnames: <b>click here</b>"));
    const s = await start();
    await pass(0);
    expect(s.updateStatus().error).toBe('the check failed');
  });
  it('tells the UI after every check, failed or not', async () => {
    const s = await start();
    await pass(0);
    expect(events).toEqual([{ t: 'update', update: s.updateStatus() }]);
    fetchMock.mockRejectedValue(new Error('x'));
    await s.checkNow();
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ t: 'update', update: s.updateStatus() });
  });
});

describe('a failure and a restart', () => {
  it('is still a failure after a restart, and is tried again at once', async () => {
    fetchMock.mockResolvedValueOnce([rel('v1.0.0')]);
    const s = await start();
    await pass(0);
    fetchMock.mockRejectedValue(new Error('x'));
    await s.checkNow();
    expect(s.updateStatus()).toMatchObject({ behind: 0 });
    expect(s.updateStatus().error).toBeTruthy();
    // Six hours later Crew is started again: the morning's "up to date" is not the whole story.
    vi.setSystemTime(Date.now() + 6 * HOUR);
    fetchMock.mockClear();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const again = await start();
    expect(again.updateStatus()).toMatchObject({ behind: 0, latest: '1.0.0' });
    expect(again.updateStatus().error).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('is over, also after a restart, once a check has answered', async () => {
    fetchMock.mockResolvedValueOnce([rel('v1.0.0')]);
    const s = await start();
    await pass(0);
    fetchMock.mockRejectedValueOnce(new Error('x'));
    await s.checkNow();
    fetchMock.mockResolvedValue(NEWER);
    await s.checkNow();
    fetchMock.mockClear();
    const again = await start();
    await pass(0);
    expect(again.updateStatus().error).toBeUndefined();
    expect(again.updateStatus()).toMatchObject({ latest: '2.0.0', behind: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a version of Crew that is not x.y.z', () => {
  it('asks nobody: there is nothing to compare an answer with', async () => {
    state.version = '1.1.0-rc.1';
    const s = await start();
    await pass(3 * DAY);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await s.checkNow()).toEqual({ enabled: true, current: '1.1.0-rc.1', error: "can't read this version of Crew" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('when it asks', () => {
  it('asks at start, then a day after each answer', async () => {
    const s = await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(s.updateStatus()).toMatchObject({ latest: '2.0.0', behind: 1, security: true });
    await pass(DAY - 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pass(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await pass(DAY);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('does not ask again at a restart within the day, and does after it', async () => {
    await start();
    await pass(0);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    const again = await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(again.updateStatus()).toMatchObject({ latest: '2.0.0', behind: 1 });
    vi.setSystemTime(Date.now() + DAY);
    await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('counts the time the computer slept: timers stand still then, the clock does not', async () => {
    await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Asleep for 25 hours: no timer time passes. Awake again, the next look at the clock is at most an hour off.
    vi.setSystemTime(Date.now() + 25 * HOUR);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('counts sleep whenever it comes, not only before the first look', async () => {
    await start();
    await pass(0);
    // Awake for three hours first: the hourly looks have come and gone.
    await pass(3 * HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 22 * HOUR);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('keeps one timer through off and on: turning it on asks at once, and then not again within the hour', async () => {
    fetchMock.mockRejectedValue(new Error('x'));
    const s = await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pass(HOUR / 2);
    state.on = false;
    s.syncUpdateCheck();
    state.on = true;
    s.syncUpdateCheck();
    await pass(0);
    // Turned on with a failure standing: asked at once. The timer from before the switch is gone, so
    // nothing fires at the hour it was set for.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await pass(HOUR - 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await pass(1000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await pass(HOUR - 1000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('tries again every hour after a failure, and returns to a day after an answer', async () => {
    fetchMock.mockRejectedValue(new Error('x'));
    await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pass(HOUR - 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pass(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockResolvedValue(NEWER);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await pass(DAY - 1000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await pass(1000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
  it('retries within the hour whatever the clock did around the failure', async () => {
    // The clock is ten days ahead when the first check fails (before the time is synced), then set right.
    const real = Date.now();
    vi.setSystemTime(real + 10 * DAY);
    fetchMock.mockRejectedValue(new Error('x'));
    const s = await start();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(real);
    fetchMock.mockResolvedValue(NEWER);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(s.updateStatus()).toMatchObject({ latest: '2.0.0', behind: 1 });
    expect(s.updateStatus().error).toBeUndefined();
  });
  it('retries within the hour after a failed Check now, however many times it was clicked', async () => {
    fetchMock.mockResolvedValueOnce([rel('v1.0.0')]);
    const s = await start();
    await pass(0);
    expect(s.updateStatus()).toMatchObject({ behind: 0 });
    // Today's answer is fresh; four clicks on Check now fail.
    fetchMock.mockRejectedValue(new Error('x'));
    for (let i = 0; i < 4; i++) await s.checkNow();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(s.updateStatus().error).toBeTruthy();
    fetchMock.mockResolvedValue(NEWER);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(s.updateStatus().error).toBeUndefined();
    expect(s.updateStatus()).toMatchObject({ latest: '2.0.0', behind: 1 });
  });
  it('sends one request at a time, whoever asks', async () => {
    let answer: (v: unknown) => void = () => {};
    fetchMock.mockImplementation(() => new Promise((r) => (answer = r)));
    const s = await start();
    await pass(0);
    const [a, b] = [s.checkNow(), s.checkNow()];
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer(NEWER);
    expect(await a).toEqual(await b);
    expect((await a).latest).toBe('2.0.0');
  });
});

describe('turned off', () => {
  it('drops the check that was due and asks nobody, also when asked to check', async () => {
    const s = await start();
    await pass(0);
    state.on = false;
    s.syncUpdateCheck();
    expect(s.updateStatus()).toEqual({ enabled: false, current: '1.0.0' });
    await pass(3 * DAY);
    expect(await s.checkNow()).toEqual({ enabled: false, current: '1.0.0' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // On again after the answer's day is over: asks at once.
    state.on = true;
    s.syncUpdateCheck();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('turned on again after a failure, asks at once and stays failed until that answers', async () => {
    // With no answer yet, and with an earlier "up to date" that a failure has since put in doubt.
    for (const first of [null, [rel('v1.0.0')]]) {
      fetchMock.mockReset();
      fs.rmSync(file, { force: true });
      if (first) fetchMock.mockResolvedValueOnce(first);
      fetchMock.mockRejectedValue(new Error('x'));
      const s = await start();
      await pass(0);
      if (first) await s.checkNow();
      expect(s.updateStatus().error).toBeTruthy();
      const asked = fetchMock.mock.calls.length;
      state.on = false;
      s.syncUpdateCheck();
      state.on = true;
      let answer: (v: unknown) => void = () => {};
      fetchMock.mockImplementation(() => new Promise((r) => (answer = r)));
      s.syncUpdateCheck();
      // On, and not yet answered: still the failure it was, never "up to date".
      expect(s.updateStatus().error).toBeTruthy();
      await pass(0);
      expect(fetchMock).toHaveBeenCalledTimes(asked + 1);
      expect(s.updateStatus().error).toBeTruthy();
      answer(NEWER);
      await pass(0);
      expect(s.updateStatus().error).toBeUndefined();
      expect(s.updateStatus()).toMatchObject({ latest: '2.0.0', behind: 1 });
    }
  });
  it('is off for good where Crew was started with CREW_UPDATE_CHECK=0, false, off or no', async () => {
    for (const value of ['0', 'false', 'off', 'no', 'OFF']) {
      process.env.CREW_UPDATE_CHECK = value;
      const s = await start();
      await pass(2 * DAY);
      expect(s.updateStatus(), value).toEqual({ enabled: false, locked: true, current: '1.0.0' });
      expect(await s.checkNow(), value).toEqual({ enabled: false, locked: true, current: '1.0.0' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    process.env.CREW_UPDATE_CHECK = '1';
    const s = await start();
    await pass(0);
    expect(s.updateStatus().enabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('the saved answer', () => {
  it('is not used when it is damaged or says things that cannot all be true: Crew asks instead', async () => {
    const now = Date.now();
    const good = { latest: '2.0.0', behind: 1, security: true, checkedAt: now - HOUR, for: '1.0.0' };
    const bad: unknown[] = [
      '{"latest":',
      [],
      { ...good, latest: null },
      { ...good, latest: 'v2.0.0' },
      { ...good, latest: '0.9.0' },
      { ...good, behind: 0 },
      { ...good, behind: 0, latest: '1.0.0', security: true },
      { ...good, behind: -1 },
      { ...good, behind: 1.5 },
      { ...good, checkedAt: now + 365 * DAY },
      { ...good, checkedAt: 'yesterday' },
      { ...good, for: 'dev' },
    ];
    // The request is left unanswered, to see what is known from the file alone.
    fetchMock.mockImplementation(() => new Promise(() => {}));
    for (const [i, content] of bad.entries()) {
      fetchMock.mockClear();
      fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
      const s = await start();
      expect(s.updateStatus(), `#${i} before the check`).toEqual({ enabled: true, current: '1.0.0' });
      await pass(0);
      expect(fetchMock, `#${i}`).toHaveBeenCalledTimes(1);
    }
    // The good one is used as it is.
    fetchMock.mockClear();
    fs.writeFileSync(file, JSON.stringify(good));
    const s = await start();
    await pass(0);
    expect(s.updateStatus()).toEqual({
      enabled: true,
      current: '1.0.0',
      latest: '2.0.0',
      behind: 1,
      security: true,
      url: 'https://github.com/721AndrewWang/VibeCrew/releases/tag/v2.0.0',
      checkedAt: now - HOUR,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('says nothing about a version it was not made for', async () => {
    fs.writeFileSync(file, JSON.stringify({ latest: '0.9.0', behind: 0, security: false, checkedAt: Date.now() - HOUR, for: '0.9.0' }));
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const s = await start();
    expect(s.updateStatus()).toEqual({ enabled: true, current: '1.0.0' });
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
