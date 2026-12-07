import type { GitLabClient } from '../gitlab/client.js';
import type { SessionStatus } from '../types.js';

export interface SessionChannel {
  approvalProjectId: number;
  createNote(body: string): Promise<{ id: number }>;
  getNote?(noteId: number): Promise<{ body: string }>;
  updateNote(noteId: number, body: string, signal?: AbortSignal): Promise<void>;
  syncStatusLabel(status: SessionStatus): Promise<void>;
}

export function createIssueChannel(
  gitlab: Pick<GitLabClient, 'createIssueNote' | 'updateIssueNote' | 'syncIssueStatusLabel'> & Partial<Pick<GitLabClient, 'getIssueNote'>>,
  project: number, iid: number,
): SessionChannel {
  return {
    approvalProjectId: project,
    getNote: gitlab.getIssueNote && (id => gitlab.getIssueNote!(project, iid, id)),
    createNote: body => gitlab.createIssueNote(project, iid, body),
    updateNote: (...args) => gitlab.updateIssueNote(project, iid, ...args),
    syncStatusLabel: status => gitlab.syncIssueStatusLabel(project, iid, status),
  };
}
