import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { redactOutbound } from '../../gitlab/src/redact.ts';

const builtin = new URL('../../colleague/skills/', import.meta.url);
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_SKILL_NESTED_FILES = 64;
const name = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(48);
const header = z.strictObject({
  name, description: z.string().trim().min(1).max(200), project: z.string().regex(/^[\w.-]{1,80}$/).optional(),
});

export interface ApprovedHubSkill {
  readonly name: string;
  readonly markdown: string;
  readonly scripts?: Readonly<Record<string, string>>;
  /** Optional safe nested relative files (e.g. templates/, references/, scripts/). */
  readonly files?: Readonly<Record<string, string>>;
}

export interface SkillRegistryLike {
  registerProvider(provider: {
    name: string;
    list: () => readonly { name: string; description: string }[];
    read: (name: string) => ApprovedHubSkill | undefined;
  }): void;
}

/** Validate a relative path inside a hub skill directory (blocks traversal, symlinks, hidden/git segments). */
export function isSafeSkillRelPath(relPath: string): boolean {
  if (!relPath || relPath.length > 256 || !relPath.isWellFormed() || relPath.startsWith('/')) return false;
  if (/[\\\u0000-\u001f\u007f]/.test(relPath)) return false;
  const parts = relPath.split('/');
  if (parts.length > 8) return false;
  if (relPath === 'SKILL.md') return false;
  return parts.every(part =>
    part.length > 0 && part !== '.' && part !== '..' &&
    part.toLowerCase() !== '.git' && part !== '.DS_Store',
  );
}

function validateApprovedHubSkill(skill: ApprovedHubSkill): { name: string; description: string } | undefined {
  if (!name.safeParse(skill.name).success || existsSync(new URL(skill.name, builtin))) return undefined;
  if (Buffer.byteLength(skill.markdown, 'utf8') > MAX_SKILL_FILE_BYTES) return undefined;
  const match = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(skill.markdown);
  if (!match) return undefined;
  let meta: unknown;
  try { meta = parse(match[1], { maxAliasCount: 0 }); } catch { return undefined; }
  const parsed = header.safeParse(meta);
  if (!parsed.success || parsed.data.name !== skill.name) return undefined;
  const scriptEntries = Object.entries(skill.scripts ?? {});
  const fileEntries = Object.entries(skill.files ?? {});
  if (scriptEntries.length + fileEntries.length > MAX_SKILL_NESTED_FILES) return undefined;
  for (const [rel, body] of scriptEntries) {
    if (!isSafeSkillRelPath('scripts/' + rel) || typeof body !== 'string' ||
        Buffer.byteLength(body, 'utf8') > MAX_SKILL_FILE_BYTES) return undefined;
  }
  for (const [rel, body] of fileEntries) {
    if (!isSafeSkillRelPath(rel) || typeof body !== 'string' ||
        Buffer.byteLength(body, 'utf8') > MAX_SKILL_FILE_BYTES) return undefined;
  }
  return parsed.data;
}

/**
 * Exposes activated `hub/skills/` via `ctx.skills.registerProvider()`.
 * Skills remain strictly orthogonal to permissions: reading a skill never grants execution authority.
 */
export function registerHubSkillProvider(registry: SkillRegistryLike, skills: readonly ApprovedHubSkill[]): void {
  const byName = new Map<string, ApprovedHubSkill>();
  const descriptions = new Map<string, string>();
  for (const skill of skills) {
    const meta = validateApprovedHubSkill(skill);
    if (!meta) continue;
    byName.set(skill.name, skill);
    descriptions.set(skill.name, meta.description);
  }
  registry.registerProvider({
    name: 'detent-hub-skills',
    list: () => [...byName.keys()].map(skillName => ({
      name: skillName,
      description: descriptions.get(skillName) ?? skillName,
    })),
    read: skillName => byName.get(skillName),
  });
}

function writeReadOnlySkillFile(skillRoot: string, relPath: string, body: string): void {
  if (!isSafeSkillRelPath(relPath)) throw Error('UNSAFE_SKILL_PATH');
  if (Buffer.byteLength(body, 'utf8') > MAX_SKILL_FILE_BYTES) throw Error('SKILL_FILE_TOO_LARGE');
  const full = join(skillRoot, ...relPath.split('/'));
  const parent = dirname(full);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (lstatSync(parent).isSymbolicLink()) throw Error('SYMLINK_FORBIDDEN');
  const mode = relPath.startsWith('scripts/') || body.startsWith('#!') ? 0o500 : 0o400;
  writeFileSync(full, body, { mode, flag: 'wx' });
}

/**
 * Single hub skill materializer wired through `registerHubSkillProvider`.
 * Writes validated `SKILL.md` plus safe nested relative files (`scripts/`, `templates/`, `references/`).
 */
export function stageHubSkills(dest: string, skills: readonly ApprovedHubSkill[]): string[] {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  const staged: string[] = [];
  registerHubSkillProvider({
    registerProvider(provider) {
      for (const entry of provider.list()) {
        const skill = provider.read(entry.name);
        if (!skill) continue;
        const dir = join(dest, skill.name);
        mkdirSync(dir, { mode: 0o700 });
        writeFileSync(join(dir, 'SKILL.md'), skill.markdown, { mode: 0o400, flag: 'wx' });
        const written = new Set<string>();
        for (const [rel, body] of Object.entries(skill.files ?? {})) {
          writeReadOnlySkillFile(dir, rel, body);
          written.add(rel);
        }
        for (const [scriptName, body] of Object.entries(skill.scripts ?? {})) {
          const rel = 'scripts/' + scriptName;
          if (written.has(rel)) continue;
          writeReadOnlySkillFile(dir, rel, body);
        }
        staged.push(skill.name);
      }
    },
  }, skills);
  return staged;
}

/**
 * Stages built-in skills and safely validates any pre-approved catalog directory.
 * Reusable skills flow through reproducible experiments -> hub MR -> prior-owner review -> activation.
 */
export function stageSkills(dest: string, catalog?: string) {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  cpSync(builtin, dest, { recursive: true });
  if (!catalog) return;
  for (const file of readdirSync(catalog)) {
    if (!file.endsWith('.json')) continue;
    const path = join(catalog, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > MAX_SKILL_FILE_BYTES) {
      throw Error('UNSAFE_SKILL_STORE');
    }
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as { markdown?: string };
      if (typeof raw.markdown !== 'string' || redactOutbound(raw.markdown, [], true) !== raw.markdown) {
        throw Error('UNSAFE_SKILL');
      }
      const match = /^---\r?\n([^]*?)\r?\n---\r?\n([^]+)$/.exec(raw.markdown);
      if (!match) throw Error('BAD_SKILL');
      const meta = header.parse(parse(match[1], { maxAliasCount: 0 }));
      if (file !== meta.name + '.json' || existsSync(new URL(meta.name, builtin))) throw Error('BAD_SKILL');
      const dir = join(dest, meta.name);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, 'SKILL.md'), raw.markdown, { mode: 0o400, flag: 'wx' });
    } catch {
      renameSync(path, path + '.withdrawn');
    }
  }
}
