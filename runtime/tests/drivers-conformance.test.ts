import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertIsolationSatisfied,
  buildRootlessHelperArgs,
  buildSeatbeltHelperPolicy,
  type ExecutionLeaseSpec,
} from '../src/execution/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

describe('Isolation policy gate (assertIsolationSatisfied)', () => {
  it('forbids control+compute co-location and never silently downgrades isolation level', () => {
    expect(() => assertIsolationSatisfied({
      coLocatedControlAndCompute: true,
      candidate: { boundary: 'container', exclusive: 'ephemeral', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: true },
    })).toThrowError(expect.objectContaining({ code: 'CO_LOCATION_FORBIDDEN' }));

    expect(() => assertIsolationSatisfied({
      requestedLevel: 'strict-ephemeral',
      candidate: { boundary: 'seatbelt', exclusive: 'dev-only', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: true },
    })).toThrowError(expect.objectContaining({ code: 'ISOLATION_DOWNGRADE_FORBIDDEN' }));

    expect(() => assertIsolationSatisfied({
      requestedLevel: 'strict-ephemeral',
      candidate: { boundary: 'container', exclusive: 'retired', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: false },
    })).toThrowError(expect.objectContaining({ code: 'ISOLATION_DOWNGRADE_FORBIDDEN' }));

    expect(() => assertIsolationSatisfied({
      requestedLevel: 'dedicated-domain-pool',
      explicitDedicatedOptIn: false,
      candidate: { boundary: 'container', exclusive: 'domain', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: false },
    })).toThrowError(expect.objectContaining({ code: 'DEDICATED_OPT_IN_REQUIRED' }));

    expect(assertIsolationSatisfied({
      requestedLevel: 'dedicated-domain-pool',
      explicitDedicatedOptIn: true,
      candidate: { boundary: 'container', exclusive: 'domain', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: false },
    })).toBe('dedicated-domain-pool');

    expect(assertIsolationSatisfied({
      requestedLevel: 'strict-ephemeral',
      candidate: { boundary: 'container', exclusive: 'ephemeral', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: true },
    })).toBe('strict-ephemeral');
  });
});

describe('LinuxRootlessDriver conformance', () => {
  it('builds hardened --network=none helper args matching docker/detent-helper.Dockerfile defaults and supports custom toolchain images', () => {
    const spec: ExecutionLeaseSpec = {
      leaseId: 'lease/alpha',
      level: 'strict-ephemeral',
      workspace: '/var/lib/detent/ws/alpha',
      readonlyPaths: ['/var/lib/detent/repos/app'],
      helper: {
        kind: 'node-script',
        node: '',
        helperPath: '/opt/detent-helper/app/node_modules/@deepseek-ai/dsh-ssh/lib/helper-entry.js',
        helperHash: 'a'.repeat(64),
      },
    };
    const args = buildRootlessHelperArgs(spec, { image: 'ghcr.io/team/go-helm-toolchain:1.24' }, 'detent-lease-alpha', p => p);
    expect(args).toContain('--network=none');
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--security-opt=no-new-privileges:true');
    expect(args).toContain('/opt/detent-helper/bin/node');
    expect(args).toContain('ghcr.io/team/go-helm-toolchain:1.24');
    expect(args).toContain('/opt/detent-helper/app/dist/runtime/src/helper/main.js');
    expect(args.join(' ')).toContain('src=/var/lib/detent/repos/app,dst=/var/lib/detent/repos/app,bind-recursive=disabled,readonly');
    expect(args.join(' ')).not.toMatch(/DEEPSEEK_API_KEY|MYSQL_PASSWORD|docker\.sock/);

    expect(() => buildRootlessHelperArgs(
      spec,
      { image: 'bad image --privileged' },
      'detent-lease-alpha',
      p => p,
    )).toThrowError(expect.objectContaining({ code: 'UNSAFE_CONTAINER_CONFIG' }));
    expect(() => buildRootlessHelperArgs(
      { ...spec, level: 'dedicated-domain-pool' },
      { image: 'ghcr.io/team/toolchain:1.0' },
      'detent-lease-alpha',
      p => p,
    )).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_ISOLATION_LEVEL' }));
  });
});

describe('MacosSeatbeltDriver conformance', () => {
  it('generates a deny-network SBPL policy protecting readonly mounts and credential directories', () => {
    const workspace = makeTempDir('detent-sb-ws-');
    const tmpDir = makeTempDir('detent-sb-tmp-');
    const ro = makeTempDir('detent-sb-ro-');
    const helperDir = makeTempDir('detent-sb-helper-');
    const policy = buildSeatbeltHelperPolicy({ workspace, tmpDir, readonlyPaths: [ro], helperDir });
    expect(policy).toContain('(deny file-read-data file-write*)');
    expect(policy).toContain('(deny file-read-data (subpath "/Library/Keychains") (subpath "/private/etc/ssh") (subpath "/opt/homebrew/etc"))');
    expect(policy).toContain('(deny network*)');
    expect(policy).toContain(`(deny file-write* (subpath ${JSON.stringify(ro)}))`);
    expect(policy).not.toContain('network-outbound (remote ip');

    if (process.platform === 'darwin') {
      const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { encoding: 'utf8' });
      expect(probe.status === 0 || probe.stderr.includes('Operation not permitted')).toBe(true);
    }
  });
});
