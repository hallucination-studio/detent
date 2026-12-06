import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { redactGitUrl, scrubJson } from '../gitlab/redact.js';
import path from 'node:path';
import type { DetentRepository } from '../db/repository.js';
import type { IssueSessionRow } from '../types.js';

const encodeProjectPath = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export function transcriptPath(home: string, cwd: string, id: string) {
  if (!/^[\w-]+$/.test(id)) throw Error('Invalid transcript id');
  return path.join(home, '.agent', 'projects', encodeProjectPath(cwd), id + '.jsonl');
}
export class TranscriptHydrator {
  constructor(private repo: DetentRepository, private secrets: readonly string[] = []) {}
  private scrubLine(raw: string) {
    let changed = false;
    const parsed = scrubJson(JSON.parse(raw), value => {
      const safe = redactGitUrl(value, this.secrets);
      if (safe !== value) changed = true;
      return safe;
    });
    if (!parsed || typeof parsed !== 'object') throw Error('Invalid JSONL message');
    return { parsed, rawJsonLine: changed ? JSON.stringify(parsed) : raw };
  }
  async hydrateTranscriptToTmp(session: IssueSessionRow, home: string, cwd: string) {
    if (!session.agentSessionId) return;
    const messages = await this.repo.getSessionMessages(session.id);
    if (!messages.length) return;
    const file = transcriptPath(home, cwd, session.agentSessionId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const encodedSecrets = this.secrets.map(secret => JSON.stringify(secret).slice(1, -1));
    const lines = messages.map(({ rawJsonLine }) => {
      // Older rows can encode the same credential with JSON escapes or exponent notation.
      const changed = redactGitUrl(rawJsonLine, this.secrets) !== rawJsonLine;
      if (!changed) {
        const canonical = JSON.stringify(JSON.parse(rawJsonLine));
        if (redactGitUrl(canonical, encodedSecrets) === canonical) return rawJsonLine;
      }
      return this.scrubLine(rawJsonLine).rawJsonLine;
    });
    await fs.writeFile(file, lines.join('\n') + '\n', { mode: 0o600 });
  }
  async recordInboxCheckpoint(session: IssueSessionRow, home: string, cwd: string, content: string, claimedIds: number[]) {
    const id = session.agentSessionId!;
    const file = transcriptPath(home, cwd, id);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const entry = { type: 'user', uuid: randomUUID(), sessionId: id, message: { role: 'user', content } };
    await fs.appendFile(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    await this.flushIncrementalTranscriptToMySql(session, home, cwd, id, claimedIds);
  }
  async flushIncrementalTranscriptToMySql(session: IssueSessionRow, home: string, cwd: string, id: string, claimedIds?: number[]) {
    let raw: string;
    try {
      raw = await fs.readFile(transcriptPath(home, cwd, id), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const lines = raw.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const offset = session.lastMessageSeq;
    if (lines.length < offset) throw Error('Agent transcript was truncated');
    const batch = lines.slice(offset).map((line, i) => {
      const { parsed, rawJsonLine } = this.scrubLine(line);
      return {
        seq: session.lastMessageSeq + i + 1,
        rawJsonLine,
        messageUuid: 'uuid' in parsed && typeof parsed.uuid === 'string' ? parsed.uuid : null,
        messageType: 'type' in parsed && typeof parsed.type === 'string' ? parsed.type : 'unknown',
      };
    });
    if (batch.length) {
      await this.repo.appendIncrementalMessages(session.id, batch, session.lockedByPod, claimedIds);
      session.lastMessageSeq = batch[batch.length - 1].seq;
    }
  }
}
