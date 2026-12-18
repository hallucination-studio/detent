import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  for (const plugin of ['soul', 'engineering/context', 'engineering/evidence', 'engineering/completion', 'engineering/learning', 'engineering/proposal']) {
    const path = join(plugins, plugin + extension);
    copyFileSync(new URL(plugin + extension, import.meta.url), path);
    patch = patch.replace("'@" + plugin + "'", JSON.stringify(path));
  }
  writeFileSync(join(profile, 'cordis.patch.yml'), patch, { mode: 0o400 });
  return profile;
}
