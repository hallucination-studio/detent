import type { TurnSandbox } from './workspace/ephemeral-sandbox.js';
import type { WatchEngine } from './orchestrator/watch-engine.js';
import type { AgentRunner } from './agent/runner.js';
import type { AppConfig } from './config.js';
import type { HubCapabilitiesDocument } from './workflows/hub-capabilities.js';
import type { z } from 'zod';
import type { Pool } from 'mysql2/promise';
import type { DetentRepository } from './db/repository.js';
import type { GitLabClient } from './gitlab/client.js';
import type { SessionOrchestrator } from './orchestrator/session-orchestrator.js';
import type { McpCapabilityConfig, McpServerSpec } from './extensions/mcp-config.js';
export type WorkflowApproverTier = 'standard' | 'prod';
import type { ApprovalRequestRow, ApprovalType, IssueSessionRow, PermissionMode, SessionMergeRequestRow } from './types.js';

type ToolAccess = 'readonly' | 'workspace' | 'write' | 'by_input';

export type InteractionTicket =
  | { kind: 'plan'; sessionId: string; approvalId: string }
  | { kind: 'ask_user'; sessionId: string; approvalId: string }
  | { kind: 'tool_use'; sessionId: string; approvalId: string; toolName: string; isProd: boolean };

export interface InteractionAction {
  ticket: { kind: InteractionTicket['kind']; refKey: string };
  action: 'approve' | 'reject' | 'answer';
  actorUsername: string;
  source: string;
  comment?: string;
}

export interface ApprovalCardSpec {
  title: string;
  icon?: string;
  badge?: string;
  severity?: 'info' | 'warning' | 'danger' | 'success';
  summary?: string;
  facts?: readonly (readonly [string, string])[];
  body?: string;
  details?: { summary: string; content: string };
  approverHint?: string;
  recipientRefs?: readonly string[];
  options?: readonly { index: number; label: string; description?: string; recommended?: boolean }[];
  url?: { label: string; href: string };
}

export interface InteractionSpec extends ApprovalCardSpec {
  actions?: readonly { action: InteractionAction['action']; input?: 'required'; confirmText?: string }[];
}

export interface InteractionResolution {
  status: 'approved' | 'rejected' | 'answered' | 'expired';
  actorUsername?: string;
  source: string;
  comment?: string;
}

export type InteractionPayload =
  | { type: 'interaction.opened'; ticket: InteractionTicket; refKey: string; spec: InteractionSpec; projectPath?: string }
  | { type: 'interaction.resolved'; ticket: InteractionTicket; refKey: string; resolution: InteractionResolution }
  | { type: 'notification.published'; eventId: string; category: 'notification' | 'alert'; spec: InteractionSpec; projectPath?: string };

export type InteractionEvent = InteractionPayload & { occurredAt: string };

export interface DetentInteractionExtension {
  onEvent(event: InteractionEvent): void | Promise<void>;
  onReady?(ctx: {
    dispatchInteraction(action: InteractionAction): Promise<{ ok: boolean; message: string }>;
    gitlab: Pick<GitLabClient, 'getRepositoryFile'>;
    pool: Pool;
    config: AppConfig;
    report(error: unknown): void;
  }): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}

type ApproverTarget = string | { hint: string; refs?: readonly string[]; isProd?: boolean } | undefined;

export interface ExtensionToolContext {
  wakeQueuedIssue?: (session: IssueSessionRow) => void;
  speakerIds?: () => readonly number[];
  canCloseIssue?: TurnProfile['canCloseIssue'];
  watchEngine?: Pick<WatchEngine, 'registerWatches'>;
  signal?: AbortSignal;
  workflow?: TurnProfile['workflow'];
  session: IssueSessionRow;
  repo: DetentRepository;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  approvalId?: string;
  /** The execution guard selected the read-only credentials for this call. */
  readonlyExecution?: boolean;
  approverHint?: string;
  approvedBy?: string;
  profileName?: string;
}

type ToolInput<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;
export interface DetentExtensionTool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  schema: S;
  policy: ToolAccess;
  /** Commands and session mutations require a card even when their guard permits a read. */
  askInManualMode?: boolean;
  approverTier?: WorkflowApproverTier;
  /** Hydrate the session worktrees for approved execution. */
  requiresSandbox?: boolean;
  /** Resume with the result by default, or release the lease until a callback. */
  directExecuteOnApproval?: 'handoff' | 'resume';
  rejectionMessage?: string;
  formatDirectResult?: (result: unknown, input: ToolInput<S>, ctx: ExtensionToolContext) => string;
  bindApprovalInput?: (input: ToolInput<S>) => Promise<ToolInput<S>>;
  guard?: (input: ToolInput<S>, ctx: ExtensionToolContext) => Promise<{ ok: true; policy?: 'readonly' | 'manual' } | { ok: false; reason: string }>;
  describeApproval?: (input: ToolInput<S>, ctx: ExtensionToolContext) => ApprovalCardSpec | Promise<ApprovalCardSpec>;
  execute: (input: ToolInput<S>, ctx: ExtensionToolContext) => Promise<unknown>;
}

// The MCP server validates input against each tool's own schema before dispatch.
export type AnyDetentExtensionTool = DetentExtensionTool<z.ZodRawShape>;

export function defineExtensionTool<S extends z.ZodRawShape>(tool: DetentExtensionTool<S>): AnyDetentExtensionTool {
  return tool as unknown as AnyDetentExtensionTool;
}

export function defineSandboxTool<S extends z.ZodRawShape>(sandbox: TurnSandbox | undefined,
  tool: Omit<DetentExtensionTool<S>, 'requiresSandbox' | 'execute'> & {
    execute(input: ToolInput<S>, ctx: ExtensionToolContext, workspace: TurnSandbox): Promise<unknown>;
  }) {
  return defineExtensionTool<S>({ ...tool, requiresSandbox: true, async execute(input, ctx) {
    if (!sandbox) throw Error('此操作需要已挂载的会话工作树');
    return tool.execute(input, ctx, sandbox);
  } });
}

export interface DetentCapabilityPack {
  mcpServer?: McpServerSpec;
  name: string;
  setupHint?: string;
  enabled: boolean;
  approverTier?: WorkflowApproverTier;
  tools: readonly AnyDetentExtensionTool[];
}

export type IssueClosePolicy = 'manual' | 'auto' | 'approve';

interface ApprovalVote {
  projectId: number;
  userId: number;
  username: string;
  approvalType: ApprovalType;
  toolName: string;
  toolInput?: Record<string, unknown>;
}
export interface TurnProfile {
  /** Execution settings selected by the server-side profile resolver. */
  workflow?: { account?: string; environment?: string };
  enabledNativeTools?: readonly string[];
  canBotMergeMr?(params: {
    mr: SessionMergeRequestRow; diffs: readonly { old_path: string; new_path: string }[]; environment?: string; approvedBy?: string;
  }): Promise<{ ok: true } | { ok: false; reason: string }>;
  requiresHumanApproval?(approval: Pick<ApprovalRequestRow, 'approvalType' | 'toolName' | 'toolInput'>): boolean | Promise<boolean>;
  resolveApproverHint?(params: Omit<ApprovalVote, 'userId' | 'username'>): ApproverTarget | Promise<ApproverTarget>;
  formatApprovalDenial?(params: ApprovalVote): string | undefined | Promise<string | undefined>;
  closePolicy?: IssueClosePolicy;
  assignedToBot?: boolean;
  issueAuthor?: string;
  allowPlanCloseApproval?: boolean;
  canCloseIssue?(ctx: { session: IssueSessionRow; repo: DetentRepository }): Promise<{ ok: true;
    deployment?: { project: number; repository: string; mr: number; sha: string; job: string; status: 'SUCCESS' };
  } | { ok: false; reason: string }>;
  blockedMessage?: string;
  name?: string;
  readonly?: boolean;
  extraSystemPrompt?: string;
  issueLabels?: readonly string[];
  enabledMcpServers?: readonly string[];
  allowReadonlyClose?: boolean;
  enabledExtensionTools?: readonly string[];
  disableBash?: boolean;
  canApprove?(params: ApprovalVote): Promise<boolean>;
}

export type TurnProfileResolver = (ctx: {
  session: IssueSessionRow;
  repo: DetentRepository;
  gitlab: Pick<GitLabClient, 'getIssue' | 'hasApprovalPermission'> &
    Partial<Pick<GitLabClient, 'listRepositoryTree' | 'getRepositoryFile' | 'getBotIdentity' | 'isBotUser' | 'getProject' | 'listProjectApprovers'>>;
  capabilities?: readonly DetentCapabilityPack[];
  lookupCoreToolPolicy?(name: string): Promise<ToolAccess | undefined>;
  purpose?: 'turn' | 'approval';
  approval?: Pick<ApprovalRequestRow, 'approvalType' | 'toolName'> & Partial<Pick<ApprovalRequestRow, 'toolInput'>>;
}) => TurnProfile | Promise<TurnProfile>;

export interface SessionLifecycleHooks {
  onTurnCompleted?(session: IssueSessionRow, result: string): void | Promise<void>;
}

export type ExtensionWebhookEvent = Readonly<Record<string, unknown>> & { object_kind: string };
export interface WebhookExtension {
  match(event: ExtensionWebhookEvent): string | null;
  handle(route: string, event: ExtensionWebhookEvent, orchestrator: SessionOrchestrator, signal: AbortSignal): Promise<void>;
}

export interface EventNotification {
  eventId: string;
  projectId?: number;
  issueIid?: number;
  mrIid?: number;
  sha?: string;
  target: 'resource' | 'hub_issue' | 'commit';
  hubIssueLabel?: string;
  projectPath?: string;
  category: 'notification' | 'alert';
  spec: ApprovalCardSpec;
}

export interface DetentExtensions {
  runner?: AgentRunner;
  resolveCapabilities?(ctx: {
    gitlab: Partial<Pick<GitLabClient, 'getRepositoryFile'>>;
    hubProjectId: number;
    hubDefaultBranch: string;
    config: AppConfig;
    document: HubCapabilitiesDocument;
  }): Promise<readonly DetentCapabilityPack[]>;
  interaction?: DetentInteractionExtension;
  tools?: readonly AnyDetentExtensionTool[];
  capabilities?: readonly DetentCapabilityPack[];
  mcpCapabilities?: readonly McpCapabilityConfig[];
  renderStatusExtra?(session: IssueSessionRow): Promise<string | null | undefined>;
  onReady?(ctx: {
    orchestrator: SessionOrchestrator;
    repo: DetentRepository;
    gitlab: GitLabClient;
    report: (error: unknown) => void;
  }): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
  onInitSchema?(pool: Pool): Promise<void>;
  resolveTurnProfile?: TurnProfileResolver;
  hooks?: SessionLifecycleHooks;
  webhook?: WebhookExtension;
}
