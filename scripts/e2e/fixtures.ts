import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { E2EGitLabDriver } from './gitlab-driver.js';

export function fixtureDir(name: string): string {
  const parts = name.split('/');
  if (name.includes('..') || name.includes('\\') || parts.some(part => !part || part === '.'))
    throw Error('Invalid fixture directory: ' + name);
  return fileURLToPath(new URL('./fixtures/' + parts.map(encodeURIComponent).join('/'), import.meta.url));
}

export async function readFixtureFiles(dir: string): Promise<{ file_path: string; content: string }[]> {
  const files: { file_path: string; path: string }[] = [];
  async function visit(directory: string, prefix: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const { name } = entry;
      const normalized = name.replaceAll('\\', '/');
      if (normalized.split('/').some(part => part === '.DS_Store' || part === '.git' || part === '.env' || part.startsWith('.env.'))) continue;
      const path = join(directory, name);
      const file_path = prefix + normalized;
      if (entry.isDirectory()) await visit(path, file_path + '/');
      else if (entry.isFile()) files.push({ file_path, path });
    }
  }
  await visit(dir, '');
  files.sort((a, b) => {
    if (a.file_path === b.file_path) return 0;
    return a.file_path < b.file_path ? -1 : 1;
  });
  return Promise.all(files.map(async ({ file_path, path }) => ({ file_path, content: await readFile(path, 'utf8') })));
}

export async function seedFixture(gl: Pick<E2EGitLabDriver, 'seedFiles'>, projectId: number, name: string): Promise<void> {
  await gl.seedFiles(projectId, await readFixtureFiles(fixtureDir(name)));
}
