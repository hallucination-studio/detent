import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExecutionError } from '../execution/types.js';

export interface PreflightProbe {
  platform?: NodeJS.Platform;
  arch?: string;
  glibcVersion?: string | null;
  isMusl?: boolean;
  tmpRoot?: string;
  helperEntry?: string;
  expectedHelperHash?: string;
  bootstrapPath?: string;
  expectedBootstrapHash?: string;
  minGlibcVersion?: string;
}

export interface PreflightReport {
  platform: NodeJS.Platform;
  arch: string;
  glibcVersion: string | null;
  tmpRoot: string;
  helperEntry: string;
  helperHash: string;
  bootstrapHash?: string;
}

function compareSemverPair(actual: string, minimum: string): boolean {
  const parse = (v: string): [number, number] | null => {
    const match = /^(\d+)\.(\d+)/.exec(v.trim());
    return match ? [Number(match[1]), Number(match[2])] : null;
  };
  const a = parse(actual);
  const m = parse(minimum);
  if (!a || !m) return false;
  return a[0] > m[0] || (a[0] === m[0] && a[1] >= m[1]);
}

function detectLinuxLibc(): { glibcVersion: string | null; isMusl: boolean } {
  const report = typeof process.report?.getReport === 'function'
    ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } })
    : undefined;
  const glibc = report?.header?.glibcVersionRuntime;
  if (typeof glibc === 'string' && glibc.length > 0) {
    return { glibcVersion: glibc, isMusl: false };
  }
  const hasMuslLoader = existsSync('/lib/ld-musl-x86_64.so.1') || existsSync('/lib/ld-musl-aarch64.so.1');
  return { glibcVersion: null, isMusl: hasMuslLoader || !glibc };
}

/**
 * Validate Zone 3 runtime ABI, temp directory usability, helper artifact completeness,
 * and optional PTC bootstrap digest before launching stock @deepseek-ai/dsh-ssh/helper.
 */
export function runHelperPreflight(probe: PreflightProbe): PreflightReport {
  const platform = probe.platform ?? process.platform;
  const arch = probe.arch ?? process.arch;
  if ((platform !== 'linux' && platform !== 'darwin') || (arch !== 'x64' && arch !== 'arm64')) {
    throw new ExecutionError('HELPER_UNSUPPORTED_ABI', `Unsupported helper target: ${platform}/${arch}`);
  }

  let glibcVersion: string | null = null;
  if (platform === 'linux') {
    const detected = probe.isMusl !== undefined || probe.glibcVersion !== undefined
      ? { glibcVersion: probe.glibcVersion ?? null, isMusl: probe.isMusl ?? false }
      : detectLinuxLibc();
    if (detected.isMusl || !detected.glibcVersion) {
      throw new ExecutionError('HELPER_UNSUPPORTED_ABI', 'musl/non-glibc Linux is unsupported in Phase 1');
    }
    const minGlibc = probe.minGlibcVersion ?? '2.28';
    if (!compareSemverPair(detected.glibcVersion, minGlibc)) {
      throw new ExecutionError('HELPER_UNSUPPORTED_ABI', `glibc ${detected.glibcVersion} is older than required ${minGlibc}`);
    }
    glibcVersion = detected.glibcVersion;
  }

  const tmpRoot = probe.tmpRoot ?? '/tmp';
  try {
    const dir = mkdtempSync(join(tmpRoot, 'dsh-ssh-probe-'));
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    throw new ExecutionError(
      'HELPER_TMP_UNAVAILABLE',
      `Helper temp directory ${tmpRoot} is not writable (fallback tmpdir ${tmpdir()})`,
      { cause: error },
    );
  }

  const helperEntry = probe.helperEntry;
  if (!helperEntry || !existsSync(helperEntry)) {
    throw new ExecutionError('HELPER_RUNTIME_INCOMPLETE', `Helper entry missing: ${helperEntry ?? '<unset>'}`);
  }
  const helperHash = createHash('sha256').update(readFileSync(helperEntry)).digest('hex');
  if (probe.expectedHelperHash && helperHash !== probe.expectedHelperHash) {
    throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', 'Helper artifact digest mismatch');
  }

  let bootstrapHash: string | undefined;
  if (probe.bootstrapPath !== undefined) {
    if (!existsSync(probe.bootstrapPath)) {
      throw new ExecutionError('PTC_UNAVAILABLE', `PTC bootstrap missing: ${probe.bootstrapPath}`);
    }
    bootstrapHash = createHash('sha256').update(readFileSync(probe.bootstrapPath)).digest('hex');
    if (probe.expectedBootstrapHash && bootstrapHash !== probe.expectedBootstrapHash) {
      throw new ExecutionError('PTC_UNAVAILABLE', 'PTC bootstrap digest mismatch');
    }
  } else if (probe.expectedBootstrapHash !== undefined) {
    throw new ExecutionError('PTC_UNAVAILABLE', 'expectedBootstrapHash set without bootstrapPath');
  }

  return {
    platform,
    arch,
    glibcVersion,
    tmpRoot,
    helperEntry,
    helperHash,
    ...(bootstrapHash === undefined ? {} : { bootstrapHash }),
  };
}
