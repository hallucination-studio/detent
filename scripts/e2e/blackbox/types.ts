import type { InfraRunner } from '../infra.js';
import type { E2EGitLabDriver } from '../gitlab-driver.js';
import type { startMcpServer } from './mcp-mock-server.js';

export type Actor = 'dev' | 'dev2' | 'sre' | 'reporter';
export type Project = Awaited<ReturnType<E2EGitLabDriver['project']>>;
export type Mr = Awaited<ReturnType<E2EGitLabDriver['getMr']>>;
export type Note = Awaited<ReturnType<E2EGitLabDriver['getIssueNote']>>;
export interface Context {
  caseId: string;
  gl: E2EGitLabDriver;
  hub: number;
  infra: InfraRunner;
  hubBaselineIid: number;
  runToken: string;
  signal: AbortSignal;
  web: Project;
  api: Project;
  ansible: Project;
  helm: Project;
  botId: number;
  target: string;
  hookUrl: string;
  hookSecret: string;
  timeout: number;
  cleanup: Array<() => Promise<unknown>>;
  addSecrets(...values: string[]): void;
  mcp?: Awaited<ReturnType<typeof startMcpServer>>;
}
