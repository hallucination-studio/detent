import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { parseSync, type Expression } from 'oxc-parser';
import { parse } from 'yaml';
import { z } from 'zod';
import { redactOutbound } from '../../gitlab/src/redact.ts';
import { memoryPartition, type Principal } from './memory.ts';

const builtin = new URL('../../colleague/skills/', import.meta.url);
const name = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(48);
const header = z.strictObject({ name, description: z.string().trim().min(1).max(200) });
const sample = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/), z.number());
const cases = z.strictObject({ positive: z.array(sample).min(1).max(16), negative: z.array(sample).min(1).max(16) });
const bundle = z.strictObject({ markdown: z.string().max(4096), check: z.string().max(512), tests: cases });
type Candidate = z.infer<typeof bundle>;
export type SkillContracts = (name: string) => z.infer<typeof cases> | undefined;

// Only a pure numerical predicate distilled from a script is reusable. Rebuild it
// from parsed nodes. No candidate statements, calls, globals or computed keys.
function predicate(node: Expression, keys: Set<string>): string {
  if (node.type === 'Literal' && typeof node.value === 'number' && Number.isFinite(node.value)) return String(node.value);
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' &&
      node.object.name === 'sample' && node.property.type === 'Identifier' &&
      /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(node.property.name) && !['prototype', 'constructor'].includes(node.property.name)) {
    keys.add(node.property.name);
    return 'sample.' + node.property.name;
  }
  if ((node.type === 'BinaryExpression' || node.type === 'LogicalExpression') &&
      ['+', '-', '*', '/', '<', '>', '>=', '<=', '===', '!==', '&&', '||'].includes(node.operator))
    return '(' + predicate(node.left as Expression, keys) + node.operator + predicate(node.right, keys) + ')';
  throw Error('UNSAFE_CHECK');
}

function verifySkill(input: Candidate, contracts: SkillContracts) {
  const data = bundle.parse(input);
  const { markdown, check } = data;
  const source = JSON.stringify(data);
  if (redactOutbound(source, [], true) !== source ||
      /[\p{Cf}]|(?:api.?key|token|password|secret|credential|authorization|private.key|ssh|curl|wget|fetch|socket|process|require|import|eval|exec|AKIA|ghp_|https?|ftp|[a-z]+:\/\/|\.\.)/iu.test(source) ||
      !/^[\p{L}\p{N}\s.,，。？！、：；()（）#:_-]+$/u.test(markdown)) throw Error('UNSAFE_SKILL');
  const parts = /^---\n([^]*?)\n---\n([^]+)$/.exec(markdown);
  if (!parts) throw Error('BAD_SKILL');
  const meta = header.parse(parse(parts[1], { maxAliasCount: 0 }));
  if (existsSync(new URL(meta.name, builtin))) throw Error('RESERVED_SKILL');
  for (const section of ['适用范围', '边界', '反例']) {
    const body = parts[2].split('## ' + section + '\n')[1]?.split('\n#')[0].trim();
    if (!body || body.length < 4) throw Error('INCOMPLETE_SKILL');
  }
  const { program, errors, comments } = parseSync('check.js', check);
  const stmt = program.body[0];
  if (errors.length || comments.length || program.body.length !== 1 || stmt.type !== 'ExpressionStatement')
    throw Error('UNSAFE_CHECK');
  const keys = new Set<string>();
  const code = predicate(stmt.expression, keys);
  const script = new Script(code);
  for (const fixtures of [data.tests, cases.parse(contracts(meta.name))]) {
    for (const expected of [true, false]) for (const row of expected ? fixtures.positive : fixtures.negative) {
      if (![...keys].every(k => Object.hasOwn(row, k)) || script.runInNewContext({ sample: row }, { timeout: 100 }) !== expected)
        throw Error('SKILL_CONTRACT_FAILED');
    }
  }
  return { ...data, name: meta.name, code };
}

// Trusted host API. The guest never supplies paths, current fixtures or a verifier.
export function promoteSkill(root: string, who: Principal, input: Candidate, contracts: SkillContracts) {
  const { catalog } = memoryPartition(root, who);
  const { name, markdown, check, tests } = verifySkill(input, contracts);
  const serialized = JSON.stringify({ markdown, check, tests }, null, 2);
  if (Buffer.byteLength(serialized) > 65536) throw Error('SKILL_TOO_LARGE');
  const temp = join(catalog, randomUUID());
  writeFileSync(temp, serialized, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temp, join(catalog, name + '.json'));
}

export function stageSkills(dest: string, catalog?: string, contracts?: SkillContracts) {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  cpSync(builtin, dest, { recursive: true });
  if (!catalog) return;
  for (const file of readdirSync(catalog)) {
    if (!file.endsWith('.json')) continue;
    const path = join(catalog, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > 65536)
      throw Error('UNSAFE_SKILL_STORE');
    let skill;
    try {
      if (!contracts) throw Error('NO_CONTRACT');
      skill = verifySkill(JSON.parse(readFileSync(path, 'utf8')), contracts);
      if (file !== skill.name + '.json') throw Error('BAD_SKILL');
    } catch {
      renameSync(path, path + '.withdrawn');
      continue;
    }
    const dir = join(dest, skill.name);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'SKILL.md'), skill.markdown, { mode: 0o400, flag: 'wx' });
    writeFileSync(join(dir, 'check.mjs'), 'export default sample => ' + skill.code + ';\n', { mode: 0o400, flag: 'wx' });
  }
}
