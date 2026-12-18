import { existsSync, globSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync, Visitor, type CallExpression, type NewExpression } from 'oxc-parser';

const kernelVendors = /\b(?:jumpserver|jms|koko|argocd|argo_cd|gitlab_ops|gitlabops|jenkins|harbor|feishu|lark|helm|ansible)(?=\b|_|v[0-9]|observer|target|client|action|connection|source|manifest|adapter|query|runner|reader)/i;
const pureKernelPaths = /^executor\/(?:adapters|exchange|relay)\/|^executor\/(?:plan|hub|observe|execution|proposals|service|change|seal|policy-eval)\.ts$|^executor\/connectors\/registry\.ts$/;
const strictVendors = /\b(?:jumpserver|jms|koko|argocd|argo_cd|gitlab|github|jenkins|harbor|feishu|lark|helm|ansible)(?=\b|_|v[0-9]|observer|target|client|action|connection|source|manifest|adapter|query|runner|reader)/i;
const domain = /order(?!\s+by\b)|notification|membership|email|opt_out|unsubscribe|reminder|container|canary|image_digest|kube|jumpserver|kafka|gitlab|deploy|订单|通知|会员|容器|灰度|发布/i;
const active = /setTimeout|setInterval|setImmediate|timers?|next[_-]?step|dag[_-]?edges?|workflow|scheduler|node:(?:https?|net|child_process)|\bfetch\s*\(/i;
const keyword = /发布|上线|回滚|部署|扩容|重启|补发|查询|诊断|审批|故障|告警|下线|deploy|release|rollback|restart|scale|publish|approve|diagnose|notify|remind|intent/i;
const input = /\b(?:intent|prompt|userIntent|userInput|issueText|issueBody|userMessage|message|text)\b/i;

export function inspectSource(file: string, source: string) {
  const failures = new Set<string>();
  function fail(offset: number, reason: string) {
    failures.add(file + ':' + source.slice(0, offset).split('\n').length + ' ' + reason);
  }
  if (file.startsWith('executor/')) {
    const vendor = kernelVendors.exec(source);
    if (vendor) fail(vendor.index, 'vendor coupling in kernel');
    const strict = pureKernelPaths.test(file) && strictVendors.exec(source);
    if (strict) fail(strict.index, 'vendor coupling in pure kernel');
  }
  if (file.startsWith('clearinghouse/')) {
    for (const [pattern, reason] of [[domain, 'domain word'], [active, 'active scheduling']] as const) {
      const match = pattern.exec(source);
      if (match) fail(match.index, reason);
    }
  }
  if (file.endsWith('.sql')) return [...failures];

  const { program, errors } = parseSync(file, source);
  for (const error of errors) fail(error.labels[0]?.start ?? 0, 'syntax ' + error.message);
  function inspectCall(node: CallExpression | NewExpression) {
    const { callee, arguments: [arg] } = node;
    const name = callee.type === 'Identifier' ? callee.name :
      callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : '';
    const expression = source.slice(node.start, node.end);
    if ((name === 'RegExp' && keyword.test(expression)) ||
        (['test', 'exec', 'match', 'matchAll', 'search'].includes(name) && input.test(expression)) ||
        (['includes', 'startsWith', 'endsWith', 'indexOf'].includes(name) && input.test(expression) && keyword.test(expression)))
      fail(node.start, 'intent routing');
    if (name === 'catch' && (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') &&
        arg.body?.type === 'BlockStatement' && arg.body.body.every(s => s.type === 'EmptyStatement'))
      fail(node.start, 'empty catch');
  }
  new Visitor({
    Identifier(node) {
      if (/InMemory/i.test(node.name)) fail(node.start, 'InMemory production binding');
    },
    CatchClause(node) {
      if (node.body.body.every(s => s.type === 'EmptyStatement')) fail(node.start, 'empty catch');
    },
    Literal(node) {
      if ('regex' in node && keyword.test(node.regex.pattern)) fail(node.start, 'intent routing');
    },
    BinaryExpression(node) {
      const expression = source.slice(node.start, node.end);
      if (/^!?===?$/.test(node.operator) && input.test(expression) && keyword.test(expression))
        fail(node.start, 'intent routing');
    },
    CallExpression: inspectCall,
    NewExpression: inspectCall,
  }).visit(program);
  return [...failures];
}

export function checkArchitecture(root: string) {
  const failures: string[] = [];
  for (const file of ['design.md', 'docs/CORE.md', 'docs/DESIGN_SYSTEM.md', 'AGENTS.md']) {
    const path = join(root, file);
    if (!existsSync(path) || !lstatSync(path).isFile() || !readFileSync(path, 'utf8').trim())
      failures.push(file + ' missing or empty');
  }
  const sources = ['{storage,clearinghouse,effects,runtime,gitlab}/src/**/*.ts', 'clearinghouse/migrations/**/*.sql',
    '{colleague,executor,channels,scripts}/**/*.ts'];
  for (const file of globSync(sources, { cwd: root, exclude: ['**/tests/**', '**/*.test.ts', 'scripts/lint-guard.ts'] }))
    failures.push(...inspectSource(file, readFileSync(join(root, file), 'utf8')));
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const failures = checkArchitecture(process.cwd());
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  }
}
