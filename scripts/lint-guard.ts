import { existsSync, globSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync, Visitor, type CallExpression, type NewExpression } from 'oxc-parser';

const kernelVendors = /\b(?:jumpserver|jms|koko|argocd|argo_cd|gitlab_ops|gitlabops|jenkins|harbor|feishu|lark|helm|ansible)(?=\b|_|v[0-9]|observer|target|client|action|connection|source|manifest|adapter|query|runner|reader)/i;
const pureKernelPaths = /^executor\/(?:adapters|exchange|relay)\/|^executor\/(?:hub|observe|execution|proposals|service|change|seal|policy-eval)\.ts$|^executor\/connectors\/registry\.ts$/;
const vendorNeutralChannelPaths = /^channels\/(?:engine|approvals)\.ts$/;
const strictVendors = /\b(?:jumpserver|jms|koko|argocd|argo_cd|gitlab|github|jenkins|harbor|feishu|lark|helm|ansible)(?=\b|_|v[0-9]|observer|target|client|action|connection|source|manifest|adapter|query|runner|reader)/i;
const domain = /order(?!\s+by\b)|notification|membership|email|opt_out|unsubscribe|reminder|container|canary|image_digest|kube|jumpserver|kafka|gitlab|deploy|订单|通知|会员|容器|灰度|发布/i;
const active = /setTimeout|setInterval|setImmediate|timers?|next[_-]?step|dag[_-]?edges?|workflow|scheduler|node:(?:https?|net|child_process)|\bfetch\s*\(/i;
const keyword = /发布|上线|回滚|部署|扩容|重启|补发|查询|诊断|审批|故障|告警|下线|deploy|release|rollback|restart|scale|publish|approve|diagnose|notify|remind|intent/i;
const input = /\b(?:intent|prompt|userIntent|userInput|issueText|issueBody|userMessage|message|text)\b/i;
const allowedKnipEntries = [
  /^channels\/(?:\*|[a-z0-9_-]+)\/main\.ts$/,
  /^executor\/main\.ts$/,
  /^effects\/src\/kill-switch-server\.ts$/,
  /^runtime\/src\/runtime\/main\.ts$/,
  /^scripts\/(?:\*|[a-z0-9_-]+)\.ts$/,
  /^colleague\/soul\.ts$/,
  /^colleague\/engineering\/(?:\*|[a-z0-9_-]+)\.ts$/,
];
const targetConnectorModule = /(?:^|\/)connectors\/target(?:\.[cm]?[jt]s)?$/;
const reloadEscapeHatch = /ALLOW_UNVERIFIED_RELOAD/;
const taskMarker = /\b(?:TODO|FIXME)\b/;
const notImplemented = /\bnot implemented\b/i;
const externalNotImplemented = /\bnot implemented by\b/i;
const placeholderMarker = /^\s*placeholder(?:\s+(?:only|value|impl|implementation|stub))?\s*$/i;
const placeholderProse = /\b(?:is|as)\s+a\s+placeholder\b|\bplaceholder\s+(?:implementation|stub|only|for)\b/i;
const placeholderCommentStart = /^\s*\*?\s*placeholder(?:\s*[:—-]|$|\s+(?:only|value|impl|implementation|stub|for)\b)/im;

function isStubMarker(text: string, isComment: boolean): boolean {
  if (taskMarker.test(text)) return true;
  if (notImplemented.test(text) && !externalNotImplemented.test(text)) return true;
  if (placeholderProse.test(text)) return true;
  return isComment ? placeholderCommentStart.test(text) : placeholderMarker.test(text);
}

export function inspectKnipConfig(raw: string): string[] {
  const failures: string[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) {
    return ['knip.json invalid JSON: ' + (err instanceof Error ? err.message : String(err))];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return ['knip.json must be a JSON object'];
  const config = parsed as { entry?: unknown; ignoreDependencies?: unknown };
  if (!Array.isArray(config.entry) || config.entry.some(e => typeof e !== 'string')) {
    failures.push('knip.json entry must be an array of strings');
  } else {
    for (const entry of config.entry as string[]) {
      if (/(?:^|\/)index\.ts$/.test(entry))
        failures.push('knip.json entry "' + entry + '" library barrel not allowed');
      else if (!allowedKnipEntries.some(re => re.test(entry)))
        failures.push('knip.json entry "' + entry + '" is not an allowed process or dynamic Cordis entry');
    }
  }
  if (config.ignoreDependencies !== undefined) {
    if (!Array.isArray(config.ignoreDependencies) || config.ignoreDependencies.some(d => typeof d !== 'string'))
      failures.push('knip.json ignoreDependencies must be an array of strings');
    else if ((config.ignoreDependencies as string[]).includes('cron-parser'))
      failures.push('knip.json ignoreDependencies must not contain cron-parser');
  }
  return failures;
}

const legacyDsl = /evaluateExpr|\$fromStep|\$runtimeFact|prepareComposite|runComposite|evaluateDeclarativePolicy|DeclarativePolicyRule|hubPlans|hubPolicies|prepare_plan|observe_plan|parseAdapterManifest|adapterManifest|OperationAdapterManifest|forEachResource|forEachInput|stopWhen|materializeStep|compositeStatus|containsValueBindings|resolveValueBindings|PolicyTimeWindow|\$(?:concat|eq|all|any|gte|timestamp|observed|read|step|input|resource|item|task|meta|state)\b/;
const cutoverRoots = /^(?:executor|channels|colleague|runtime|examples\/hub-presets)\//;
function inspectDsl(file: string, source: string) {
  if (!cutoverRoots.test(file) || !/\.(?:ts|m?js)$/.test(file)) return [];
  const match = legacyDsl.exec(source);
  return match ? [file + ':' + source.slice(0, match.index).split('\n').length + ' forbidden DSL ' + match[0]] : [];
}

export function inspectSource(file: string, source: string) {
  const failures = new Set<string>(inspectDsl(file, source));
  function fail(offset: number, reason: string) {
    failures.add(file + ':' + source.slice(0, offset).split('\n').length + ' ' + reason);
  }
  if (file.startsWith('executor/')) {
    const vendor = kernelVendors.exec(source);
    if (vendor) fail(vendor.index, 'vendor coupling in kernel');
    const strict = pureKernelPaths.test(file) && strictVendors.exec(source);
    if (strict) fail(strict.index, 'vendor coupling in pure kernel');
  }
  if (vendorNeutralChannelPaths.test(file)) {
    const strict = strictVendors.exec(source);
    if (strict) fail(strict.index, 'vendor coupling in shared channel layer');
  }
  if (file.startsWith('clearinghouse/')) {
    for (const [pattern, reason] of [[domain, 'domain word'], [active, 'active scheduling']] as const) {
      const match = pattern.exec(source);
      if (match) fail(match.index, reason);
    }
  }
  if (file.endsWith('.sql')) return [...failures];

  const { program, comments, errors } = parseSync(file, source);
  for (const error of errors) fail(error.labels[0]?.start ?? 0, 'syntax ' + error.message);
  for (const comment of comments)
    if (isStubMarker(comment.value, true)) fail(comment.start, 'placeholder/stub marker');
  const inChannels = file.startsWith('channels/') || file === 'executor/main.ts';
  const production = !file.includes('/tests/') && !file.endsWith('.test.ts');
  const audienceBoundary = /^(?:gitlab\/src|channels|executor)\//.test(file);
  const baselineContractOffsets = new Set<number>();
  function inspectCall(node: CallExpression | NewExpression) {
    const { callee, arguments: [arg] } = node;
    const name = callee.type === 'Identifier' ? callee.name :
      callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : '';
    if (production && file.startsWith('channels/') && node.type === 'NewExpression' && name === 'Seals') {
      let options = node.arguments[2];
      while (options?.type === 'TSAsExpression' || options?.type === 'TSSatisfiesExpression' ||
          options?.type === 'ParenthesizedExpression') options = options.expression;
      if (options?.type === 'ObjectExpression') {
        const keys = new Set(options.properties.map(prop => {
          if (prop.type !== 'Property') return;
          if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name;
          if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
        }));
        if (keys.has('backend') && !keys.has('artifactStore'))
          fail(node.start, 'Seals with backend in channels requires artifactStore');
      }
    }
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
    ObjectExpression(node) {
      if (!inChannels) return;
      const keys = new Set<string>();
      let contractValueOffset: number | undefined;
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue;
        const key = prop.computed ? undefined :
          prop.key.type === 'Identifier' ? prop.key.name :
            prop.key.type === 'Literal' && typeof prop.key.value === 'string' ? prop.key.value : undefined;
        if (!key) continue;
        keys.add(key);
        if (key === 'contract' && prop.value.type === 'Literal' && prop.value.value === 'detent-cas-v1')
          contractValueOffset = prop.value.start;
      }
      if (contractValueOffset !== undefined && keys.has('version') && keys.has('stop') && keys.has('stopVerified'))
        baselineContractOffsets.add(contractValueOffset);
    },
    ImportDeclaration(node) {
      if (!inChannels || !targetConnectorModule.test(node.source.value)) return;
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ImportNamespaceSpecifier')
          fail(specifier.start, 'detent-cas-v1 gateway coupling in channels');
        if (specifier.type === 'ImportSpecifier') {
          const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
          if (imported === 'gateway' || imported === 'targetHandler')
            fail(specifier.start, 'detent-cas-v1 gateway coupling in channels');
        }
      }
    },
    ImportExpression(node) {
      if (inChannels && node.source.type === 'Literal' && typeof node.source.value === 'string' &&
          targetConnectorModule.test(node.source.value))
        fail(node.start, 'detent-cas-v1 gateway coupling in channels');
    },
    ExportAllDeclaration(node) {
      if (inChannels && targetConnectorModule.test(node.source.value))
        fail(node.start, 'detent-cas-v1 gateway coupling in channels');
    },
    ExportNamedDeclaration(node) {
      if (!inChannels || !node.source || !targetConnectorModule.test(node.source.value)) return;
      for (const specifier of node.specifiers) {
        const local = specifier.local.type === 'Identifier' ? specifier.local.name : specifier.local.value;
        if (local === 'gateway' || local === 'targetHandler')
          fail(specifier.start, 'detent-cas-v1 gateway coupling in channels');
      }
    },
    Identifier(node) {
      if (audienceBoundary && node.name === 'resolveAudience') fail(node.start, 'fail-open resolveAudience forbidden');
      if (/InMemory/i.test(node.name)) fail(node.start, 'InMemory production binding');
      if (reloadEscapeHatch.test(node.name)) fail(node.start, 'ALLOW_UNVERIFIED_RELOAD escape hatch');
    },
    CatchClause(node) {
      if (node.body.body.every(s => s.type === 'EmptyStatement')) fail(node.start, 'empty catch');
    },
    Literal(node) {
      if ('regex' in node && keyword.test(node.regex.pattern)) fail(node.start, 'intent routing');
      if ('value' in node && typeof node.value === 'string') {
        if (reloadEscapeHatch.test(node.value)) fail(node.start, 'ALLOW_UNVERIFIED_RELOAD escape hatch');
        if (inChannels && node.value.includes('detent-cas-v1') && !baselineContractOffsets.has(node.start))
          fail(node.start, 'detent-cas-v1 gateway coupling in channels');
        if (isStubMarker(node.value, false)) fail(node.start, 'placeholder/stub marker');
      }
    },
    TemplateElement(node) {
      const value = node.value.cooked ?? node.value.raw;
      if (reloadEscapeHatch.test(value)) fail(node.start, 'ALLOW_UNVERIFIED_RELOAD escape hatch');
      if (inChannels && value.includes('detent-cas-v1'))
        fail(node.start, 'detent-cas-v1 gateway coupling in channels');
      if (isStubMarker(value, false)) fail(node.start, 'placeholder/stub marker');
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
  const knipPath = join(root, 'knip.json');
  if (!existsSync(knipPath) || !lstatSync(knipPath).isFile())
    failures.push('knip.json missing');
  else failures.push(...inspectKnipConfig(readFileSync(knipPath, 'utf8')));
  const sources = ['{storage,clearinghouse,effects,runtime,gitlab}/src/**/*.ts', '{clearinghouse,executor}/migrations/**/*.sql',
    '{colleague,executor,channels,scripts}/**/*.ts'];
  const inspected = new Set(globSync(sources, { cwd: root, exclude: ['**/tests/**', '**/*.test.ts', 'scripts/lint-guard.ts'] }));
  for (const file of inspected) failures.push(...inspectSource(file, readFileSync(join(root, file), 'utf8')));
  const cutover = '{executor,channels,colleague,runtime,examples/hub-presets}/**/*.{ts,mjs,js}';
  for (const file of globSync(cutover, { cwd: root }))
    if (!inspected.has(file)) failures.push(...inspectDsl(file, readFileSync(join(root, file), 'utf8')));
  for (const file of globSync('examples/hub-presets/**/*.{yml,yaml,json}', { cwd: root })) {
    if (/\/(?:plans|policies)\//.test(file) ||
        /\/adapters\//.test(file) && !file.endsWith('/connections.example.json'))
      failures.push(file + ' forbidden DSL file');
  }
  const tests = '{clearinghouse,effects,runtime,gitlab,storage,scripts,colleague,executor,channels}/**/*.test.ts';
  for (const file of globSync(tests, { cwd: root })) {
    if (file.endsWith('.integration.test.ts')) continue;
    const { program } = parseSync(file, readFileSync(join(root, file), 'utf8'));
    let usesMysqlHarness = false;
    new Visitor({
      ImportDeclaration(node) { if (node.source.value.includes('mysql-harness')) usesMysqlHarness = true; },
      ExportNamedDeclaration(node) { if (node.source?.value.includes('mysql-harness')) usesMysqlHarness = true; },
      ExportAllDeclaration(node) { if (node.source.value.includes('mysql-harness')) usesMysqlHarness = true; },
      ImportExpression(node) {
        if (node.source.type === 'Literal' && typeof node.source.value === 'string' && node.source.value.includes('mysql-harness'))
          usesMysqlHarness = true;
      },
    }).visit(program);
    if (usesMysqlHarness)
      failures.push(file + ' imports mysql-harness but is not named *.integration.test.ts');
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const failures = checkArchitecture(process.cwd());
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  }
}
