import { existsSync, globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync, Visitor, type CallExpression, type NewExpression } from 'oxc-parser';

const maxim = '给原版 DSH 接近无限的隔离工程创造力，让它在任务发生时临时发明程序、实验与解决方案；把安全刀刃从“限制 AI 能写什么语言/组合什么积木”彻底转向“限制现实世界实际发生的副作用、信息流与权力增量”。';
const domain = /order|notification|membership|email|opt_out|unsubscribe|reminder|container|canary|image_digest|kube|jumpserver|订单|通知|会员|容器/i;
const scheduling = /setTimeout|setInterval|setImmediate|timers?|next[_-]?step|dag[_-]?edges?/i;
const intentKeyword = /发布|上线|回滚|部署|扩容|重启|补发|查询|诊断|审批|故障|告警|下线|deploy|release|rollback|restart|scale|publish|approve|diagnose|notify|remind|intent/i;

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
  for (const file of globSync('{clearinghouse,effects,verification}/src/**/*.ts', { cwd: root }))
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
