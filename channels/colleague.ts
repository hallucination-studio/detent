import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { openLab, type LabConfig } from '../executor/lab/workspace.ts';
import { startGatewaySocketServer } from '../executor/gateway/socket-server.ts';
import type { ActionProposal, GatewayService, HubSnapshot, Partition } from '../executor/contracts.ts';
import { computeSessionKey, outcomeFromRunResult } from '../runtime/src/index.ts';
export type { Partition } from '../executor/contracts.ts';

export function partition(p: Partition) {
  return JSON.stringify([p.channel, p.permissionDomain, p.projectId, p.topic, p.threadScope, p.speakerId, p.audience, p.internal]);
}

export function answer(result: RunResult) {
  const outcome = outcomeFromRunResult(result);
  if (outcome.kind === 'completed') return outcome.body;
  throw Error('INCOMPLETE_TURN');
}

type Check = () => Promise<boolean>;
type Room = Awaited<ReturnType<typeof openRoom>>;

async function openRoom(config: LabConfig, owner: Partition, verify: Check, gateway?: GatewayService) {
  const sessionId = 'session-' + computeSessionKey(owner).slice(0, 32);
  const pending = new Map<string, ActionProposal>();
  let active: Check | undefined = verify;
  const eligible = async () => {
    const check = active;
    return !!check && await check() && check === active;
  };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dg-')));
  let socket: Awaited<ReturnType<typeof startGatewaySocketServer>> | undefined;
  async function dispose() {
    try { await socket?.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
  try {
    if (gateway) {
      socket = await startGatewaySocketServer({
        socketPath: join(dir, 'gw'), signingKey: randomBytes(32).toString('hex'),
        gateway: {
          ...gateway,
          async dispatch(_, __, request, meta) {
            const turn = active;
            if (!await eligible()) throw Error('ACCESS_DENIED');
            const result = await gateway.dispatch(owner, sessionId, request, meta);
            if (turn !== active) throw Error('TURN_ENDED');
            if (result.outcome === 'gated' && !result.receipt) {
              if (partition(result.proposal.owner) !== partition(owner)) throw Error('OWNER_CHANGED');
              pending.set(result.proposal.id, result.proposal);
            }
            return result;
          },
        },
        proposalControl: {
          async cancel(_, __, id) { return pending.delete(id) ? { ok: true } : { ok: false, reason: 'NOT_PENDING' }; },
          async list() { return [...pending.keys()].map(proposalId => ({ proposalId, status: 'waiting' })); },
        },
      });
      config = { ...config, gatewaySocket: socket.socketPath, gatewayToken: socket.issueSessionToken(owner, sessionId),
        serviceSummaries: await gateway.listServices(owner) };
    }
    const lab = await openLab({ ...config, sessionId }, owner, eligible);
    return {
      expiresAt: lab.expiresAt, revision: config.hubSnapshot?.revision,
      async run(input: string, check: Check) {
        active = async () => check();
        pending.clear();
        try {
          const result = await lab.run(input);
          return { text: lab.clean(answer(result)), proposals: [...pending.values()] };
        } finally { active = undefined; pending.clear(); }
      },
      async close() { try { await lab.close(); } finally { await dispose(); } },
    };
  } catch (error) { await dispose(); throw error; }
}

export class Colleague {
  private readonly rooms = new Map<string, Room>();
  private readonly queue = new Map<string, Promise<unknown>>();
  constructor(private config: LabConfig, readonly gateway?: GatewayService, private hub?: () => HubSnapshot | undefined) {}

  async ask(owner: Partition, input: string, verify: Check) {
    const key = partition(owner);
    const task = (this.queue.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!await verify()) throw Error('ACCESS_DENIED');
      const hubSnapshot = this.hub?.();
      let room = this.rooms.get(key);
      if (room && (room.revision !== hubSnapshot?.revision || Date.now() >= room.expiresAt)) {
        await this.drop(key);
        room = undefined;
      }
      if (!room) {
        room = await openRoom({ ...this.config, hubSnapshot }, owner, verify, this.gateway);
        this.rooms.set(key, room);
        setTimeout(() => {
          if (this.rooms.get(key) === room && !this.queue.has(key)) void this.drop(key).catch(() => console.warn('LAB_CLOSE_FAILED'));
        }, room.expiresAt - Date.now()).unref();
      }
      try { return await room.run(input, verify); }
      catch (error) { await this.drop(key); throw error; }
    });
    this.queue.set(key, task);
    try { return await task; }
    finally {
      if (this.queue.get(key) === task) this.queue.delete(key);
      for (const [id, room] of this.rooms)
        if (!this.queue.has(id) && (this.rooms.size > 16 || Date.now() >= room.expiresAt)) await this.drop(id);
    }
  }
  private async drop(key: string) {
    const room = this.rooms.get(key);
    this.rooms.delete(key);
    await room?.close();
  }
  async close() {
    await Promise.allSettled(this.queue.values());
    await Promise.all([...this.rooms.keys()].map(key => this.drop(key)));
  }
}
