import type { AppConfig } from '../config.js';
import type { GitLabClient } from '../gitlab/client.js';
import { configuredSecrets, logError } from '../gitlab/redact.js';
import { composeOcrRules, loadHubGlobalOcrRules, loadHubProjectOcrRules, readRepoOcrRules, runOcrReview } from '../workflows/ocr-runner.js';
import { git, type TurnSandbox } from './ephemeral-sandbox.js';

export async function reviewGitRange(config: AppConfig, gitlab: Partial<Pick<GitLabClient, 'getRepositoryFile'>>, projectPath: string,
  sandbox: TurnSandbox, repoDir: string, baseRef: string, headRef: string, signal?: AbortSignal,
  blockingSeverities?: Parameters<typeof runOcrReview>[0]['blockingSeverities']) {
  const secrets = configuredSecrets(config);
  const hub = [gitlab, config.gitlabHubProjectId, config.gitlabHubDefaultBranch] as const;
  try {
    const [paths, repoRules, hubProject, hubGlobal] = await Promise.all([
      git(['diff', '--name-only', '--no-renames', '-z', baseRef, headRef], repoDir, sandbox.agentHome, '', undefined, signal),
      readRepoOcrRules(repoDir), loadHubProjectOcrRules(...hub, projectPath), loadHubGlobalOcrRules(...hub),
    ]);
    const changedFiles = paths.split('\0').filter(Boolean);
    const rules = composeOcrRules({ changedFiles, repoRules, hubProject, hubGlobal });
    return await runOcrReview({ ...rules, changedFiles, repoDir, scratchDir: sandbox.rootDir, baseRef, headRef, blockingSeverities, signal, secrets,
      llmConfig: { apiKey: config.ocrApiKey || config.agentApiKey, model: config.agentModel || undefined, baseUrl: config.agentBaseUrl } });
  } catch (error) {
    return { status: 'ERROR' as const, findings: [], blockingFindings: [], error: logError('mr-ocr', error, secrets) };
  }
}
