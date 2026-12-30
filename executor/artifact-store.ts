import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface ArtifactRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly permissionDomain: string;
  readonly binary: boolean;
}

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Content-addressed ArtifactStore bound to a permission domain.
 */
export class ArtifactStore {
  private readonly dir: string;

  constructor(rootDir: string, private readonly maxBytes = MAX_ARTIFACT_BYTES) {
    this.dir = rootDir;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private blobPath(sha256: string, permissionDomain: string): string {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('INVALID_ARTIFACT_DIGEST');
    const domainHash = sha256Hex(Buffer.from(permissionDomain)).slice(0, 16);
    return join(this.dir, domainHash, sha256.slice(0, 2), sha256);
  }

  put(content: Uint8Array | string, permissionDomain: string): ArtifactRef {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    if (buf.byteLength > this.maxBytes) throw Error('ARTIFACT_TOO_LARGE');
    const sha256 = sha256Hex(buf);
    const dest = this.blobPath(sha256, permissionDomain);
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = dest + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2);
      writeFileSync(tmp, buf, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, dest);
    }
    const binary = buf.includes(0);
    return { sha256, bytes: buf.byteLength, permissionDomain, binary };
  }

  get(ref: ArtifactRef, expectedDomain: string): Buffer {
    if (ref.permissionDomain !== expectedDomain) throw Error('ARTIFACT_DOMAIN_MISMATCH');
    const dest = this.blobPath(ref.sha256, expectedDomain);
    const buf = readFileSync(dest);
    if (buf.byteLength !== ref.bytes || sha256Hex(buf) !== ref.sha256) {
      throw Error('ARTIFACT_CORRUPT');
    }
    return buf;
  }
}
