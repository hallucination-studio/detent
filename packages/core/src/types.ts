export type SessionStatus =
  | 'PLANNING'
  | 'WAITING_PLAN'
  | 'CODING'
  | 'WAITING_TOOL'
  | 'IDLE'
  | 'DONE'
  | 'FAILED';

export type ApprovalMode = 'ask' | 'auto' | 'turbo';
export type PermissionMode = 'plan' | 'default' | 'acceptEdits';

export type ApprovalType = 'PLAN' | 'TOOL_USE' | 'ASK_USER';

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

type WorktreeStatus = 'ACTIVE' | 'ARCHIVED';

export type SessionKind = 'issue' | 'mr';
export type InboxStatus = 'PENDING' | 'CONSUMED' | 'EXPIRED';

export interface SessionInboxRow {
  id: number;
  sessionId: string;
  eventId: string;
  sourceKind: string;
  senderUsername: string | null;
  senderId?: number | null;
  discussionId: string | null;
  content: string;
  status: InboxStatus;
  createdAt: Date;
  consumedAt: Date | null;
}

interface EventResource {
  iid: number;
  title?: string;
  description?: string;
  assignees: { id?: number; username?: string }[];
}
export interface NormalizedGitLabEvent {
  eventId: string;
  kind: string;
  action?: string;
  status?: string;
  project: { id?: number; path?: string };
  ref?: string;
  sha?: string;
  issue?: EventResource & { state?: string };
  mr?: EventResource & { state?: string; sourceBranch?: string; targetBranch?: string; mergeCommitSha?: string };
  pipelineId?: number;
  deploymentId?: number;
  environment?: string;
  isBotActor?: boolean;
  note?: { id?: number; body: string; discussionId?: string };
  emoji?: string;
  actor?: { id?: number; username?: string };
  url?: string;
  summary: string;
  raw: Record<string, unknown>;
}

export interface IssueSessionRow {
  sessionKind: SessionKind;
  autoFixAttempts: number;
  lastFailedPipelineId: number | null;
  recoveryAttempts: number;
  id: string;
  hubProjectId: number;
  hubIssueIid: number;
  issueTitle: string;
  resetAt?: Date | null;
  agentSessionId: string | null;
  lastMessageSeq: number;
  status: SessionStatus;
  permissionMode: PermissionMode;
  approvalMode?: ApprovalMode;
  activeNoteId: number | null;
  lockedByPod: string | null;
  lockExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionMessageRow {
  id?: number;
  sessionId: string;
  seq: number;
  messageUuid: string | null;
  messageType: string;
  rawJsonLine: string;
  createdAt?: Date;
}

export interface SessionWorktreeRow {
  id: string;
  sessionId: string;
  targetProjectId: number;
  targetProjectPath: string;
  repoHttpUrl: string;
  directoryName: string;
  branchName: string;
  baseBranch: string;
  lastCommitSha: string | null;
  uncommittedDiff: string | null;
  status: WorktreeStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionMergeRequestRow {
  id: string;
  sessionId: string;
  worktreeId: string | null;
  targetProjectId: number;
  targetProjectPath: string;
  mrIid: number;
  mrTitle: string;
  mrWebUrl: string;
  sourceBranch: string;
  targetBranch: string;
  mrState: 'opened' | 'merged' | 'closed';
  mergeCommitSha: string | null;
  mergedBy: string | null;
  mergedAt: Date | null;
  latestPipelineId: number | null;
  latestPipelineStatus: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type WatchKind = 'merge_request' | 'pipeline' | 'issue' | 'deployment' | 'tag' | 'webhook';

export interface SessionWatchRow {
  id: string;
  sessionId: string;
  watchKind: WatchKind;
  waitMode: 'any' | 'all';
  groupId: string | null;
  targetProjectId: number;
  resourceIid: number | null;
  refName: string | null;
  targetStates: string[];
  reason: string;
  status: 'PENDING' | 'RESOLVED' | 'EXPIRED' | 'CANCELED';
  resultSummary: string | null;
  nextCheckAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

export interface ApprovalRequestRow {
  id: string;
  sessionId: string;
  approvalType: ApprovalType;
  isProd?: boolean;
  gitlabNoteId: number | null;
  toolName: string;
  remoteToolName?: string | null;
  toolInput: Record<string, unknown>;
  status: ApprovalStatus;
  decidedBy: string | null;
  decisionComment: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

export interface MrWorkflowRunRow {
  id: string;
  targetProjectId: number;
  mrIid: number;
  headSha: string;
  status: 'PENDING' | 'RUNNING' | 'BLOCKED' | 'READY' | 'MERGED' | 'SUPERSEDED' | 'FAILED';
  autoMergeOverride: 'enabled' | 'disabled' | null;
  ocrStatus: 'PENDING' | 'SKIPPED' | 'PASSED' | 'BLOCKED' | 'WAIVED' | 'ERROR';
  ocrSummary: string | null;
  isProd?: boolean;
  ocrBlockingCount: number;
  ocrWaivedBy: string | null;
  stepsStatus: 'PENDING' | 'SKIPPED' | 'PASSED' | 'FAILED';
  stepsSummary: string | null;
  summaryNoteId: number | null;
  blockingDiscussionIds: string[];
  approvedBy: string | null;
  mergedSha: string | null;
  createdAt: Date;
  updatedAt: Date;
}

type ParsedIntentType =
  | 'AUTO_MERGE'
  | 'AUTO_MERGE_CANCEL'
  | 'WAIVE_OCR'
  | 'APPROVE'
  | 'REJECT'
  | 'MODE'
  | 'PLAN'
  | 'ABORT'
  | 'RESET'
  | 'HELP'
  | 'STATUS'
  | 'PROMPT';

export interface ParsedUserIntent {
  type: ParsedIntentType;
  source?: string;
  approvalMode?: ApprovalMode;
  comment?: string;
  targetNoteId?: number;
  username: string;
  userId: number;
}

export interface GitLabUser {
  id: number;
  username: string;
  name: string;
}

interface GitLabIssueEvent {
  object_kind: 'issue';
  user: GitLabUser;
  project: {
    id: number;
    path_with_namespace: string;
    http_url_to_repo: string;
    default_branch?: string;
  };
  object_attributes: {
    id: number;
    iid: number;
    title: string;
    description: string | null;
    state: 'opened' | 'closed';
    action: 'open' | 'update' | 'close' | 'reopen';
    url: string;
  };
}

interface GitLabNoteEvent {
  object_kind: 'note';
  user: GitLabUser;
  project: {
    id: number;
    path_with_namespace: string;
    http_url_to_repo: string;
  };
  object_attributes: {
    id: number;
    note: string;
    noteable_type: 'Issue' | 'MergeRequest' | 'Commit' | 'Snippet';
    noteable_id: number;
    url: string;
  };
  issue?: {
    id: number;
    iid: number;
    title: string;
    description: string | null;
    state: 'opened' | 'closed';
  };
}

interface GitLabEmojiEvent {
  object_kind: 'emoji';
  event_type?: 'award';
  user: GitLabUser;
  project_id: number;
  project?: {
    id: number;
    path_with_namespace: string;
  };
  object_attributes: {
    id: number;
    name: string; // e.g., "thumbsup", "thumbsdown"
    awardable_type: 'Note' | 'Issue' | 'MergeRequest';
    awardable_id: number;
    action?: 'award' | 'revoke';
  };
  note?: {
    id: number;
    note: string;
    noteable_type: 'Issue' | 'MergeRequest';
    noteable_id: number;
  };
  issue?: {
    id: number;
    iid: number;
    title: string;
  };
}

interface GitLabPipelineEvent {
  object_kind: 'pipeline';
  project: {
    id: number;
    path_with_namespace: string;
    web_url: string;
  };
  object_attributes: {
    id: number;
    ref: string;
    sha: string;
    status: 'created' | 'waiting_for_resource' | 'preparing' | 'pending' | 'running' | 'success' | 'failed' | 'canceled' | 'skipped' | 'manual';
    detailed_status?: string;
    url?: string;
  };
  merge_request?: {
    id: number;
    iid: number;
    title: string;
    source_branch: string;
    target_branch: string;
    state: string;
    url: string;
  };
}

export type GitLabWebhookPayload =
  | GitLabIssueEvent
  | GitLabNoteEvent
  | GitLabEmojiEvent
  | GitLabPipelineEvent;
