import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync, Visitor, type Argument, type Expression, type Span, type Statement } from 'oxc-parser';

const sourceKeyFile = 'packages/core/src/orchestrator/source-key.ts';
const ruleFile = '.opencodereview/rule.json';
const maxPatternLength = 80;

// Only resolve literal constants in the containing statement list; runtime input stays opaque.
function literalBindings(statements: readonly Statement[]) {
  const values = new Map<string, string>();
  for (const statement of statements) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
    for (const { id, init } of statement.declarations)
      if (id.type === 'Identifier' && init?.type === 'Literal' && typeof init.value === 'string') values.set(id.name, init.value);
  }
  return values;
}

function patternText(node: Argument | Expression, bindings: ReadonlyMap<string, string>): string {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier') return bindings.get(node.name) ?? '\0';
  if (node.type === 'BinaryExpression' && node.operator === '+')
    return patternText(node.left, bindings) + patternText(node.right, bindings);
  if (node.type === 'TSAsExpression' || node.type === 'ParenthesizedExpression') return patternText(node.expression, bindings);
  const raw = node.type === 'TaggedTemplateExpression' && node.tag.type === 'MemberExpression' && !node.tag.computed &&
    node.tag.object.type === 'Identifier' && node.tag.object.name === 'String' && node.tag.property.name === 'raw';
  const template = raw ? node.quasi : node.type === 'TemplateLiteral' ? node : undefined;
  if (template) return template.quasis.map((part, i) =>
    (raw ? part.value.raw : part.value.cooked ?? '') +
    (template.expressions[i] ? patternText(template.expressions[i], bindings) : '')).join('');
  return '\0'; // Separate known fragments on either side of a dynamic expression.
}

export function checkSource(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  const issues: string[] = [];
  const lineAt = (offset: number) => source.slice(0, offset).split('\n').length;
  const exemptions = new Set(parsed.comments.filter(comment => comment.type === 'Line' &&
    /^\s*lint-guard:ignore\s+\S/.test(comment.value) &&
    !source.slice(source.lastIndexOf('\n', comment.start - 1) + 1, comment.start).trim()
  ).map(comment => lineAt(comment.end) + 1));
  function report(node: Span, message: string, exemptible = false) {
    const line = lineAt(node.start);
    if (!exemptible || !exemptions.has(line)) issues.push(file + ':' + line + ' ' + message);
  }
  function checkName(node: { name: string } & Span) {
    if (node.name.startsWith('InMemory')) report(node, 'InMemory test implementations belong in tests/');
  }
  function checkPattern(node: Span, pattern: string) {
    if (pattern.replaceAll('\0', '').length > maxPatternLength) report(node, 'regex pattern exceeds 80 characters', true);
    const path = pattern.replaceAll('\\/', '/');
    if (file !== sourceKeyFile && (path.includes('/rollout/') || path.includes('env-ops/')))
      report(node, 'parse source keys in ' + sourceKeyFile);
  }

  for (const error of parsed.errors) issues.push(file + ':' + lineAt(error.labels[0]?.start ?? 0) + ' ' + error.message);
  const scopes = [literalBindings(parsed.program.body)];
  new Visitor({
    BlockStatement(node) { scopes.push(literalBindings(node.body)); },
    'BlockStatement:exit'() { scopes.pop(); },
    ClassDeclaration(node) { if (node.id) checkName(node.id); },
    ClassExpression(node) { if (node.id) checkName(node.id); },
    FunctionDeclaration(node) { if (node.id) checkName(node.id); },
    FunctionExpression(node) { if (node.id) checkName(node.id); },
    VariableDeclarator({ id, init }) {
      if (id.type === 'Identifier' && init && ['ArrowFunctionExpression', 'FunctionExpression', 'ClassExpression'].includes(init.type)) checkName(id);
    },
    ExportNamedDeclaration(node) {
      if (node.exportKind === 'type') return;
      for (const spec of node.specifiers)
        if (spec.exportKind !== 'type' && spec.exported.type === 'Identifier') checkName(spec.exported);
    },
    CatchClause(node) {
      if (!node.body.body.length) report(node, 'empty catch block', true);
    },
    CallExpression(node) {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'RegExp' && node.arguments[0])
        checkPattern(node, patternText(node.arguments[0], scopes.at(-1)!));
      if (callee.type !== 'MemberExpression') return;
      const prop = callee.property;
      if (!(prop.type === 'Identifier' && !callee.computed && prop.name === 'catch' ||
            prop.type === 'Literal' && prop.value === 'catch')) return;
      const handler = node.arguments[0];
      if ((handler?.type === 'ArrowFunctionExpression' || handler?.type === 'FunctionExpression') &&
          handler.body?.type === 'BlockStatement' && !handler.body.body.length)
        report(callee.property, 'empty promise catch handler', true);
    },
    Literal(node) { if ('regex' in node) checkPattern(node, node.regex.pattern); },
    NewExpression(node) {
      if (node.callee.type === 'Identifier' && node.callee.name === 'RegExp' && node.arguments[0])
        checkPattern(node, patternText(node.arguments[0], scopes.at(-1)!));
    },
  }).visit(parsed.program);
  return issues;
}

export function checkRuleFile(contents: Buffer, limit = 20 * 1024): string[] {
  const issues: string[] = [];
  if (contents.length > limit) issues.push(ruleFile + ' exceeds ' + limit + ' bytes');
  try { JSON.parse(contents.toString('utf8')); }
  catch (error) { issues.push(ruleFile + ' contains invalid JSON: ' + String(error)); }
  return issues;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const files = globSync('packages/*/src/**/*.ts').sort();
  const issues = files.flatMap(file => checkSource(file, readFileSync(file, 'utf8')));
  issues.push(...checkRuleFile(readFileSync(ruleFile)));
  if (issues.length) {
    console.error(issues.join('\n'));
    process.exitCode = 1;
  } else console.log('lint-guard passed (' + files.length + ' production files and OCR rules)');
}
