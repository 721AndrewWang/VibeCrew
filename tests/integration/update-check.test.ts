// The update check end to end (server/update): a real server asks a stand-in for GitHub's release
// list. A test server asks nobody unless the test says so, and a failed check never reads as
// "up to date".
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type CrewServer, startServer, tempDir, waitFor } from '../helpers/server';

interface Releases {
  url: string;
  hits: number;
  /** What the next request gets. */
  answer: { status: number; body: unknown };
  /** While set, requests are taken and left unanswered. */
  silent: boolean;
  close(): Promise<void>;
}

async function startReleases(): Promise<Releases> {
  const state = { hits: 0, silent: false, answer: { status: 200, body: [] as unknown } };
  const server = http.createServer((_req, res) => {
    state.hits++;
    if (state.silent) return;
    res.writeHead(state.answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(state.answer.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}/repos/x/y/releases`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  });
}

const rel = (tag: string, body = '') => ({ tag_name: tag, draft: false, prerelease: false, body });
const NEWER = [rel('v99.0.0', '### Fixed\n\n- A thing.'), rel('v98.0.0', '### Security\n\n- A hole closed.'), rel('v0.0.1')];

describe('the update check', () => {
  let crew: CrewServer | undefined;
  let releases: Releases | undefined;
  const update = async () => (await crew!.api('GET', '/bootstrap')).update;
  const on = () => ({ CREW_UPDATE_CHECK: '1', CREW_UPDATE_URL: releases!.url });

  afterEach(async () => {
    await crew?.stop();
    await releases?.close();
    crew = releases = undefined;
  });

  it('asks nobody in a test server, and the switch cannot turn that on', async () => {
    // A stand-in it could reach, to count that it is not asked.
    releases = await startReleases();
    releases.answer.body = NEWER;
    crew = await startServer({ env: { CREW_UPDATE_URL: releases.url } });
    const b = await crew.api('GET', '/bootstrap');
    expect(b.update).toEqual({ enabled: false, locked: true, current: b.version });
    expect(b.settings.updateCheck).toBe(true);
    await crew.api('PATCH', '/settings', { updateCheck: false });
    await crew.api('PATCH', '/settings', { updateCheck: true });
    expect((await crew.api('POST', '/update/check')).update).toEqual({ enabled: false, locked: true, current: b.version });
    expect(releases.hits).toBe(0);
  });

  it('finds the newer releases at startup and says whether they fix security', async () => {
    releases = await startReleases();
    releases.answer.body = NEWER;
    crew = await startServer({ env: on() });
    const u = await waitFor(async () => ((await update()).latest ? update() : null));
    expect(u).toMatchObject({ enabled: true, latest: '99.0.0', behind: 2, security: true, url: 'https://github.com/721AndrewWang/VibeCrew/releases/tag/v99.0.0' });
    expect(u.error).toBeUndefined();
    expect(u.locked).toBeUndefined();
    expect(Math.abs(Date.now() - u.checkedAt)).toBeLessThan(60_000);
    expect(releases.hits).toBe(1);
  });

  it('says up to date only when the list says so', async () => {
    releases = await startReleases();
    crew = await startServer({ env: { CREW_UPDATE_CHECK: '1', CREW_UPDATE_URL: releases.url } });
    // No release at all: nothing is newer, and there is no latest to name.
    let u = await waitFor(async () => ((await update()).checkedAt ? update() : null));
    expect(u).toMatchObject({ enabled: true, behind: 0, security: false });
    expect(u.latest).toBeUndefined();
    releases.answer.body = [rel(`v${u.current}`, '### Security\n\n- In this version already.'), rel('v0.0.1')];
    u = (await crew.api('POST', '/update/check')).update;
    expect(u).toMatchObject({ latest: u.current, behind: 0, security: false });
    expect(u.url).toBeUndefined();
  });

  it('keeps the answer for a day across restarts instead of asking again', async () => {
    releases = await startReleases();
    releases.answer.body = NEWER;
    const dir = tempDir('crew-update');
    crew = await startServer({ dir, env: on() });
    await waitFor(async () => (await update()).latest);
    await crew.stop();
    crew = await startServer({ dir, env: on() });
    // From the saved answer, before any request could have come back.
    expect(await update()).toMatchObject({ latest: '99.0.0', behind: 2, security: true });
    // A check that is due is sent as the server starts: this waits out one that should not be.
    await new Promise((r) => setTimeout(r, 1500));
    expect(releases.hits).toBe(1);
    // Asking for a check is still answered by a new request.
    releases.answer.body = [rel('v100.0.0'), ...NEWER];
    expect((await crew.api('POST', '/update/check')).update).toMatchObject({ latest: '100.0.0', behind: 3 });
    expect(releases.hits).toBe(2);
  });

  it('asks again after being killed in the middle of a check, with nothing saved from it', async () => {
    releases = await startReleases();
    releases.answer.body = NEWER;
    releases.silent = true;
    const dir = tempDir('crew-update');
    crew = await startServer({ dir, env: on() });
    await waitFor(() => releases!.hits === 1);
    expect(await update()).toEqual({ enabled: true, current: (await crew.api('GET', '/bootstrap')).version });
    await crew.kill();
    releases.silent = false;
    crew = await startServer({ dir, env: on() });
    expect(await waitFor(async () => ((await update()).latest ? update() : null))).toMatchObject({ latest: '99.0.0', behind: 2 });
    expect(releases.hits).toBe(2);
  });

  it('never reads a failed check as up to date, and keeps what it knew', async () => {
    releases = await startReleases();
    releases.answer = { status: 403, body: { message: 'API rate limit exceeded' } };
    crew = await startServer({ env: on() });
    let u = await waitFor(async () => ((await update()).error ? update() : null));
    expect(u.error).toMatch(/403/);
    expect(u).not.toHaveProperty('latest');
    expect(u).not.toHaveProperty('behind');
    expect(u).not.toHaveProperty('checkedAt');

    // A list that is no list (an error object with 200) fails the same way.
    releases.answer = { status: 200, body: { message: 'weird' } };
    u = (await crew.api('POST', '/update/check')).update;
    expect(u.error).toBeTruthy();
    expect(u).not.toHaveProperty('latest');

    releases.answer = { status: 200, body: NEWER };
    u = (await crew.api('POST', '/update/check')).update;
    expect(u).toMatchObject({ latest: '99.0.0', behind: 2 });
    expect(u.error).toBeUndefined();
    const known = u.checkedAt;

    // Failing after an answer: the answer stays, dated, next to the error.
    releases.answer = { status: 500, body: {} };
    u = (await crew.api('POST', '/update/check')).update;
    expect(u).toMatchObject({ latest: '99.0.0', behind: 2, checkedAt: known });
    expect(u.error).toMatch(/500/);
  });

  it('stops asking when turned off in Settings, and picks up where it was when turned on again', async () => {
    releases = await startReleases();
    releases.answer.body = NEWER;
    crew = await startServer({ env: on() });
    await waitFor(async () => (await update()).latest);
    const saved = await crew.api('PATCH', '/settings', { updateCheck: false });
    expect(saved.settings.updateCheck).toBe(false);
    const b = await crew.api('GET', '/bootstrap');
    expect(b.update).toEqual({ enabled: false, current: b.version });
    expect((await crew.api('POST', '/update/check')).update).toEqual({ enabled: false, current: b.version });
    expect(releases.hits).toBe(1);

    // Today's answer is still good: it is shown again without another request.
    await crew.api('PATCH', '/settings', { updateCheck: true });
    expect(await update()).toMatchObject({ enabled: true, latest: '99.0.0', behind: 2 });
    expect((await crew.api('POST', '/update/check')).update).toMatchObject({ enabled: true, latest: '99.0.0' });
    expect(releases.hits).toBe(2);
  });
});
