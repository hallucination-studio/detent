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
export type { AgentRunner, TurnInput } from './agent/runner.js';
export { ColdHold, ToolDenied, type PermissionDecision } from './agent/permission-gate.js';
export { openMcpTransport, type McpCallContext, type McpTool } from './agent/mcp-transport.js';
export { ToolTrace } from './agent/tool-trace.js';
export { formatInboxMessages } from './orchestrator/turn-runtime.js';
export { hubGovernancePaths } from './workspace/hub-paths.js';
export { schemas, toolDescriptions, type ToolName } from './workspace/mcp-tools.js';
export { defineExtensionTool } from './extensions.js';
export {
  connectMcpCapabilityPack, jsonSchemaToZodShape, loadMcpCapabilitiesFile, loadMcpCapabilityPacks,
  parseMcpCapabilitiesConfig, type McpCapabilityConfig,
} from './extensions/mcp-bridge.js';
export { loadConfig, type AppConfig } from './config.js';
export { configuredSecrets, formatHttpError, logError, scrubJson } from './gitlab/redact.js';
export { GitLabClient, redactGitUrl, type IssueNote, type MergeRequestDiscussion, type MergeRequestNote } from './gitlab/client.js';
export { manualGitLabWrite } from './gitlab/api-path.js';
export { createGitLabReleaseTools, createGitLabReleaseCapability, type ReleaseGitLab } from './workspace/release-tools.js';
export {
  missingHubCapabilities, type WorkflowMode, type WorkflowApproverTier,
  parseHubAgentMarkdown, parseHubSkillMarkdown, loadHubAgents, matchHubAgent, resolveHubAgentCapabilities, renderAgentSystemPrompt,
  type HubAgent, type HubSkill,
} from './workflows/hub-agents.js';
export { escapeTableCell as escapeMarkdownCell, neutralizeQuickActions, type ToolStep } from './gitlab/note-streamer.js';
export { createWebhookApp, DETENT_WEBHOOK_EVENTS, actionableIssueAssign, isWatchableTerminalEvent, normalizeGitLabEvent } from './gitlab/webhook.js';
export { SessionOrchestrator, SessionBusy } from './orchestrator/session-orchestrator.js';
export { recordMergedMr, type DetentRepository } from './db/repository.js';
export type { ApprovalMode, ApprovalRequestRow, ApprovalType, IssueSessionRow, SessionKind, SessionInboxRow, InboxStatus, NormalizedGitLabEvent, PermissionMode, SessionMergeRequestRow } from './types.js';
export type {
  AnyDetentExtensionTool, ExtensionToolContext, ExtensionWebhookEvent, DetentCapabilityPack, DetentExtensions, DetentExtensionTool, SessionLifecycleHooks,
  ApprovalCardSpec, InteractionSpec, InteractionEvent, InteractionTicket, InteractionAction, InteractionResolution, DetentInteractionExtension,
  EventNotification, IssueClosePolicy, SandboxScope, ToolGovernancePolicy, TurnProfile, TurnProfileResolver, WebhookExtension,
} from './extensions.js';
export { createDecisionClient, resolveJevEndpoint, type DecisionClient, type DecisionQuestion, type DecisionAnswer, type JevProvider } from './decision/jev-client.js';
