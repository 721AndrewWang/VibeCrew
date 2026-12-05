// A launch that fails after Crew's egress proxy started closes the proxy: it must not stay
// listening (with its socket folder) until Crew restarts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const closed: string[] = [];
vi.mock('../../server/egress', async (orig) => ({
  ...(await orig<typeof import('../../server/egress')>()),
  startEgressProxy: async ({ socketPath }: { socketPath: string }) => ({ socketPath, connections: () => 0, close: async () => void closed.push(socketPath) }),
}));

const { codexLaunch } = await import('../../server/engines/codex/launch');

describe("Codex's launch", () => {
  it('closes the egress proxy when it fails after starting it', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cx-leak-'));
    // Codex's home can't be made: a file is in the way.
    fs.writeFileSync(path.join(stateDir, '.codex'), 'not a folder');
    await expect(codexLaunch({ project: stateDir, stateDir, bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', codex: '/usr/local/bin/codex' })).rejects.toThrow();
    expect(closed).toHaveLength(1);
  });
});
