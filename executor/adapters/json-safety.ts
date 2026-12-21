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

export function parseSafeJson(raw: string, limits: {
  maxBytes?: number; maxDepth?: number; maxNodes?: number; allowUnsafeIntegerAsString?: boolean;
} = {}): unknown {
  if (Buffer.byteLength(raw) > (limits.maxBytes ?? 262144)) throw Error('JSON_LIMIT');
  const result: unknown = JSON.parse(raw, (_key, value, context?: { source?: string }) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) {
      if (limits.allowUnsafeIntegerAsString) return context.source;
      throw Error('UNSAFE_INTEGER');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error('UNSAFE_INTEGER');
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
  params: Record<string, unknown> = {}, options: { rawPath?: boolean | readonly string[]; allowTrustedSlashEncoding?: boolean } = {}): string {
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
        trusted && options.allowTrustedSlashEncoding !== true && s.includes('/') || s.split('/').some(part => !part || part === '.' || part === '..'))
      throw Error('UNSAFE_SLOT_VALUE');
    const allowRaw = !trusted && (options.rawPath === true ||
      Array.isArray(options.rawPath) && (options.rawPath.includes(scope + '.' + key) || options.rawPath.includes(key)));
    return allowRaw ? s.split('/').map(encodeURIComponent).join('/') : encodeURIComponent(s);
  });
  if (/[{}]|\/\/|\/\.{1,2}(?:\/|$)/.test(path)) throw Error('UNSAFE_PATH');
  return path;
}
