import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { requireSop } from '../constitution/verify-sop-dag.js';
import { loadPolicy, resolveEffectiveSop } from './release.js';
import { sensitiveSkillContent, verifySkill } from './skill-verify.js';
import { readProtected } from '../constitution/verify-sop-dag.js';

export function publish(root: string, link: string, sha: string) {
  const store = join(dirname(link), '.detent-rules');
  mkdirSync(store, { recursive: true, mode: 0o755 });
  const dest = join(store, sha);
  if (!existsSync(dest)) {
    const stage = mkdtempSync(join(store, 'publish-'));
    try {
      const policy = loadPolicy(root);
      for (const service of Object.keys(policy.environments.services)) resolveEffectiveSop(root, service, policy);
      const copy = (path: string) => {
        const src = resolve(root, path),
          info = lstatSync(src),
          target = join(stage, path);
        if (info.isSymbolicLink()) throw Error('symlink in rule bundle');
        if (info.isDirectory()) {
          mkdirSync(target, { recursive: true });
          for (const name of readdirSync(src)) copy(join(path, name));
          chmodSync(target, 0o555);
        } else if (info.isFile() && /\.(md|yml|json)$/.test(path)) {
          if (path.endsWith('.sop.yml')) requireSop(path, { root });
          if (path.startsWith('skills/')) {
            const content = readProtected(root, path);
            verifySkill(content);
            if (sensitiveSkillContent(content)) throw Error('anti-script or secret check failed');
          }
          copyFileSync(src, target);
          chmodSync(target, 0o444);
        }
      };
      for (const dir of ['constitution', 'policy', 'sop', 'skills', 'dsh']) copy(dir);
      chmodSync(stage, 0o555);
      renameSync(stage, dest);
    } catch (e) {
      // Make read-only staging directories removable after a validation failure.
      const unlock = (dir: string) => {
        chmodSync(dir, 0o755);
        for (const item of readdirSync(dir, { withFileTypes: true }))
          if (item.isDirectory()) unlock(join(dir, item.name));
      };
      unlock(stage);
      rmSync(stage, { recursive: true, force: true });
      throw e;
    }
  }
  const next = join(dirname(link), '.publish-' + randomUUID());
  symlinkSync(dest, next);
  try {
    renameSync(next, link);
  } finally {
    rmSync(next, { force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const sha = process.env.CI_COMMIT_SHA;
  const branch = process.env.CI_DEFAULT_BRANCH;
  if (
    !sha ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !branch ||
    process.env.CI_COMMIT_REF_PROTECTED !== 'true' ||
    process.env.CI_COMMIT_BRANCH !== branch
  )
    throw Error('protected revision required');
  const head = execFileSync('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/' + branch], {
    encoding: 'utf8',
  }).split(/\s/)[0];
  if (head === sha && execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() === sha)
    publish(process.cwd(), '/srv/ops-release', sha);
}
