import { describe, expect, it } from 'vitest';
import { devServerGate } from '../../server/devServerGate';
import type { JobHost } from '../../server/jobs/tools';

// A bot starting or restarting the dev server runs the project's code, which it may just have
// edited: its commands' gate decides, as for run_tests (server/devServerGate).

const host = (level: string, gate: (c: string) => string | null = () => null) => {
  const asked: string[] = [];
  const gateCommand = async (c: string) => {
    asked.push(c);
    return gate(c);
  };
  const h = { level: () => level, gateCommand } as unknown as JobHost;
  return { h, asked };
};

describe("a bot's dev server start", () => {
  it('passes the gate a Bash call of the dev command would, and is refused what it refuses', async () => {
    const ok = host('auto');
    expect(await devServerGate(ok.h, 'npm run dev')).toBeNull();
    expect(ok.asked).toEqual(['npm run dev']);
    const no = host('ask', () => 'The user declined.');
    expect(await devServerGate(no.h, 'npm run dev')).toMatch(/declined/);
  });

  it('is refused a read-only bot, and one outside its own turn (a sub-task), without asking anyone', async () => {
    const ro = host('plan');
    expect(await devServerGate(ro.h, 'npm run dev')).toMatch(/read-only/);
    expect(ro.asked).toEqual([]);
    expect(await devServerGate(undefined, 'npm run dev')).toMatch(/ask the user/i);
  });

  it('asks nothing for a static site, which runs no project code', async () => {
    const s = host('auto');
    expect(await devServerGate(s.h, null)).toBeNull();
    expect(s.asked).toEqual([]);
  });
});
