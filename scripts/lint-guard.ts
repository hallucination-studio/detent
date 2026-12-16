import { existsSync, globSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse, parseAllDocuments } from 'yaml';
import { z } from 'zod';
import { parseSync, Visitor, type CallExpression, type NewExpression } from 'oxc-parser';
import { parseResourceOwnerContract } from '../effects/src/contracts.js';
import { evaluateEvolutionMr } from '../gitlab/src/evolution-gate.js';

const maxim = '给原版 DSH 接近无限的隔离工程创造力，让它在任务发生时临时发明程序、实验与解决方案；把安全刀刃从“限制 AI 能写什么语言/组合什么积木”彻底转向“限制现实世界实际发生的副作用、信息流与权力增量”。';
const domain = /order|notification|membership|email|opt_out|unsubscribe|reminder|container|canary|image_digest|kube|jumpserver|订单|通知|会员|容器/i;
const scheduling = /setTimeout|setInterval|setImmediate|timers?|next[_-]?step|dag[_-]?edges?/i;
const intentKeyword = /发布|上线|回滚|部署|扩容|重启|补发|查询|诊断|审批|故障|告警|下线|deploy|release|rollback|restart|scale|publish|approve|diagnose|notify|remind|intent/i;

const scenario = /\b(?:orders?|notifications?|memberships?|emails?|unsubscribe|reminders?|opt[ _-]?out|dedup\w*)\b|订单|通知|会员|邮件|退订|去重|补发/i;
const disabled = ['plugin-manager', 'tool-plugin-manager', 'tool-cordis', 'session-telemetry-otel',
  'tool-pwsh', 'tool-jobs', 'tool-workflow', 'workflow-ptc', 'ptc-runtime', 'schedule', 'tool-schedule',
  'goal', 'goal-round-driver', 'command-goal', 'tool-goal', 'tool-web', 'tool-ask-user', 'present',
  'deliverable-file-references', 'file-reference-local',
  'action-cards', 'creation-recommendations', 'plugin-recommendations', 'office-kit', 'tool-document',
  'skill-office', 'workspace-dependencies', 'tool-agent-team', 'agent-team', 'mcp-resources'];
const engineering = ['tool-fs', 'tool-fs-search', 'tool-bash'];
const profileSchema = z.array(z.strictObject({
  id: z.string(), disabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional(),
}));

function inspectProfile(file: string, source: string) {
  const failures: string[] = [];
  const fail = (message: string) => failures.push(file + ' ' + message);
  try {
    const rows = profileSchema.parse(parse(source, {
      maxAliasCount: 0, customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (js: string) => ({ js }) }],
    }));
    const rules = new Map(rows.map(row => [row.id, row]));
    if (rules.size !== rows.length) fail('duplicate plugin');
    const hot = file.endsWith('hot-chat.patch.yml');
    for (const name of [...disabled, ...hot ? engineering : []])
      if (rules.get(name)?.disabled !== true) fail(name + ' must be disabled');
    for (const name of ['time-context', 'tool-todo', 'tool-subagent', 'tool-subagent-control', 'tool-subagent-fork',
      'agent-instructions', 'skill-filesystem', 'mcp-manager', ...hot ? [] : engineering])
      if (rules.get(name)?.disabled) fail(name + ' must stay enabled');
    if (!hot && !isDeepStrictEqual(rules.get('tool-bash')?.config, { enableRunInBackground: false }))
      fail('tool-bash configuration drift');
    const configs = {
      'agent-instructions': { maxBytes: 65536, projectRootMarkers: [], instructionFileCandidates: ['AGENTS.md'],
        localInstructionFileCandidates: [] },
      'skill-filesystem': { includeDefaultRoots: false,
        customSkillDirs: { js: 'process.env.BOT_SKILLS_DIR ? [process.env.BOT_SKILLS_DIR] : []' } },
      'mcp-manager': { servers: { detent: { transport: 'streamable-http', url: { js: 'process.env.BOT_MCP_URL' },
        headers: { Authorization: 'Bearer ${credential:BOT_TURN_TOKEN}' } } } },
    };
    for (const [name, config] of Object.entries(configs))
      if (!isDeepStrictEqual(rules.get(name)?.config, config)) fail(name + ' configuration drift');
  } catch { fail('invalid profile'); }
  return failures;
}

function inspectGitlabSql(sql: string, fail: (offset: number) => void) {
  // Preserve offsets through multiline comments for diagnostics in migration files.
  const text = sql.replace(/'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|`(?:``|[^`])*`|\/\*[\s\S]*?\*\/|--(?=\s|$)[^\n]*|#[^\n]*/g,
    token => {
      if (token.startsWith('/*') || token.startsWith('--') || token.startsWith('#')) return ' '.repeat(token.length);
      // A quoted identifier containing whitespace can never match the allowlist.
      return token.replace(/\s/g, '?');
    });
  const ddl = /\bcreate\s+(?:(?:temporary|temp|virtual)\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:(?:\w+|`[^`]+`)\s*\.\s*)?([^\s(;]*)/gi;
  for (const match of text.matchAll(ddl)) {
    const table = match[1].toLowerCase().replace(/^["'`\[]|["'`\]]$/g, '');
    if (!['inbox','approval_proposals','approval_votes'].includes(table)) fail(match.index);
  }
}

export function inspectSource(file: string, source: string) {
  const failures: string[] = [];
  const ledger = file.startsWith('clearinghouse/src/');
  const gitlab = file.startsWith('gitlab/src/');
  const fail = (offset: number, rule: string) => {
    failures.push(file + ':' + source.slice(0, offset).split(/\r?\n/).length + ' ' + rule);
  };
  if (ledger) {
    for (const [regex, rule] of [[domain, 'domain word'], [scheduling, 'active scheduling']] as const) {
      const match = regex.exec(source);
      if (match) fail(match.index, rule);
    }
  }
  if (file.startsWith('runtime/src/')) {
    const match = scenario.exec(source);
    if (match) fail(match.index, 'scenario word');
  }
  const { program, errors } = parseSync(file, source);
  for (const error of errors) fail(error.labels[0]?.start ?? 0, 'syntax ' + error.message);
  const inspectSql = (text: string, offset: number) =>
    inspectGitlabSql(text, index => fail(offset + index, 'forbidden GitLab table'));
  const checkCall = (node: CallExpression | NewExpression) => {
    const callee = node.callee;
    const name = callee.type === 'Identifier' ? callee.name :
      callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : '';
    const arg = node.arguments[0];
    if (!ledger && name === 'RegExp' && arg && intentKeyword.test(source.slice(arg.start, arg.end)))
      fail(node.start, 'intent routing');
    if (!ledger && ['test','exec','match','search','matchAll'].includes(name) &&
        /\b(?:intent|prompt|userIntent|userInput|issueText|issueBody|userMessage)\b/i.test(source.slice(node.start, node.end)))
      fail(node.start, 'intent routing');
    if (name === 'catch' && arg && (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') &&
        arg.body?.type === 'BlockStatement' && !arg.body.body.some(s => s.type !== 'EmptyStatement'))
      fail(node.start, 'empty catch');
  };
  new Visitor({
    Identifier(node) {
      if (/InMemory/i.test(node.name)) fail(node.start, 'InMemory production binding');
      if (ledger && scheduling.test(node.name)) fail(node.start, 'active scheduling');
    },
    CatchClause(node) {
      if (!node.body.body.some(statement => statement.type !== 'EmptyStatement')) fail(node.start, 'empty catch');
    },
    Literal(node) {
      if (!ledger && 'regex' in node && intentKeyword.test(node.regex.pattern)) {
        const locator = /(?:^|\n)[ \t]*(?:同意|approve)[ \t]+(D-[A-F0-9]{8})\b[ \t]*(?=\r?$|\n)/gi;
        if (file !== 'gitlab/src/approvals.ts' || node.regex.pattern !== locator.source) fail(node.start, 'intent routing');
      }
      if (gitlab && typeof node.value === 'string') inspectSql(node.value, node.start);
      if (ledger && typeof node.value === 'string' && scheduling.test(node.value)) fail(node.start, 'active scheduling');
    },
    TemplateLiteral(node) {
      if (gitlab) inspectSql(node.quasis.map(q => q.value.cooked ?? q.value.raw).join('?'), node.start);
    },
    ArrayExpression(node) {
      if (!gitlab) return;
      const values = node.elements.map(e => e?.type === 'Literal' ? e.value :
        e?.type === 'TemplateLiteral' ? e.quasis[0].value.cooked : null);
      if (values.some(v => typeof v === 'string' && v.startsWith('bot::')) && !isDeepStrictEqual(values,
        ['bot::working','bot::waiting-approval','bot::deploying','bot::done','bot::blocked']))
        fail(node.start, 'invalid coarse labels');
    },
    CallExpression: checkCall,
    NewExpression: checkCall,
  }).visit(program);
  return [...new Set(failures)];
}

function scriptText(script: unknown): string {
  if (Array.isArray(script)) return script.map(scriptText).join('\n');
  return typeof script === 'string' ? script : '';
}

function invokesRunnerScript(script: string, file: string) {
  return script.split(/\r?\n/).some(line => {
    const [command, target] = line.trim().split(/\s+/, 2);
    return command === 'node' && target === '/opt/detent-runner/dist/scripts/' + file;
  });
}

export function inspectCi(source: string, options?: { hubMode?: boolean }): string[] {
  const file = '.gitlab-ci.yml';
  const failures: string[] = [];
  try {
    const docs = parseAllDocuments(source);
    if (docs.length !== 2 || docs.some(d => d.errors.length)) throw Error('invalid YAML');
    const [header, ci] = docs.map(doc => doc.toJS({ maxAliasCount: 0 }));
    const name = '^(|[a-z][a-z0-9_-]{0,62})$';
    const inputs = header?.spec?.inputs;
    const regex: Record<string, string> = { resource_scope: '^(|[a-z][a-z0-9_/-]{0,126})$',
      change_digest: '^(|[a-f0-9]{64})$', service: name, target_env: name };
    for (const key of ['purpose','issue_ref','unit_id','grant_id','mr_iid','service','target_env','resource_scope','change_digest']) {
      const input = inputs?.[key];
      if (input?.type !== (key === 'mr_iid' ? 'number' : 'string') ||
          input.default !== (key === 'mr_iid' ? 0 : key === 'purpose' ? 'default' : '') ||
          (regex[key] && input.regex !== regex[key]) || (key === 'service' && 'options' in input))
        failures.push(file + ' invalid input ' + key);
    }
    for (const job of ['independent-verify','protected-execute','scheduled-reconcile','scheduled-evolution-audit','protected-evolution-gate']) {
      const config = ci?.[job];
      if (!config?.id_tokens?.DETENT_OIDC_TOKEN?.aud) failures.push(file + ' missing id_tokens in ' + job);
      if (!options?.hubMode) continue;
      const parent = [config?.extends].flat().includes('.protected') ? ci['.protected'] : undefined;
      const { tags = parent?.tags, artifacts = {} } = config ?? {};
      if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts) ||
          { ...parent?.artifacts, ...artifacts }.access !== 'none')
        failures.push(file + ' invalid artifacts.access in ' + job);
      if (!Array.isArray(tags) || !tags.includes('detent-protected')) failures.push(file + ' invalid tags in ' + job);
      const script = scriptText(config?.script);
      if (!invokesRunnerScript(script, 'run-protected-job.js') || script.includes('scripts/run-protected-job.ts'))
        failures.push(file + ' invalid script in ' + job);
    }
    for (const [job, group] of [['protected-execute', 'effect-$[[ inputs.resource_scope ]]'],
      ['protected-evolution-gate', 'evolution-mr-$[[ inputs.mr_iid ]]']])
      if (ci?.[job]?.resource_group !== group) failures.push(file + ' invalid resource_group in ' + job);
    if (options?.hubMode) {
      const verify = ci?.['verify-hub'];
      if (!verify) failures.push(file + ' missing verify-hub');
      else {
        const sources = new Set(['verify-hub']);
        for (const name of sources)
          for (const parent of [ci[name]?.extends].flat())
            if (typeof parent === 'string') sources.add(parent);
        const jobs = [...sources, 'default'].map(name => ci[name]);
        if (jobs.some(job => job?.id_tokens !== undefined))
          failures.push(file + ' forbidden id_tokens in verify-hub');
        const script = scriptText(verify.script);
        const commands = scriptText([script, ...jobs.map(job => [job?.before_script, job?.after_script])]);
        if (!invokesRunnerScript(script, 'verify-hub-repo.js') ||
            /\b(?:npm\s+(?:ci|t|(?:run(?:-script)?\s+)?(?:test|check|e2e))|vitest|node\s+--test)\b/.test(commands))
          failures.push(file + ' invalid script in verify-hub');
      }
    }
  } catch { failures.push(file + ' invalid YAML'); }
  return failures;
}

export const standingRule = z.strictObject({
  ruleId: z.string().trim().min(1), resourceScope: z.string().min(1), tier: z.literal('T3-A'),
  issuedAt: z.iso.datetime(), expiresAt: z.iso.datetime(), revoked: z.boolean(),
  ttlMinutes: z.int().min(5).max(15), maxPerHour: z.int().positive(), maxPerDay: z.int().positive(),
  maxUnfinishedObservations: z.int().positive(), maxCumulativeImpact: z.number().positive(),
  requires: z.strictObject({
    sourceProven: z.literal(true), buildProven: z.literal(true), deltaAuthority: z.literal(false),
    infoFlowOk: z.literal(true), unknownExternalDependencies: z.literal(0),
    targetCapAndKillSwitchActive: z.literal(true), verificationDepth: z.enum(['V3', 'V4', 'V5']),
    hasPendingReconcile: z.literal(false),
  }),
}).refine(rule => {
  const duration = Date.parse(rule.expiresAt) - Date.parse(rule.issuedAt);
  return duration > 0 && duration <= 30 * 86_400_000;
});

export function readRegularFile(root: string, path: string) {
  const full = join(root, path);
  if (!lstatSync(full).isFile()) throw Error('REGULAR_FILE_REQUIRED');
  return readFileSync(full);
}

export function inspectTrustContracts(root: string): string[] {
  const failures: string[] = [];
  const owners = new Map<string, string>();
  const contracts = globSync('trust/resource-owners/*.{yml,yaml}', { cwd: root });
  if (!contracts.length) failures.push('trust/resource-owners missing contracts');
  for (const path of contracts) {
    try {
      const contract = parseResourceOwnerContract(readRegularFile(root, path).toString('utf8'));
      if (owners.has(contract.resourceScope)) failures.push(path + ' duplicate resource scope');
      owners.set(contract.resourceScope, contract.riskTier);
    } catch { failures.push(path + ' invalid resource owner contract'); }
  }
  const grants = 'trust/authorization/standing-grants.yml';
  try {
    const data = parse(readRegularFile(root, grants).toString('utf8'), { maxAliasCount: 0 });
    const { standingGrants } = z.strictObject({ standingGrants: z.array(standingRule) }).parse(data);
    if (new Set(standingGrants.map(g => g.ruleId)).size !== standingGrants.length ||
        standingGrants.some(g => owners.get(g.resourceScope) !== 'T3-A'))
      failures.push(grants + ' duplicate rule or ineligible scope');
  } catch { failures.push(grants + ' invalid standing grant'); }
  return failures;
}

export function inspectEvolution(root: string, options?: { optional?: boolean }) {
  const failures: string[] = [];
  const files: Record<string, Buffer> = {};
  const candidates = globSync(['skills/**/*.md', 'solutions/*/manifest.json',
    'knowledge/**/*.{yml,yaml}', 'evaluations/**/*.{json,ts,md}'], { cwd: root });
  for (const path of candidates) {
    try { files[path] = readRegularFile(root, path); }
    catch { failures.push(path + ' regular file required'); }
  }
  if (candidates.length || !options?.optional) {
    const result = evaluateEvolutionMr({ changedFiles: Object.keys(files), fileContents: files,
      nowIso: new Date().toISOString() });
    for (const { path, reason } of result.failures) failures.push(path + ' ' + reason);
  }
  for (const path of globSync('solutions/*/src', { cwd: root })) {
    const manifest = join(path, '..', 'manifest.json');
    if (!files[manifest]) failures.push(manifest + ' missing');
  }
  return failures;
}

function inspectGovernance(root: string) {
  const failures = [...inspectTrustContracts(root), ...inspectEvolution(root)];
  const review = '.opencodereview/rule.json';
  try {
    const bytes = readRegularFile(root, review);
    if (bytes.length > 24 * 1024) failures.push(review + ' exceeds 24 KiB');
    const data = JSON.parse(bytes.toString('utf8'));
    if (/\b(?:bot|constitution|policy|sop)\//i.test(JSON.stringify(data))) failures.push(review + ' retired path');
    const { include, rules } = z.object({
      include: z.array(z.string()), rules: z.array(z.object({ path: z.string(), rule: z.string().min(1) })),
    }).parse(data);
    for (const path of ['clearinghouse/**', 'effects/**', 'verification/**', 'runtime/**', 'gitlab/**', 'storage/**',
      'solutions/**', 'trust/**', 'dsh/**', 'skills/**', 'scripts/**', '.gitlab-ci.yml',
      'design.md', 'AGENTS.md', 'docs/**/*.md', '**/*.test.ts'])
      if (!include.includes(path) || !rules.some(rule => rule.path === path)) failures.push(review + ' missing ' + path);
  } catch { failures.push(review + ' invalid configuration'); }
  return failures;
}

export function checkArchitecture(root: string) {
  const failures: string[] = [];
  for (const dir of ['constitution', 'policy', 'sop', 'bot'])
    if (existsSync(join(root, dir))) failures.push(dir + ' retired directory');
  for (const doc of ['docs/CORE.md', 'design.md']) {
    const path = join(root, doc);
    if (!existsSync(path) || !readFileSync(path, 'utf8').includes(maxim)) failures.push(doc + ' missing maxim');
  }
  for (const file of ['dsh/lab.patch.yml', 'dsh/hot-chat.patch.yml', 'dsh/LAB_AGENTS.md']) {
    const path = join(root, file);
    if (!existsSync(path)) { failures.push(file + ' missing'); continue; }
    const source = readFileSync(path, 'utf8');
    if (file.endsWith('.yml')) failures.push(...inspectProfile(file, source));
    else {
      if (!source.trim() || source.trimEnd().split(/\r?\n/).length >= 40) failures.push(file + ' invalid length');
      if (scenario.test(source) || /^\s*(?:\d+[.)、]|步骤|step\s+\d)/im.test(source))
        failures.push(file + ' scenario script');
    }
  }
  const ci = join(root, '.gitlab-ci.yml');
  if (!existsSync(ci)) failures.push('.gitlab-ci.yml missing');
  else failures.push(...inspectCi(readFileSync(ci, 'utf8')));
  failures.push(...inspectGovernance(root));
  for (const file of globSync('gitlab/migrations/*.sql', { cwd: root })) {
    const path = join(root, file);
    if (!lstatSync(path).isFile()) { failures.push(file + ' regular file required'); continue; }
    const sql = readFileSync(path, 'utf8');
    inspectGitlabSql(sql, offset => {
      failures.push(file + ':' + sql.slice(0, offset).split(/\r?\n/).length + ' forbidden GitLab table');
    });
  }
  for (const file of globSync(['{clearinghouse,effects,verification,runtime,gitlab,storage}/src/**/*.ts',
    'solutions/**/src/**/*.ts'], { cwd: root }))
    failures.push(...inspectSource(file, readFileSync(join(root, file), 'utf8')));
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const failures = checkArchitecture(process.cwd());
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else console.log('Detent Next architecture checks passed');
}
