import { z } from 'zod';

export const MAX_TEXT_ID_BYTES = 1024;
export const MAX_JSON_PAYLOAD_BYTES = 65536;

function checkLength(length: number, maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || length > maxBytes) throw Error('STORAGE_PAYLOAD_TOO_LARGE');
}

export function assertMaxBytes(data: Uint8Array, maxBytes: number): void {
  checkLength(data.byteLength, maxBytes);
}

export function encodeUtf8(value: string, maxBytes: number): Buffer {
  if (!value.isWellFormed()) throw Error('INVALID_UTF8_STRING');
  checkLength(Buffer.byteLength(value), maxBytes);
  return Buffer.from(value);
}

export function decodeUtf8(value: unknown): string {
  if (typeof value === 'string' && value.isWellFormed()) return value;
  if (!(value instanceof Uint8Array)) throw Error('INVALID_UTF8_STRING');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
}

export function encodeHexDigest(hex: string): Buffer {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw Error('INVALID_HEX_DIGEST');
  return Buffer.from(hex, 'hex');
}

export function decodeHexDigest(value: unknown): string {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) throw Error('INVALID_HEX_DIGEST');
  return Buffer.from(value).toString('hex');
}

export function encodeUuid(uuid: string): Buffer {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(uuid)) throw Error('INVALID_UUID');
  return Buffer.from(uuid.replaceAll('-', ''), 'hex');
}

export function decodeUuid(value: unknown): string {
  if (!(value instanceof Uint8Array) || value.byteLength !== 16) throw Error('INVALID_UUID');
  const hex = Buffer.from(value).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function unsignedBigInt(value: unknown): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) return BigInt(value);
  throw Error('INVALID_DATABASE_INTEGER');
}

export function safeNumber(value: unknown): number {
  const number = unsignedBigInt(value);
  if (number > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('DATABASE_INTEGER_OVERFLOW');
  return Number(number);
}

const datetime = z.iso.datetime({ offset: true });

function canonical(date: Date): string {
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1000 || year > 9999) throw Error('INVALID_TIMESTAMP');
  return date.toISOString();
}

function parseIso(iso: string): string {
  if (!datetime.safeParse(iso).success) throw Error('INVALID_TIMESTAMP');
  return canonical(new Date(iso));
}

export function toMysqlUtcDatetime(iso: string): string {
  if (typeof iso !== 'string') throw Error('INVALID_TIMESTAMP');
  const normalized = iso.replace(/([+-]\d\d)(\d\d)$/, '$1:$2');
  return parseIso(normalized).slice(0, -1).replace('T', ' ');
}

export function fromMysqlUtcDatetime(value: unknown): string {
  if (value instanceof Date) return canonical(value);
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,3})?$/.test(value))
    throw Error('INVALID_TIMESTAMP');
  return parseIso(value.replace(' ', 'T') + 'Z');
}

export function encodeJsonBlob(value: unknown, maxBytes: number): Buffer {
  const json = JSON.stringify(value);
  if (json === undefined) throw Error('INVALID_JSON_PAYLOAD');
  return encodeUtf8(json, maxBytes);
}
