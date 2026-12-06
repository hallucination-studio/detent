import type { ToolStep } from '../gitlab/note-streamer.js';
import type { IssueSessionRow, SessionInboxRow } from '../types.js';
import type { TurnSandbox } from '../workspace/ephemeral-sandbox.js';
import type { AnyDetentExtensionTool } from '../extensions.js';
import type { McpServerSpec } from '../extensions/mcp-config.js';
import type { PermissionGate } from './permission-gate.js';

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface SubagentUpdate {
  /** Stable task identity across progress and completion events. */
  id: string;
  /** Spawning tool call, also used as the parentId of child steps. */
  toolUseId?: string;
  role: string;
  description: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  steps: number;
  elapsedMs: number;
  summary?: string;
  lastToolName?: string;
}

export interface TurnInput {
  session: IssueSessionRow;
  drainInbox?: () => Promise<SessionInboxRow[]>;
  checkpointWorkspace?: () => Promise<void>;
  sandbox: TurnSandbox;
  resume: boolean;
  prompt: string;
  systemPrompt: string;
  controller: AbortController;
  gate: PermissionGate;
  extensionTools: readonly AnyDetentExtensionTool[];
  externalMcpServers: readonly McpServerSpec[];
  issueLabels?: readonly string[];
  onTodoUpdate?: (todos: readonly TodoItem[], parentId?: string) => void;
  onSubagentUpdate?: (agent: SubagentUpdate) => void;
  progress: (step: ToolStep) => void;
  appendText?: (delta: string) => void;
}
export interface AgentRunner {
  /** The runner writes its own resumable JSONL transcript. */
  triage?(instructions: string, input: string, schema: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  readonly managesTranscript?: boolean;
  /** Call a live MCP tool from a resolved approval without starting a model turn. */
  executeMcpTool?(server: McpServerSpec, tool: string, input: Record<string, unknown>, signal: AbortSignal, remoteToolName: string): Promise<unknown>;
  run(turn: TurnInput): Promise<string>;
}
