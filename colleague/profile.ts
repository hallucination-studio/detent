import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { FORBIDDEN_RUNTIME_PLUGINS } from '../runtime/src/runtime/colleague.js';

const FORBIDDEN_SET = new Set<string>(FORBIDDEN_RUNTIME_PLUGINS);

function scalarValue(map: ReturnType<typeof parseDocument>['contents'], key: string): unknown {
  if (!isMap(map)) return undefined;
  const node = map.get(key, true);
  return isScalar(node) ? node.value : undefined;
}

/**
 * Fail closed if any forbidden plugin from runtime's canonical policy is missing
 * from the profile's disabled overrides or gets re-enabled in cordis.patch.yml.
 */
export function assertProfileExcludesForbiddenPlugins(patchYaml: string): void {
  const doc = parseDocument(patchYaml, { prettyErrors: false });
  if (!isSeq(doc.contents)) throw Error('INVALID_PROFILE_PATCH');
  const disabledIds = new Set<string>();
  const enabledForbidden: string[] = [];
  for (const item of doc.contents.items) {
    if (!isMap(item)) continue;
    const id = scalarValue(item, 'id');
    const disabled = scalarValue(item, 'disabled');
    if (typeof id === 'string' && FORBIDDEN_SET.has(id)) {
      if (disabled === true) disabledIds.add(id);
      else enabledForbidden.push(id);
    }
    const inserted = item.get('insert', true);
    if (isSeq(inserted)) {
      for (const entry of inserted.items) {
        if (!isMap(entry)) continue;
        const insIdVal = scalarValue(entry, 'id');
        const insNameVal = scalarValue(entry, 'name');
        const insId = typeof insIdVal === 'string' ? insIdVal : '';
        const insName = typeof insNameVal === 'string' ? insNameVal : '';
        if (FORBIDDEN_SET.has(insId) || [...FORBIDDEN_SET].some(f => insName === `@deepseek-ai/dsh-${f}`)) {
          enabledForbidden.push(insId || insName);
        }
      }
    }
  }
  const missing = FORBIDDEN_RUNTIME_PLUGINS.filter(id => !disabledIds.has(id));
  if (enabledForbidden.length || missing.length) {
    throw Error(`PROFILE_POLICY_DRIFT: enabled=[${enabledForbidden.join(',')}] missingDisabled=[${missing.join(',')}]`);
  }
}

export function installProfile(home: string, plugins: string, container = false) {
  const profile = join(home, 'profiles', 'colleague');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  mkdirSync(join(plugins, 'engineering'), { recursive: true, mode: 0o700 });
  const modules = container ? '/opt/dsh/node_modules' :
    dirname(dirname(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-sdk-client/package.json')))));
  symlinkSync(modules, join(plugins, 'node_modules'));
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'];
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles } } }));
  let patch = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8');
  assertProfileExcludesForbiddenPlugins(patch);
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  for (const plugin of ['soul', 'engineering/context', 'engineering/observe-ptc', 'engineering/evidence',
    'engineering/completion', 'engineering/learning', 'engineering/proposal']) {
    const path = join(plugins, plugin + extension);
    copyFileSync(new URL(plugin + extension, import.meta.url), path);
    patch = patch.replace("'@" + plugin + "'", JSON.stringify(path));
  }
  writeFileSync(join(profile, 'cordis.patch.yml'), patch, { mode: 0o400 });
  return profile;
}
