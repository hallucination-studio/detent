import { canonical } from '../seal.ts';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function keyOf(key: string) {
  if (FORBIDDEN_KEYS.has(key)) throw Error('FORBIDDEN_KEY');
  return key;
}

export function assertSafeJsonValue(value: unknown, maxDepth = 32, maxNodes = 10000): void {
  let nodes = 0;
  function visit(item: unknown, depth: number) {
    if (++nodes > maxNodes || depth > maxDepth) throw Error('JSON_LIMIT');
    if (typeof item === 'number') {
      if (!Number.isFinite(item) || Number.isInteger(item) && !Number.isSafeInteger(item)) throw Error('UNSAFE_INTEGER');
      return;
    }
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item !== 'object' || !Array.isArray(item) && ![null, Object.prototype].includes(Object.getPrototypeOf(item)))
      throw Error('INVALID_JSON');
    for (const key of Object.getOwnPropertyNames(item)) {
      if (Array.isArray(item) && key === 'length') continue;
      const desc = Object.getOwnPropertyDescriptor(item, keyOf(key))!;
      if (!desc.enumerable || !('value' in desc)) throw Error('INVALID_JSON');
      visit(desc.value, depth + 1);
    }
  }
  visit(value, 0);
}

export function parseSafeJson(raw: string, limits: { maxBytes?: number; maxDepth?: number; maxNodes?: number } = {}): unknown {
  if (Buffer.byteLength(raw) > (limits.maxBytes ?? 262144)) throw Error('JSON_LIMIT');
  const result: unknown = JSON.parse(raw, (_key, value, context?: { source?: string }) => {
    if (typeof value === 'number' && (!Number.isFinite(value) ||
      /^-?\d+$/.test(context?.source ?? '') && !Number.isSafeInteger(value))) throw Error('UNSAFE_INTEGER');
    return value;
  });
  assertSafeJsonValue(result, limits.maxDepth, limits.maxNodes);
  return result;
}

function own(doc: unknown, key: string): unknown {
  keyOf(key);
  if (Array.isArray(doc) && !/^(0|[1-9]\d*)$/.test(key)) return;
  if (doc && typeof doc === 'object' && Object.hasOwn(doc, key)) return (doc as Record<string, unknown>)[key];
}

export function getJsonPointer(doc: unknown, pointer: string): unknown {
  if (pointer === '') return doc;
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) throw Error('INVALID_POINTER');
  for (const part of pointer.slice(1).split('/')) doc = own(doc, part.replaceAll('~1', '/').replaceAll('~0', '~'));
  return doc;
}

function lookup(doc: unknown, path: string): unknown {
  if (path.startsWith('/')) return getJsonPointer(doc, path);
  for (const part of path.split('.')) doc = own(doc, part);
  return doc;
}

export function expandPathTemplate(template: string, resourceSlots: Record<string, unknown>,
  params: Record<string, unknown> = {}): string {
  if (!/^\/(?!\/)/.test(template) || /[\\?#\s\x00-\x1f\x7f]|\.\.|%(?:25|2e|2f|5c)/i.test(template))
    throw Error('UNSAFE_PATH');
  const path = template.replace(/\{(resource|input|param|read|step|task|meta)\.([\w.-]+)\}/g, (_, scope, key) => {
    const trusted = scope === 'resource';
    const group = own(params, scope) ?? own(params, scope + 's');
    const value = trusted ? own(resourceSlots, key) : group !== undefined ? lookup(group, key) :
      own(params, scope + '.' + key) ?? own(params, key);
    if (value == null) throw Error(trusted ? 'MISSING_RESOURCE_SLOT' : 'MISSING_PARAMETER');
    const s = String(value);
    if (typeof value !== 'string' && !Number.isSafeInteger(value) || !s || /[\\\x00-\x1f\x7f]|%(?:25|2e|2f|5c)/i.test(s) ||
        trusted && s.includes('/') || s.split('/').some(part => !part || part === '.' || part === '..'))
      throw Error('UNSAFE_SLOT_VALUE');
    return encodeURIComponent(s);
  });
  if (/[{}]|\/\/|\/\.{1,2}(?:\/|$)/.test(path)) throw Error('UNSAFE_PATH');
  return path;
}

export type EvalContext = Partial<Record<'input' | 'resource' | 'reads' | 'steps' | 'observed' | 'state' | 'meta' | 'task',
  Record<string, unknown>>>;

export function evaluateExpr(expr: unknown, ctx: EvalContext, depth = 0): unknown {
  if (depth > 24) throw Error('EXPRESSION_LIMIT');
  const evaluate = (v: unknown) => evaluateExpr(v, ctx, depth + 1);
  if (!expr || typeof expr !== 'object') return expr;
  if (Array.isArray(expr)) return expr.map(evaluate);
  const entries = Object.entries(expr);
  if (!entries.some(([k]) => k.startsWith('$')))
    return Object.fromEntries(entries.map(([k, v]) => [keyOf(k), evaluate(v)]).filter(([, v]) => v !== undefined));
  if (entries.length !== 1) throw Error('UNKNOWN_DIRECTIVE');
  const [[op, arg]] = entries;
  const args = () => {
    if (!Array.isArray(arg)) throw Error('INVALID_EXPRESSION');
    return arg;
  };
  const equal = (a: unknown, b: unknown) => a === undefined || b === undefined ? a === b : canonical(a) === canonical(b);
  switch (op) {
    case '$input': case '$resource': case '$state': case '$observed': case '$meta': case '$task': {
      const root = ctx[op.slice(1) as keyof EvalContext];
      return arg === '' ? root : lookup(root, arg);
    }
    case '$read': case '$step': {
      const at = typeof arg === 'string' ? arg.indexOf('/') : -1;
      const [id, ptr = ''] = Array.isArray(arg) ? arg : at < 0 ? [arg] : [arg.slice(0, at), arg.slice(at)];
      return getJsonPointer(own(op === '$read' ? ctx.reads : ctx.steps, id), ptr);
    }
    case '$coalesce':
      for (const v of args()) { const result = evaluate(v); if (result != null) return result; }
      return null;
    case '$if':
      if (args().length !== 3) throw Error('INVALID_EXPRESSION');
      return evaluate(evaluate(arg[0]) ? arg[1] : arg[2]);
    case '$timestamp': {
      const value = evaluate(arg);
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw Error('INVALID_TIMESTAMP');
      return Date.parse(value);
    }
    case '$lower': return String(evaluate(arg)).toLowerCase();
    case '$concat': return args().map(evaluate).join('');
    case '$not': return !evaluate(arg);
    case '$exists': return evaluate(arg) != null;
    case '$all': return args().every(evaluate);
    case '$any': return args().some(evaluate);
    case '$eq': case '$ne': case '$in': case '$gte': case '$lte': {
      if (args().length !== 2) throw Error('INVALID_EXPRESSION');
      const [a, b] = args().map(evaluate);
      if (op === '$in') return Array.isArray(b) && b.some(v => equal(a, v));
      if (op === '$eq' || op === '$ne') return (op === '$eq') === equal(a, b);
      if (typeof a === 'number' && typeof b === 'number') return op === '$gte' ? a >= b : a <= b;
      return typeof a === 'string' && typeof b === 'string' && (op === '$gte' ? a >= b : a <= b);
    }
    case '$map': {
      const key = keyOf(String(evaluate(arg.value)));
      return evaluate(Object.hasOwn(arg.cases, key) ? arg.cases[key] : arg.default);
    }
    case '$length': {
      const value = evaluate(arg);
      if (Array.isArray(value) || typeof value === 'string') return value.length;
      return value && typeof value === 'object' ? Object.keys(value).length : 0;
    }
    case '$template': {
      const template: string = typeof arg === 'string' ? arg : arg.template;
      const vars = typeof arg === 'string' ? ctx : evaluate(arg.values ?? arg.vars);
      return template.replace(/\{([\w.-]+)\}/g, (_, key) => {
        const value = lookup(vars, key);
        if (value == null || typeof value === 'object') throw Error('INVALID_TEMPLATE');
        return String(value);
      });
    }
    case '$urlEncode': return encodeURIComponent(String(evaluate(arg)));
    default: throw Error('UNKNOWN_DIRECTIVE');
  }
}
