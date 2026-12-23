import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const shipped = ['storage', 'clearinghouse', 'effects', 'runtime', 'gitlab', 'colleague',
  'executor', 'channels', 'scripts', 'docker', 'dist', 'package.json', 'package-lock.json'];

export function captureKernelFreeze(root = process.cwd()) {
  const files: Record<string, string> = {};
  function visit(path: string) {
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(path + '/' + name);
    } else {
      if (!stat.isFile() || /[\r\n]/.test(path)) throw Error('Unexpected kernel entry ' + path);
      files[path] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  }
  shipped.forEach(visit);
  return Object.freeze(files);
}

export function assertKernelUnchanged(baseline: Readonly<Record<string, string>>, root = process.cwd()) {
  const current = captureKernelFreeze(root);
  const modifiedFiles = [...new Set([...Object.keys(baseline), ...Object.keys(current)])]
    .filter(path => baseline[path] !== current[path]).sort();
  if (modifiedFiles.length) throw Error('Kernel changed\n' + modifiedFiles.map(path =>
    path + ' ' + (baseline[path] ?? 'absent') + ' -> ' + (current[path] ?? 'absent')).join('\n'));
  return { addedLoc: 0, deletedLoc: 0, modifiedFiles };
}
