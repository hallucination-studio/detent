export { loadHubCapabilities, resolveSecretRef, resolveSecretTemplate, resolveHubMcpCapabilities,
  type HubCapabilitiesDocument, type HubCapabilityEntry } from './workflows/hub-capabilities.js';
export {
  findHubUserByChannel, findHubUserByGitLabUsername, formatUserMentions, hasHubUserRole, isValidUserRef, listActiveUsersByRole,
  loadHubUsers, parseHubUsersJson, resolveUserRefs,
  type HubUser, type HubUsersDirectory, type HubUsersDocument, type ResolvedUserRefs,
} from './workflows/hub-users.js';
export {
  hasUnsafeMergePaths, DEFAULT_MR_WORKFLOW, loadMrWorkflow, matchGlob, shouldRunMrWorkflow,
  type MrWorkflowConfig, type MrWorkflowStep, type OcrRuleEntry, type OcrSeverity,
} from './workflows/mr-workflows.js';
export {
  composeOcrRules, loadHubGlobalOcrRules, loadHubProjectOcrRules, readRepoOcrRules, runOcrReview,
} from './workflows/ocr-runner.js';
export { createDetentApp } from './app.js';
export type { AgentRunner, TurnInput, TodoItem, SubagentUpdate } from './agent/runner.js';
export { ColdHold, ToolDenied, type PermissionDecision } from './agent/permission-gate.js';
export { ToolTrace } from './agent/tool-trace.js';
export { formatInboxMessages } from './orchestrator/turn-runtime.js';
export { hubGovernancePaths } from './workspace/hub-paths.js';
export { defineExtensionTool } from './extensions.js';
export {
  loadMcpCapabilitiesFile, mcpToolPolicy, resolveMcpTool, type McpServerSpec,
  parseMcpCapabilitiesConfig, type McpCapabilityConfig,
} from './extensions/mcp-config.js';
export { loadConfig, type AppConfig } from './config.js';
export { configuredSecrets, containsCredential, formatHttpError, logError, mcpHeaderSecrets, scrubJson } from './gitlab/redact.js';
export { GitLabClient, redactGitUrl, type IssueNote, type MergeRequestDiscussion, type MergeRequestNote } from './gitlab/client.js';
export { manualGitLabWrite } from './gitlab/api-path.js';
export { createGitLabReleaseTools, createGitLabReleaseCapability, type ReleaseGitLab } from './workspace/release-tools.js';
export { hubFrontmatter, hubMarkdownMetadata, loadHubSkills } from './workflows/hub-agents.js';
export { escapeTableCell as escapeMarkdownCell, neutralizeQuickActions, type ToolStep, type PermissionPromptHint } from './gitlab/note-streamer.js';
export { createWebhookApp, DETENT_WEBHOOK_EVENTS, actionableIssueAssign, isWatchableTerminalEvent, normalizeGitLabEvent } from './gitlab/webhook.js';
export { SessionOrchestrator, SessionBusy } from './orchestrator/session-orchestrator.js';
export { recordMergedMr, type DetentRepository } from './db/repository.js';
export type { ApprovalMode, ApprovalRequestRow, ApprovalType, IssueSessionRow, SessionKind, SessionInboxRow, InboxStatus, NormalizedGitLabEvent, PermissionMode, SessionMergeRequestRow } from './types.js';
export type {
  AnyDetentExtensionTool, ExtensionToolContext, ExtensionWebhookEvent, DetentCapabilityPack, DetentExtensions, DetentExtensionTool, SessionLifecycleHooks,
  ApprovalCardSpec, InteractionSpec, InteractionEvent, InteractionTicket, InteractionAction, InteractionResolution, DetentInteractionExtension,
  EventNotification, WorkflowApproverTier, IssueClosePolicy, TurnProfile, TurnProfileResolver, WebhookExtension,
} from './extensions.js';
export { createDecisionClient, resolveJevEndpoint, type DecisionClient, type DecisionQuestion, type DecisionAnswer, type JevProvider } from './decision/jev-client.js';
export { localDevCommands, requiresShellApproval } from './agent/shell-permissions.js';
