import { existsSync, globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';
import { parseSync, Visitor, type CallExpression, type NewExpression } from 'oxc-parser';

const maxim = '给原版 DSH 接近无限的隔离工程创造力，让它在任务发生时临时发明程序、实验与解决方案；把安全刀刃从“限制 AI 能写什么语言/组合什么积木”彻底转向“限制现实世界实际发生的副作用、信息流与权力增量”。';
const domain = /order|notification|membership|email|opt_out|unsubscribe|reminder|container|canary|image_digest|kube|jumpserver|订单|通知|会员|容器/i;
const scheduling = /setTimeout|setInterval|setImmediate|timers?|next[_-]?step|dag[_-]?edges?/i;
const intentKeyword = /发布|上线|回滚|部署|扩容|重启|补发|查询|诊断|审批|故障|告警|下线|deploy|release|rollback|restart|scale|publish|approve|diagnose|notify|remind|intent/i;

const scenario = /\b(?:orders?|notifications?|memberships?|emails?|unsubscribe|reminders?|opt[ _-]?out|dedup\w*)\b|订单|通知|会员|邮件|退订|去重|补发/i;
const disabled = ['plugin-manager', 'tool-plugin-manager', 'tool-cordis', 'session-telemetry-otel',
  'tool-pwsh', 'tool-jobs', 'tool-workflow', 'workflow-ptc', 'ptc-runtime', 'schedule', 'tool-schedule',
  'goal', 'goal-round-driver', 'command-goal', 'tool-goal', 'tool-web', 'tool-ask-user', 'present',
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
    for (const name of ['tool-todo', 'tool-subagent', 'tool-subagent-control', 'tool-subagent-fork',
      'agent-instructions', 'skill-filesystem', 'mcp-manager', ...hot ? [] : engineering])
      if (rules.get(name)?.disabled) fail(name + ' must stay enabled');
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

export function inspectSource(file: string, source: string) {
  const failures: string[] = [];
  const ledger = file.startsWith('clearinghouse/src/');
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
        arg.body?.type === 'BlockStatement' && !arg.body.body.length) fail(node.start, 'empty catch');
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
      if (!ledger && 'regex' in node && intentKeyword.test(node.regex.pattern)) fail(node.start, 'intent routing');
      if (ledger && typeof node.value === 'string' && scheduling.test(node.value)) fail(node.start, 'active scheduling');
    },
    CallExpression: checkCall,
    NewExpression: checkCall,
  }).visit(program);
  return [...new Set(failures)];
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
  for (const file of globSync('{clearinghouse,effects,verification,runtime}/src/**/*.ts', { cwd: root }))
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
