import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

function assertOutsideGit(path: string) {
  for (let dir = resolve(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (dir.split(sep).includes('.git') || lstatSync(join(dir, '.git'), { throwIfNoEntry: false }))
      throw Error('GIT_DATA_ROOT_DENIED');
  }
}

// Check the nearest existing parent before creating anything through a directory alias.
export function storageRoot(input: string) {
  const path = resolve(input);
  if (!input || path === dirname(path)) throw Error('INVALID_DATA_ROOT');
  assertOutsideGit(path);
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  assertOutsideGit(realpathSync(parent));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const root = realpathSync(path);
  assertOutsideGit(root);
  if (root === dirname(root)) throw Error('INVALID_DATA_ROOT');
  return root;
}

export function workspaceFile(root: string, path: string, maxBytes = 2_000_000) {
  const base = realpathSync(root);
  const name = resolve(base, path);
  if (!name.startsWith(base + sep) || realpathSync(name) !== name) throw Error('WORKSPACE_PATH_DENIED');
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const current = lstatSync(name);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || realpathSync(name) !== name ||
        current.dev !== stat.dev || current.ino !== stat.ino) throw Error('WORKSPACE_FILE_DENIED');
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) throw Error('WORKSPACE_FILE_DENIED');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { closeSync(fd); }
}
