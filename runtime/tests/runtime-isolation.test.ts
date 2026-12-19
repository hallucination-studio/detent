import { existsSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALLOWLIST_RUNTIME_PLUGINS,
  FORBIDDEN_RUNTIME_PLUGINS,
  FORBIDDEN_RUNTIME_SECRETS,
  assertZeroExternalSecrets,
  buildColleagueRuntimeProfile,
} from '../src/runtime/colleague.js';
import { prepareRuntimeBootstrap } from '../src/runtime/main.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe('Zone 2 detent-runtime isolation', () => {
  it('refuses startup if any Zone 1 external secret is present in env', () => {
    assertZeroExternalSecrets({ PATH: '/usr/bin:/bin', DETENT_MODEL_SESSION_TOKEN: 'lease-cap-only' });
    for (const secretKey of FORBIDDEN_RUNTIME_SECRETS) {
      expect(() => assertZeroExternalSecrets({ [secretKey]: 'leaked-value' })).toThrowError(
        expect.objectContaining({ code: 'RUNTIME_SECRET_LEAK' }),
      );
    }
  });

  it('builds an explicit allowlist profile separating clean processCwd from logical /workspace/project', () => {
    const profile = prepareRuntimeBootstrap({
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321',
      DETENT_MODEL_SESSION_TOKEN: 'scoped-cap',
      DETENT_OBSERVE_URL: 'http://127.0.0.1:4322',
    });
    cleanups.push(() => {
      if (existsSync(profile.processCwd)) rmSync(profile.processCwd, { recursive: true, force: true });
    });
    expect(profile.logicalCwd).toBe('/workspace/project');
    expect(profile.processCwd).not.toBe(profile.logicalCwd);
    expect(profile.maxTokensAsSuccess).toBe(false);
    expect(profile.startupWaitMs).toBe(5000);
    expect(profile.resolveRemoteRg).toBe('remote-path-only');
    for (const forbidden of FORBIDDEN_RUNTIME_PLUGINS) {
      expect(ALLOWLIST_RUNTIME_PLUGINS).not.toContain(`@deepseek-ai/dsh-${forbidden}`);
      expect(ALLOWLIST_RUNTIME_PLUGINS).not.toContain(forbidden);
    }
    expect(() =>
      buildColleagueRuntimeProfile({
        modelProxyUrl: 'http://127.0.0.1:4321/?token=secret',
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_MODEL_PROXY_URL' }));
  });
});
