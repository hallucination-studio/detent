import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { redactOutbound } from '../../gitlab/src/redact.ts';

const builtin = new URL('../../colleague/skills/', import.meta.url);
const maxBytes = 10 * 1024 * 1024;
const header = z.object({
  name: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(64),
  description: z.string().trim().min(1).max(1024),
});

export interface ApprovedHubSkill {
  readonly name: string;
  readonly markdown: string;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
}

export function isSafeSkillRelPath(path: string): boolean {
  if (!path.isWellFormed() || /[\\\u0000-\u001f\u007f]/.test(path)) return false;
  const parts = path.toLowerCase().split('/');
  return parts[0] !== 'skill.md' && parts.at(-1) !== 'cordis.patch.yml' &&
    parts.every(part => !['', '.', '..', '.git', '.ds_store'].includes(part));
}

function skillFiles(skill: ApprovedHubSkill) {
  const files = new Map<string, string>();
  for (const [name, body] of Object.entries(skill.scripts ?? {})) files.set('scripts/' + name, body);
  for (const [path, body] of Object.entries(skill.files ?? {})) files.set(path, body);
  return files;
}

export function validateApprovedHubSkill(skill: ApprovedHubSkill) {
  if (Buffer.byteLength(skill.markdown) > maxBytes) return;
  const match = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(skill.markdown);
  if (!match) return;
  let meta: z.infer<typeof header>;
  try { meta = header.parse(parse(match[1], { maxAliasCount: 0 })); } catch { return; }
  if (meta.name !== skill.name || existsSync(new URL(meta.name, builtin))) return;
  for (const [path, body] of skillFiles(skill)) {
    if (!isSafeSkillRelPath(path) || typeof body !== 'string' || Buffer.byteLength(body) > maxBytes) return;
  }
  return meta;
}

export function stageHubSkills(dest: string, skills: readonly ApprovedHubSkill[]): string[] {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  if (!lstatSync(dest).isDirectory()) throw Error('UNSAFE_SKILL_STORE');
  const staged: string[] = [];
  for (const skill of skills) {
    if (!validateApprovedHubSkill(skill)) continue;
    const dir = join(dest, skill.name);
    if (existsSync(dir)) continue;
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'SKILL.md'), skill.markdown, { mode: 0o400, flag: 'wx' });
    for (const [path, body] of skillFiles(skill)) {
      const file = join(dir, path);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const mode = path.startsWith('scripts/') || body.startsWith('#!') ? 0o500 : 0o400;
      writeFileSync(file, body, { mode, flag: 'wx' });
    }
    staged.push(skill.name);
  }
  return staged;
}

export function stageSkills(dest: string, catalog?: string) {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  cpSync(builtin, dest, { recursive: true });
  if (!catalog) return;
  for (const file of readdirSync(catalog)) {
    if (!file.endsWith('.json')) continue;
    const path = join(catalog, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > maxBytes)
      throw Error('UNSAFE_SKILL_STORE');
    try {
      const { markdown } = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof markdown !== 'string' || redactOutbound(markdown, [], true) !== markdown ||
          !/^---\r?\n[^]*?\r?\n---\r?\n[^]+$/.test(markdown) ||
          !stageHubSkills(dest, [{ name: file.slice(0, -5), markdown }]).length) throw Error('BAD_SKILL');
    } catch { renameSync(path, path + '.withdrawn'); }
  }
}
