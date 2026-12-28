import { existsSync, globSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSync, Visitor, type ArrowFunctionExpression, type Function as FunctionNode, type Node } from 'oxc-parser';

const allowedKnipEntries = [
  /^channels\/(?:\*|[a-z0-9_-]+)\/main\.ts$/,
  /^executor\/(?:main\.ts|lab\/detent-cli\.mjs)$/,
  /^effects\/src\/kill-switch-server\.ts$/,
  /^runtime\/src\/runtime\/main\.ts$/,
  /^scripts\/(?:\*|[a-z0-9_-]+)\.ts$/,
  /^colleague\/soul\.ts$/,
  /^colleague\/engineering\/(?:\*|[a-z0-9_-]+)\.ts$/,
];

export function inspectKnipConfig(raw: string): string[] {
  let config: unknown;
  try { config = JSON.parse(raw); } catch { return ['knip.json invalid JSON']; }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return ['knip.json must be a JSON object'];
  const { entry, ignoreDependencies = [] } = config as { entry?: unknown; ignoreDependencies?: unknown };
  const failures: string[] = [];
  if (!Array.isArray(entry) || entry.some(e => typeof e !== 'string')) {
    failures.push('knip.json entry must be an array of strings');
  } else {
    for (const path of entry) {
      if (/(?:^|\/)index\.ts$/.test(path))
        failures.push('knip.json entry "' + path + '" library barrel not allowed');
      else if (!allowedKnipEntries.some(re => re.test(path)))
        failures.push('knip.json entry "' + path + '" is not an allowed process or dynamic Cordis entry');
    }
  }
  if (!Array.isArray(ignoreDependencies) || ignoreDependencies.some(d => typeof d !== 'string'))
    failures.push('knip.json ignoreDependencies must be an array of strings');
  else if (ignoreDependencies.includes('cron-parser'))
    failures.push('knip.json ignoreDependencies must not contain cron-parser');
  return failures;
}

const vendors = /(?:^|[^a-z0-9])(?:order_?api|jump_?server|argo_?cd|helm|ansible)(?=$|[^a-z0-9])/i;
const gitProviders = /(?:^|[^a-z0-9])git_?(?:lab|hub)(?=$|[^a-z0-9])/i;
const buildVendors = /(?:^|[^a-z0-9])(?:jenkins|harbor)(?=$|[^a-z0-9])/i;
const rawCredential = /^(?:GITLAB_(?:WRITE|READ)_TOKEN$|(?:DETENT_\w+_)?MYSQL_|DETENT_KEYRING(?:_|$)|JMS_|(?:\w+_)?API_KEY$)/;
const promptSpoiler = /Use numeric repo IDs|without registering a CI watch|Do not submit a merge_mr approval card|grouped by status and items > 64|single-page and multi-page|independently read live \/healthz via order_k8s_http/i;
const credentialKey = /(?:password|passwd|secret|passphrase|token|api[_-]?key|private[_-]?key|credential|cookie|authorization)/i;
const englishPhrase = /[a-z]{3,}\s+[a-z]{3,}/;

function hasStub(text: string) {
  return /\b(?:TODO|FIXME)\b/.test(text) || /\bnot\s+implemented\b(?!\s+by\b)/i.test(text) ||
    /^\s*\*?\s*placeholder\s*(?:$|[:—-])/im.test(text);
}

function staticKey(key: Node, computed: boolean): string | undefined {
  if (!computed && key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (key.type === 'TemplateLiteral' && !key.expressions.length) return key.quasis[0].value.cooked ?? undefined;
}

function unwrap(node: Node): Node {
  while (node.type === 'TSNonNullExpression' || node.type === 'TSAsExpression' ||
      node.type === 'TSSatisfiesExpression' || node.type === 'ChainExpression') node = node.expression;
  return node;
}

function isMember(node: Node, key: string, owner?: string) {
  node = unwrap(node);
  return node.type === 'MemberExpression' && staticKey(node.property, node.computed) === key &&
    (!owner || (node.object.type === 'Identifier' && node.object.name === owner));
}

function checksDashPrefix(node: Node): boolean {
  node = unwrap(node);
  if (node.type === 'LogicalExpression') return checksDashPrefix(node.left) || checksDashPrefix(node.right);
  if (node.type !== 'CallExpression' || !isMember(node.callee, 'startsWith')) return false;
  const [prefix] = node.arguments;
  return prefix?.type === 'Literal' && prefix.value === '-';
}

function stringifiedRepo(node: Node) {
  node = unwrap(node);
  return node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'String' &&
    node.arguments.length === 1 && isMember(node.arguments[0], 'repo');
}

function isNullish(node: Node) {
  node = unwrap(node);
  return (node.type === 'Identifier' && node.name === 'undefined') ||
    (node.type === 'Literal' && node.value === null) || (node.type === 'UnaryExpression' && node.operator === 'void');
}

function hasEnglishPhrase(node: Node): boolean {
  node = unwrap(node);
  if (node.type === 'BinaryExpression' && node.operator === '+')
    return hasEnglishPhrase(node.left) || hasEnglishPhrase(node.right);
  if (node.type === 'TemplateLiteral')
    return node.quasis.some(q => englishPhrase.test(q.value.cooked ?? q.value.raw));
  return node.type === 'Literal' && typeof node.value === 'string' && englishPhrase.test(node.value);
}

export function inspectSource(file: string, source: string): string[] {
  const failures = new Set<string>();
  function fail(offset: number, reason: string) {
    failures.add(file + ':' + source.slice(0, offset).split('\n').length + ' ' + reason);
  }
  const test = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
  const boundary = !test && /^(?:gitlab\/src|channels|executor)\//.test(file);
  const colleague = file.startsWith('colleague/');
  const ledger = file.startsWith('clearinghouse/');
  const gateway = file.startsWith('executor/gateway/');
  const channel = /^channels\/(?:engine|approvals)\.ts$/.test(file);
  const parserGuard = boundary || (!test && colleague);
  const executor = !test && file.startsWith('executor/');
  const searchGuard = !test && /^(?:colleague|executor|channels)\//.test(file);
  const errorGuard = !test && /^(?:channels|executor\/(?:gateway|lab)|colleague)\//.test(file);
  const e2eCase = file.startsWith('e2e/cases/');

  function checkVendor(text: string, offset: number) {
    if (!ledger && !gateway && !channel) return;
    // Split camel-case names such as GitLabClient without banning words like helmet.
    const words = text.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2');
    if (vendors.test(words) || (!gateway && gitProviders.test(words)) ||
        (ledger ? /(?:^|[^a-z0-9])ko_?ko(?=$|[^a-z0-9])/i.test(words) : buildVendors.test(words)))
      fail(offset, 'vendor coupling in ' + (ledger ? 'clearinghouse' : gateway ? 'gateway' : 'shared channel layer'));
  }
  if (file.endsWith('.sql')) {
    let offset = 0;
    for (const line of source.split('\n')) {
      checkVendor(line, offset);
      offset += line.length + 1;
    }
    return [...failures];
  }

  const { program, comments, errors } = parseSync(file, source, { preserveParens: false });
  for (const error of errors) fail(error.labels[0]?.start ?? 0, 'syntax ' + error.message);
  for (const comment of comments) if (hasStub(comment.value)) fail(comment.start, 'stub marker');

  function checkName(name: string, offset: number) {
    checkVendor(name, offset);
    if (ledger && /^(?:setTimeout|setInterval|setImmediate)$/.test(name)) fail(offset, 'active scheduling');
    if (boundary && name.includes('ALLOW_UNVERIFIED_RELOAD')) fail(offset, 'ALLOW_UNVERIFIED_RELOAD escape hatch');
  }
  function checkText(value: string, offset: number) {
    checkName(value, offset);
    if (e2eCase && promptSpoiler.test(value)) fail(offset, 'E2E prompt crutch or answer spoiler forbidden');
    if (hasStub(value)) fail(offset, 'stub marker');
    if (ledger && /^node:(?:https?|net|child_process)(?:\/|$)/.test(value)) fail(offset, 'network or process access');
  }
  function checkImport(path: string) {
    if (file.endsWith('.test.ts') && !file.endsWith('.integration.test.ts') && path.includes('mysql-harness'))
      failures.add(file + ' imports mysql-harness but is not named *.integration.test.ts');
  }
  function checkCredential(key: string | undefined, offset: number) {
    if (key && rawCredential.test(key)) fail(offset, 'raw credential read in colleague');
  }
  function checkDestructuring(pattern: Node, value: Node | null) {
    if (!colleague || pattern.type !== 'ObjectPattern' || !value || !isMember(value, 'env', 'process')) return;
    for (const prop of pattern.properties)
      if (prop.type === 'Property') checkCredential(staticKey(prop.key, prop.computed), prop.start);
  }
  const functions: (FunctionNode | ArrowFunctionExpression)[] = [];
  const callbacks = new WeakMap<Node, 'find' | 'filter' | 'catch'>();
  function enterFunction(node: FunctionNode | ArrowFunctionExpression) { functions.push(node); }
  function exitFunction() { functions.pop(); }
  let catchDepth = 0;
  function inCatch() { return catchDepth > 0 || functions.some(fn => callbacks.get(fn) === 'catch'); }
  function checkMessage(receiver: Node, value: Node, offset: number) {
    if (isMember(receiver, 'message') && hasEnglishPhrase(value))
      fail(offset, 'raw English error.message matching forbidden; normalize to uppercase error code at adapter boundary');
  }
  new Visitor({
    FunctionDeclaration: enterFunction, 'FunctionDeclaration:exit': exitFunction,
    FunctionExpression: enterFunction, 'FunctionExpression:exit': exitFunction,
    ArrowFunctionExpression: enterFunction, 'ArrowFunctionExpression:exit': exitFunction,
    Identifier(node) {
      checkName(node.name, node.start);
      if (boundary && node.name === 'resolveAudience') fail(node.start, 'fail-open resolveAudience forbidden');
      if (boundary && /InMemory/i.test(node.name)) fail(node.start, 'InMemory production binding');
    },
    Literal(node) {
      if (typeof node.value === 'string') checkText(node.value, node.start);
      if ('regex' in node) {
        checkVendor(node.regex.pattern, node.start);
        if (parserGuard && node.regex.flags.includes('y'))
          fail(node.start, 'sticky regex lexer forbidden; use an established AST parser');
        if (boundary && credentialKey.test(node.regex.pattern) &&
            functions.some(fn => callbacks.get(fn) === 'filter'))
          fail(node.start, 'silent credential key deletion in filter() forbidden; preserve key and mask value');
      }
    },
    TemplateElement(node) { checkText(node.value.cooked ?? node.value.raw, node.start); },
    MemberExpression(node) {
      const key = staticKey(node.property, node.computed);
      if (boundary && node.computed && key === 'resolveAudience') fail(node.start, 'fail-open resolveAudience forbidden');
      if (colleague && isMember(node.object, 'env', 'process')) checkCredential(key, node.start);
    },
    VariableDeclarator(node) { checkDestructuring(node.id, node.init); },
    AssignmentExpression(node) { checkDestructuring(node.left, node.right); },
    CatchClause(node) {
      catchDepth++;
      if (node.body.body.every(s => s.type === 'EmptyStatement')) fail(node.start, 'empty catch');
    },
    'CatchClause:exit'() { catchDepth--; },
    BinaryExpression(node) {
      if (node.operator !== '===' && node.operator !== '!==') return;
      const { left, right } = node;
      if (errorGuard && inCatch()) {
        checkMessage(left, right, node.start);
        checkMessage(right, left, node.start);
      }
      if (!test && gateway && !isNullish(left) && !isNullish(right) &&
          (isMember(left, 'repo') || isMember(right, 'repo') || stringifiedRepo(left) || stringifiedRepo(right)))
        fail(node.start, 'raw .repo equality forbidden in gateway; use matchesRepoIdentity');
    },
    UnaryExpression(node) {
      const fn = functions.at(-1);
      if (node.operator === '!' && fn && callbacks.get(fn) === 'find' && checksDashPrefix(node.argument))
        fail(node.start, 'flag-blind subcommand .find(!startsWith("-")) forbidden');
    },
    CallExpression(node) {
      const { callee, arguments: [arg] } = node;
      const name = callee.type === 'MemberExpression' ? staticKey(callee.property, callee.computed)
        : callee.type === 'Identifier' ? callee.name : undefined;
      if (ledger && name === 'fetch') fail(node.start, 'network or process access');
      if (name === 'catch' && (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') &&
          arg.body?.type === 'BlockStatement' && arg.body.body.every(s => s.type === 'EmptyStatement'))
        fail(node.start, 'empty catch');
      if (callee.type !== 'MemberExpression') return;
      if (parserGuard && functions.at(-1)?.generator && isMember(callee, 'parse', 'JSON') &&
          arg?.type === 'CallExpression' && (isMember(arg.callee, 'slice') || isMember(arg.callee, 'substring')))
        fail(node.start, 'stream JSON brace scraper forbidden');
      if (!arg) return;
      if (errorGuard && name === 'catch') callbacks.set(unwrap(arg), 'catch');
      if (executor && name === 'find') callbacks.set(unwrap(arg), 'find');
      if (boundary && name === 'filter' && callee.object.type === 'CallExpression' &&
          isMember(callee.object.callee, 'entries', 'Object')) callbacks.set(unwrap(arg), 'filter');
      if (searchGuard && name === 'split' && arg.type === 'Literal' && 'regex' in arg &&
          arg.regex.pattern.includes('[^\\p{L}'))
        fail(node.start, 'CJK-blind \\p{L} split tokenizer forbidden; use Intl.Segmenter');
      if (errorGuard && (name === 'includes' || name === 'startsWith') && inCatch())
        checkMessage(callee.object, arg, node.start);
    },
    ImportDeclaration(node) { checkImport(node.source.value); },
    ExportNamedDeclaration(node) { if (node.source) checkImport(node.source.value); },
    ExportAllDeclaration(node) { checkImport(node.source.value); },
    ImportExpression(node) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') checkImport(node.source.value);
    },
  }).visit(program);
  return [...failures];
}

export function checkArchitecture(root: string): string[] {
  const failures: string[] = [];
  for (const file of ['design.md', 'docs/CORE.md', 'docs/DESIGN_SYSTEM.md', 'AGENTS.md', 'knip.json']) {
    const path = join(root, file);
    if (!existsSync(path) || !lstatSync(path).isFile() || !readFileSync(path, 'utf8').trim())
      failures.push(file + ' missing or empty');
    else if (file === 'knip.json') failures.push(...inspectKnipConfig(readFileSync(path, 'utf8')));
  }
  const sources = ['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}', 'clearinghouse/migrations/**/*.sql'];
  const exclude = ['**/node_modules/**', 'dist/**', 'coverage/**', 'tmp/**'];
  for (const file of globSync(sources, { cwd: root, exclude }))
    failures.push(...inspectSource(file, readFileSync(join(root, file), 'utf8')));
  return failures;
}

if (import.meta.main) {
  const failures = checkArchitecture(process.cwd());
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  }
}
