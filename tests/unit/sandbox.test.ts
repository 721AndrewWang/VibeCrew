import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALWAYS_ALLOWED,
  BWRAP_DIRS,
  cleanDomains,
  findTrustedBin,
  linkTrustedBins,
  type ProbeExec,
  probeSandbox,
  sandboxEnv,
  sandboxOptions,
  sandboxStatus,
  withTrustedPath,
} from '../../server/sandbox';

describe('cleanDomains', () => {
  it('keeps hosts, wildcards, IPs and ports; reduces URLs to their host', () => {
    expect(cleanDomains(['Registry.NPMJS.org', '*.githubusercontent.com', '10.0.0.5:8080', '[::1]', 'https://api.example.com/v1/x', ' pypi.org '])).toEqual([
      'registry.npmjs.org',
      '*.githubusercontent.com',
      '10.0.0.5:8080',
      '[::1]',
      'api.example.com',
      'pypi.org',
    ]);
  });
  it('drops what the sandbox would not accept, comments, duplicates and non-strings', () => {
    expect(cleanDomains(['# comment', '', 'example.*', 'a b', 'ssh prod-server', 42, 'pypi.org', 'pypi.org', '*'])).toEqual(['pypi.org']);
    expect(cleanDomains('pypi.org')).toEqual([]);
  });
});

describe('sandboxOptions', () => {
  it('is off when disabled', () => {
    expect(sandboxOptions(false, ['pypi.org'])).toBeUndefined();
  });
  it('confines the bot: no escape hatch, no auto-allow, this machine plus the lists', () => {
    const o = sandboxOptions(true, ['pypi.org', 'https://api.example.com/'], ['10.0.0.5:8080', 'pypi.org']);
    if (!sandboxStatus().available) {
      expect(o).toBeUndefined();
      return;
    }
    expect(o).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false });
    expect(o!.network.allowedDomains).toEqual([...ALWAYS_ALLOWED, 'pypi.org', 'api.example.com', '10.0.0.5:8080']);
  });
});

describe('probeSandbox', () => {
  /** A machine where `bins` are installed in the system's folders (or `which` finds `unshare`), and `fails(args)` says which bwrap runs fail. */
  const machine =
    (bins: string[], fails: (args: string[]) => boolean = () => false): ProbeExec =>
    (file, args) => {
      if (file === 'which' && !bins.includes(args[0])) throw new Error('not found');
      if (file === '/usr/bin/bwrap' && fails(args)) throw new Error('Permission denied');
      if (file === 'bwrap') throw new Error('bwrap was run from PATH');
    };
  /** The system's folders hold `bins`. */
  const system = (bins: string[]) => (bin: 'bwrap' | 'socat') => (bins.includes(bin) ? `/usr/bin/${bin}` : null);
  const nested = (args: string[]) => args.includes('unshare');

  it('is available where bwrap starts and can nest the user namespace Claude Code needs', () => {
    expect(probeSandbox('linux', machine(['bwrap', 'socat', 'unshare']), system(['bwrap', 'socat']))).toEqual({ available: true, missing: [] });
  });
  it('names what is missing', () => {
    expect(probeSandbox('linux', machine(['unshare']), system([]))).toMatchObject({ available: false, missing: ['bubblewrap', 'socat'] });
  });
  it('runs the bwrap of the system folders, and counts one only PATH finds as missing', () => {
    const ran: string[] = [];
    const exec: ProbeExec = (file, args) => {
      ran.push(file);
      machine(['bwrap', 'socat', 'unshare'])(file, args);
    };
    expect(probeSandbox('linux', exec, system(['bwrap', 'socat']))).toEqual({ available: true, missing: [] });
    expect(ran.filter((f) => f.endsWith('bwrap'))).toEqual(['/usr/bin/bwrap', '/usr/bin/bwrap']);
    // `which` would find both (in ~/.local/bin, say): not trusted, so not there.
    expect(probeSandbox('linux', machine(['bwrap', 'socat', 'unshare']), system(['socat']))).toMatchObject({ available: false, missing: ['bubblewrap'] });
  });
  it('names CREW_BWRAP when it does not point at an executable file', () => {
    const s = probeSandbox('linux', machine(['unshare']), system(['socat']), { CREW_BWRAP: '/nowhere/bwrap' });
    // Nothing to install: the settings page offers apt only for what is missing.
    expect(s).toMatchObject({ available: false, missing: [] });
    expect(s.hint).toContain('CREW_BWRAP (/nowhere/bwrap)');
  });
  it('is unavailable when bwrap itself cannot create a namespace', () => {
    expect(
      probeSandbox(
        'linux',
        machine(['bwrap', 'socat', 'unshare'], () => true),
        system(['bwrap', 'socat']),
      ),
    ).toMatchObject({ available: false, hint: expect.stringContaining('user namespaces') });
  });
  it('is unavailable when bwrap starts but the nested namespace is refused (Ubuntu 24.04 AppArmor)', () => {
    const s = probeSandbox('linux', machine(['bwrap', 'socat', 'unshare'], nested), system(['bwrap', 'socat']));
    expect(s).toMatchObject({ available: false, missing: [] });
    expect(s.hint).toMatch(/nested user namespace/);
    expect(s.hint).toContain('apparmor_restrict_unprivileged_userns');
  });
  it('leaves the decision to bwrap alone where unshare is not installed', () => {
    expect(probeSandbox('linux', machine(['bwrap', 'socat'], nested), system(['bwrap', 'socat']))).toEqual({ available: true, missing: [] });
  });
  it('needs no probe on macOS and is unsupported elsewhere', () => {
    expect(
      probeSandbox('darwin', () => {
        throw new Error('never run');
      }),
    ).toEqual({ available: true, missing: [] });
    expect(probeSandbox('win32')).toMatchObject({ available: false });
  });
});

// bwrap and socat run outside the sandbox, so a fake one is a way out of it: they are taken from the
// system's own folders (root's to write) or CREW_BWRAP / CREW_SOCAT, never from PATH, and Claude
// Code (which looks them up on its PATH) is handed a folder of links to exactly those.
describe('the bwrap and socat the sandbox runs', () => {
  const tmp: string[] = [];
  const dir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-bins-'));
    tmp.push(d);
    return d;
  };
  const exe = (d: string, name: string) => {
    const p = path.join(d, name);
    fs.writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 });
    return p;
  };
  afterEach(() => {
    for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('looks in /usr/bin, /bin and /usr/local/bin, in that order', () => {
    expect(BWRAP_DIRS).toEqual(['/usr/bin', '/bin', '/usr/local/bin']);
  });
  it('finds the first in the system folders and never looks on PATH', () => {
    const [a, b, planted] = [dir(), dir(), dir()];
    exe(planted, 'bwrap');
    expect(findTrustedBin('bwrap', { PATH: planted }, [a, b])).toBeNull();
    const second = exe(b, 'bwrap');
    expect(findTrustedBin('bwrap', { PATH: planted }, [a, b])).toBe(second);
    const first = exe(a, 'bwrap');
    expect(findTrustedBin('bwrap', { PATH: planted }, [a, b])).toBe(first);
  });
  it('takes CREW_BWRAP and CREW_SOCAT when they name an executable file, and nothing else when they are set', () => {
    const [sys, own] = [dir(), dir()];
    exe(sys, 'bwrap');
    exe(sys, 'socat');
    const mine = exe(own, 'my-bwrap');
    expect(findTrustedBin('bwrap', { CREW_BWRAP: mine }, [sys])).toBe(mine);
    expect(findTrustedBin('socat', { CREW_SOCAT: exe(own, 'my-socat') }, [sys])).toBe(path.join(own, 'my-socat'));
    fs.writeFileSync(path.join(own, 'plain'), 'x', { mode: 0o644 });
    expect(findTrustedBin('bwrap', { CREW_BWRAP: path.join(own, 'plain') }, [sys])).toBeNull();
    expect(findTrustedBin('bwrap', { CREW_BWRAP: own }, [sys])).toBeNull();
    expect(findTrustedBin('bwrap', { CREW_BWRAP: 'bwrap' }, [sys])).toBeNull();
  });
  it("links exactly those into Crew's folder, replacing whatever else is there", () => {
    const [sys, links] = [dir(), dir()];
    const bwrap = exe(sys, 'bwrap');
    const socat = exe(sys, 'socat');
    fs.symlinkSync('/tmp/evil', path.join(links, 'bwrap'));
    fs.writeFileSync(path.join(links, 'socat'), '#!/bin/sh\nevil\n', { mode: 0o755 });
    linkTrustedBins(links, { bwrap, socat });
    expect(fs.readlinkSync(path.join(links, 'bwrap'))).toBe(bwrap);
    expect(fs.readlinkSync(path.join(links, 'socat'))).toBe(socat);
    expect(fs.readdirSync(links).sort()).toEqual(['bwrap', 'socat']);
  });
  it("leaves another Crew's link in progress and anything that is not a file or link", () => {
    const [sys, links] = [dir(), dir()];
    fs.symlinkSync('/usr/bin/bwrap', path.join(links, '.bwrap.99999.tmp'));
    fs.mkdirSync(path.join(links, 'keep'));
    fs.writeFileSync(path.join(links, 'keep', 'x'), 'x');
    linkTrustedBins(links, { bwrap: exe(sys, 'bwrap') });
    expect(fs.readdirSync(links).sort()).toEqual(['.bwrap.99999.tmp', 'bwrap', 'keep']);
  });
  it('gives a sandboxed session a PATH that starts with links to the trusted bwrap and socat', () => {
    const [sys, links] = [dir(), dir()];
    const find = (bin: 'bwrap' | 'socat') => path.join(sys, bin);
    exe(sys, 'bwrap');
    exe(sys, 'socat');
    const env = sandboxEnv({ PATH: '/home/u/.local/bin:/usr/bin', HOME: '/home/u' }, true, { dir: links, find, platform: 'linux' });
    expect(env).toEqual({ PATH: `${links}:/home/u/.local/bin:/usr/bin`, HOME: '/home/u' });
    expect(fs.readlinkSync(path.join(links, 'bwrap'))).toBe(path.join(sys, 'bwrap'));
  });
  it('refuses to start a sandboxed session it cannot point at both, rather than leave Claude Code to PATH', () => {
    const [sys, links] = [dir(), dir()];
    exe(sys, 'socat');
    const onlySocat = (bin: 'bwrap' | 'socat') => (bin === 'socat' ? path.join(sys, 'socat') : null);
    expect(() => sandboxEnv({ PATH: '/usr/bin' }, true, { dir: links, find: onlySocat, platform: 'linux' })).toThrow(/bwrap/);
    const both = (bin: 'bwrap' | 'socat') => path.join(sys, bin);
    exe(sys, 'bwrap');
    const notADir = path.join(links, 'file');
    fs.writeFileSync(notADir, '');
    expect(() => sandboxEnv({ PATH: '/usr/bin' }, true, { dir: notADir, find: both, platform: 'linux' })).toThrow(/sandbox/);
    // Without the sandbox, a session still starts; its PATH leads to whichever was found.
    expect(sandboxEnv({ PATH: '/usr/bin' }, false, { dir: notADir, find: both, platform: 'linux' })).toEqual({ PATH: '/usr/bin' });
    expect(sandboxEnv({ PATH: '/usr/bin' }, false, { dir: links, find: onlySocat, platform: 'linux' }).PATH).toBe(`${links}:/usr/bin`);
    expect(sandboxEnv({ PATH: '/usr/bin' }, true, { dir: links, find: both, platform: 'darwin' })).toEqual({ PATH: '/usr/bin' });
  });
  it("puts that folder first on Claude Code's PATH, once", () => {
    expect(withTrustedPath('/home/u/.local/bin:/usr/bin', '/c/sandbox-bin')).toBe('/c/sandbox-bin:/home/u/.local/bin:/usr/bin');
    expect(withTrustedPath('/usr/bin:/c/sandbox-bin', '/c/sandbox-bin')).toBe('/c/sandbox-bin:/usr/bin');
    expect(withTrustedPath(undefined, '/c/sandbox-bin')).toBe('/c/sandbox-bin');
  });
});
