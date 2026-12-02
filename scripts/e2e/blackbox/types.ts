import type { E2EGitLabDriver } from '../gitlab-driver.js';
import type { startMcpServer } from './mcp-mock-server.js';

export type Project = Awaited<ReturnType<E2EGitLabDriver['project']>>;
export type Mr = Awaited<ReturnType<E2EGitLabDriver['getMr']>>;
export type Note = Awaited<ReturnType<E2EGitLabDriver['getIssueNote']>>;
export interface Pod {
  start(id: string): Promise<void>;
  stop(crash?: boolean): Promise<void>;
  check(): void;
}

export interface Context {
  gl: E2EGitLabDriver;
  hub: number;
  web: Project;
  api: Project;
  ansible: Project;
  helm: Project;
  botId: number;
  target: string;
  hookUrl: string;
  tmp: string;
  pod: Pod;
  timeout: number;
  cleanup: Array<() => Promise<unknown>>;
  mcp?: Awaited<ReturnType<typeof startMcpServer>>;
  upgrade?: () => Promise<void>;
}
