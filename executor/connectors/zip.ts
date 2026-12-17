import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

function safePath(name: string) {
  if (!name.isWellFormed() || /[\\\0]/.test(name) || /^[a-z]:/i.test(name) ||
      name.split('/').some(p => !p || p === '.' || p === '..') || Buffer.byteLength(name) > 65535)
    throw Error('UNSAFE_ARCHIVE_PATH');
  return name;
}

export function buildZipArchive(entries: ReadonlyMap<string, Uint8Array>): Uint8Array {
  if (entries.size >= 65535) throw Error('ZIP64_UNSUPPORTED');
  const files: Uint8Array[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, body] of entries) {
    const name = Buffer.from(safePath(path));
    const compressed = deflateRawSync(body);
    const data = compressed.length < body.length ? compressed : body;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(data === body ? 0 : 8, 8);
    local.writeUInt16LE(33, 12); // 1980-01-01
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    files.push(local, name, data);
    offset += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(directory.reduce((sum, b) => sum + b.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...directory, end]);
}

export function extractZipArchive(archiveBytes: Uint8Array, maxExpandedBytes: number | boolean = 64 * 1024 * 1024, stripRoot = false) {
  if (typeof maxExpandedBytes === 'boolean') {
    stripRoot = maxExpandedBytes;
    maxExpandedBytes = 64 * 1024 * 1024;
  }
  const zip = Buffer.from(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
  const u16 = (pos: number) => zip.readUInt16LE(pos);
  const u32 = (pos: number) => zip.readUInt32LE(pos);
  const entries = new Map<string, Uint8Array>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let end = zip.length - 22;
  for (; end >= Math.max(0, zip.length - 65557); end--)
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === zip.length) break;
  if (end < Math.max(0, zip.length - 65557) || u32(end + 4) || u16(end + 8) !== u16(end + 10) ||
      !Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes < 0) throw Error('INVALID_ZIP');
  const start = u32(end + 16);
  if (start + u32(end + 12) !== end) throw Error('INVALID_ZIP');
  let pos = start;
  for (let i = 0; i < u16(end + 10); i++) {
    if (pos + 46 > end || u32(pos) !== 0x02014b50 || u16(pos + 8) & 1 || u16(pos + 34) ||
        (u32(pos + 38) >>> 28) === 10) throw Error('UNSAFE_ZIP');
    const method = u16(pos + 10), length = u32(pos + 20), size = u32(pos + 24);
    const name = zip.subarray(pos + 46, pos + 46 + u16(pos + 28));
    const local = u32(pos + 42), checksum = u32(pos + 16);
    pos += 46 + name.length + u16(pos + 30) + u16(pos + 32);
    if (pos > end || local + 30 > start || u32(local) !== 0x04034b50 || u16(local + 8) !== method ||
        ![0, 8].includes(method) || !name.equals(zip.subarray(local + 30, local + 30 + u16(local + 26))))
      throw Error('INVALID_ZIP_ENTRY');
    const path = decoder.decode(name);
    const directory = path.endsWith('/');
    safePath(directory ? path.slice(0, -1) : path);
    const at = local + 30 + name.length + u16(local + 28);
    if (at + length > start || entries.has(path) || directory && size) throw Error('INVALID_ZIP_ENTRY');
    if (size > maxExpandedBytes) throw Error('ZIP_EXPANSION_LIMIT');
    maxExpandedBytes -= size;
    const data = zip.subarray(at, at + length);
    const body = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
    if (body.length !== size || crc32(body) !== checksum) throw Error('INVALID_ZIP_CHECKSUM');
    if (!directory) entries.set(path, body);
  }
  if (pos !== end) throw Error('INVALID_DIRECTORY');
  const root = entries.keys().next().value?.split('/')[0] + '/';
  if (stripRoot && entries.size && [...entries.keys()].every(name => name.startsWith(root)))
    return new Map([...entries].map(([name, body]) => [safePath(name.slice(root.length)), body]));
  return entries;
}
