import { randomUUID } from 'node:crypto';

export interface EphemeralSecretHandle {
  readonly internalId: string;
  readonly issuerBinding: string;
  readonly consumerBinding: string;
  readonly operationId: string;
  readonly targetId: string;
  readonly purpose: 'ssh-auth' | 'http-auth' | 'session-auth';
  readonly expiresAt: string;
  readonly maxUses: 1;
}
export interface EphemeralSecretValue {
  readonly username?: string;
  readonly password?: string;
  readonly token?: string;
}
type Binding = Pick<EphemeralSecretHandle, 'consumerBinding' | 'operationId' | 'targetId' | 'purpose'>;
type Issue = Binding & { issuerBinding: string; ttlSeconds: number };
export class EphemeralSecretStore {
  readonly #entries = new Map<string, { handle: EphemeralSecretHandle; value: EphemeralSecretValue }>();

  issue(spec: Issue, value: EphemeralSecretValue): EphemeralSecretHandle {
    this.sweep();
    const { issuerBinding, consumerBinding, targetId, operationId, purpose, ttlSeconds } = spec;
    if (![issuerBinding, consumerBinding, targetId, operationId].every(Boolean) || !Number.isInteger(ttlSeconds) ||
        ttlSeconds < 1 || ttlSeconds > 300 || !value.password && !value.token) throw Error('INVALID_SECRET');
    const handle = Object.freeze({ internalId: randomUUID(), issuerBinding, consumerBinding, operationId, targetId,
      purpose, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(), maxUses: 1 as const });
    this.#entries.set(handle.internalId, { handle, value: Object.freeze({ ...value }) });
    return handle;
  }

  consume(handle: EphemeralSecretHandle, binding: Binding): EphemeralSecretValue {
    const entry = this.#entries.get(handle.internalId);
    if (!entry || entry.handle !== handle || handle.consumerBinding !== binding.consumerBinding ||
        handle.operationId !== binding.operationId || handle.targetId !== binding.targetId ||
        handle.purpose !== binding.purpose) throw Error('SECRET_BINDING_MISMATCH');
    this.revoke(handle.internalId);
    if (Date.parse(handle.expiresAt) <= Date.now()) throw Error('SECRET_EXPIRED');
    return entry.value;
  }

  revoke(internalId: string) { this.#entries.delete(internalId); }
  sweep(nowMs = Date.now()) {
    for (const [id, { handle }] of this.#entries) if (Date.parse(handle.expiresAt) <= nowMs) this.revoke(id);
  }
}
