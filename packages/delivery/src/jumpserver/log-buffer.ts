// Count wire bytes across chunks, including incomplete UTF-8 characters at the boundary.
export class LogBuffer {
  private readonly buffer: Buffer;
  private size = 0;
  truncated = false;

  constructor(limit = 64 * 1024) { this.buffer = Buffer.allocUnsafe(limit); }

  append(chunk: Uint8Array | string) {
    if (this.truncated) return;
    const bytes = Buffer.byteLength(chunk);
    const copied = typeof chunk === 'string' ? this.buffer.write(chunk, this.size) : Math.min(chunk.length, this.buffer.length - this.size);
    if (typeof chunk !== 'string') this.buffer.set(chunk.subarray(0, copied), this.size);
    this.size += copied;
    this.truncated = copied < bytes;
  }

  get full() { return this.size === this.buffer.length || this.truncated; }
  get text() { return new TextDecoder().decode(this.buffer.subarray(0, this.size), { stream: this.truncated }); }
}
