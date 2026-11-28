import type { ToolStep } from '../gitlab/note-streamer.js';
import type { IssueSessionRow, SessionInboxRow } from '../types.js';
import type { TurnSandbox } from '../workspace/ephemeral-sandbox.js';
import type { ToolName, WorkspaceTools } from '../workspace/mcp-tools.js';
import type { PermissionGate } from './permission-gate.js';

export interface TurnInput {
  session: IssueSessionRow;
  allowedWorkspaceTools?: readonly ToolName[];
  drainInbox?: () => Promise<SessionInboxRow[]>;
  sandbox: TurnSandbox;
  resume: boolean;
  prompt: string;
  systemPrompt: string;
  controller: AbortController;
  gate: PermissionGate;
  tools: WorkspaceTools;
  progress: (step: ToolStep) => void;
  appendText?: (delta: string) => void;
}
export interface AgentRunner {
  run(turn: TurnInput): Promise<string>;
}
