import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { FORBIDDEN_BASE_PLUGINS, FORBIDDEN_RUNTIME_PLUGINS } from '../runtime/src/runtime/colleague.js';

const FORBIDDEN_SET = new Set<string>(FORBIDDEN_RUNTIME_PLUGINS);

export function assertProfileExcludesForbiddenPlugins(patchYaml: string): void {
  const doc = parseDocument(patchYaml, { prettyErrors: false });
  if (doc.errors.length || !isSeq(doc.contents)) throw Error('INVALID_PROFILE_PATCH');
  const disabledIds = new Set<string>();
  function check(row: unknown, inserted: boolean) {
    if (!isMap(row)) throw Error('PROFILE_POLICY_DRIFT');
    const id = row.get('id', true);
    const name = row.get('name', true);
    if ((id && (!isScalar(id) || id.tag)) || (name && (!isScalar(name) || name.tag))) throw Error('PROFILE_POLICY_DRIFT');
    if (!inserted && row.get('disabled') === true) {
      if (typeof id?.value === 'string') disabledIds.add(id.value);
    } else if (typeof id?.value === 'string' && FORBIDDEN_SET.has(id.value) ||
        FORBIDDEN_RUNTIME_PLUGINS.some(f => name?.value === `@deepseek-ai/dsh-${f}`)) {
      throw Error('PROFILE_POLICY_DRIFT');
    }
    if (!row.has('insert')) return;
    const rows = row.get('insert', true);
    if (inserted || !isSeq(rows)) throw Error('PROFILE_POLICY_DRIFT');
    for (const item of rows.items) check(item, true);
  }
  for (const item of doc.contents.items) check(item, false);
  const missing = FORBIDDEN_BASE_PLUGINS.filter(id => !disabledIds.has(id));
  if (missing.length) throw Error(`PROFILE_POLICY_DRIFT: missingDisabled=[${missing.join(',')}]`);
}

export function installProfile(home: string, plugins: string) {
  const profile = join(home, 'profiles', 'colleague');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  mkdirSync(join(plugins, 'engineering'), { recursive: true, mode: 0o700 });
  const modules = dirname(dirname(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-sdk-client/package.json')))));
  symlinkSync(modules, join(plugins, 'node_modules'));
  const bundles = ['@deepseek-ai/dsh-base'];
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles } } }));
  let patch = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8');
  assertProfileExcludesForbiddenPlugins(patch);
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  for (const plugin of ['soul', 'engineering/context', 'engineering/gateway', 'engineering/completion']) {
    const path = join(plugins, plugin + extension);
    copyFileSync(new URL(plugin + extension, import.meta.url), path);
    patch = patch.replace("'@" + plugin + "'", JSON.stringify(path));
  }
  writeFileSync(join(profile, 'cordis.patch.yml'), patch, { mode: 0o400 });
  return profile;
}
