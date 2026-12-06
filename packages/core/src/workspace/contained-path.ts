import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { protectedRepositoryPath } from './hub-paths.js';

export async function projectDirectory(s: { workspaceRoot: string; worktreeRoot?: string }, name: string, existing = true) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name)) throw Error('Invalid worktree directory');
  const projects = path.join(s.workspaceRoot, 'projects');
  const parent = s.worktreeRoot ?? projects;
  if (await realpath(projects) !== parent) throw Error('Invalid projects path');
  const dir = path.join(parent, name);
  if (existing && (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory())) throw Error('Invalid worktree path');
  return dir;
}

function allowedPath(root: string, target: string, write: boolean) {
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  if (!write) return true;
  return !!rel && !protectedRepositoryPath(rel.split(path.sep).join('/'), false);
}

export async function contained(root: string, value: unknown, write: boolean) {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.startsWith('~') ||
    value.split(path.sep).includes('..')
  )
    return false;
  const target = path.resolve(root, value);
  if (!allowedPath(root, target, write)) return false;
  const resolved = await resolveWorkspacePath(root, target);
  if (resolved === undefined || !allowedPath(root, resolved, write)) return false;
  if (!write) return true;
  try {
    const entry = await lstat(resolved);
    return entry.isFile() && entry.nlink === 1;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function resolveWorkspacePath(root: string, target: string) {
  let prefix = target;
  // Walk back only over missing components. A dangling symlink exists for lstat
  // and must fail realpath instead of being treated as a new file.
  while (prefix !== root) {
    try {
      await lstat(prefix);
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // A linked Git worktree has a .git file. Resolve that existing prefix
      // as well when a descendant cannot exist beneath a regular file.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
      prefix = path.dirname(prefix);
    }
  }
  try {
    return path.join(await realpath(prefix), path.relative(prefix, target));
  } catch {
    return undefined;
  }
}
