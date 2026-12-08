// The CLI returns one rule per path. Compose every matching project rule for the host reviewer.
import { globSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { composeOcrRules, OcrRuleFileSchema } from '../packages/core/src/workflows/ocr-runner.js';

function previewEntryPaths(field: string, entries: unknown): string[] {
  if (!Array.isArray(entries)) throw new Error('Expected an array in OCR preview field ' + field);
  return entries.flatMap((entry, index) => {
    if (typeof entry?.path !== 'string' || !entry.path.trim())
      throw new Error('Expected a non-empty path in ' + field + '[' + index + ']');
    return field === 'files' && entry.will_review === false ? [] : [entry.path];
  });
}

export function parsePreviewPaths(raw: string): string[] {
  const doc = JSON.parse(raw);
  if (Array.isArray(doc?.reviewable_files)) {
    return [...new Set([
      ...previewEntryPaths('reviewable_files', doc.reviewable_files),
      ...previewEntryPaths('excluded_files', doc.excluded_files ?? []),
    ])];
  }
  if (Array.isArray(doc?.files)) return [...new Set(previewEntryPaths('files', doc.files))];
  throw new Error('Expected an OCR preview with a reviewable_files or files array');
}

const markdownGlobs = [
  'examples/hub-workspace/.claude/agents/**/*.md',
  'examples/hub-workspace/**/AGENTS.md',
  'examples/hub-workspace/**/CLAUDE.md',
  'examples/hub-workspace/**/SKILL.md',
];
const runtimeFiles = [
  'packages/core/src/agent/prompts.ts',
  'packages/delivery/src/agents/profiles.ts',
  'packages/claude-code-bridge/src/runner.ts',
  'packages/core/src/orchestrator/turn-runtime.ts',
  'packages/core/src/router/triage-dispatcher.ts',
  'packages/core/src/workspace/mcp-tools.ts',
  'packages/core/src/workspace/mr-tools.ts',
  'packages/core/src/workspace/release-tools.ts',
  'packages/core/src/workspace/relay-tools.ts',
  'packages/core/src/workspace/gitlab-api-tool.ts',
  'packages/core/src/orchestrator/watch-engine.ts',
  'packages/core/src/orchestrator/close-issue.ts',
  'packages/delivery/src/jumpserver/tools.ts',
];

export function collectPromptSurfaceFiles(repoRoot = process.cwd()): string[] {
  const markdown = globSync(markdownGlobs, { cwd: repoRoot }).map(file => file.split(sep).join('/'));
  return [...new Set([...markdown, ...runtimeFiles])].sort();
}

export function buildComposedRuleFile(changedFiles: readonly string[], repoRules: ReturnType<typeof OcrRuleFileSchema.parse>) {
  const composed = composeOcrRules({ changedFiles, repoRules });
  const rules = composed.rules.map(entry => ({ ...entry, path: entry.path.replace(/[\\*?[{]/g, '\\$&') }));
  const include = [...new Set([...(composed.include ?? []), ...rules.map(rule => rule.path)])];
  return { rules, ...(include.length ? { include } : {}), ...(composed.excludes.length ? { exclude: composed.excludes } : {}) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const unknown = args.find(arg => arg.startsWith('-') && arg !== '--prompts' && arg !== '--paths');
  if (unknown) throw new Error('Unknown flag: ' + unknown);
  const prompts = args.includes('--prompts');
  const pathsOnly = args.includes('--paths');
  const paths = args.filter(arg => !arg.startsWith('-'));
  if ((prompts && paths.length) || (pathsOnly && !prompts))
    throw new Error('Usage: review:rules [--prompts [--paths] | path ...]');

  const selectedPaths = prompts ? collectPromptSurfaceFiles() : paths;
  if (pathsOnly) console.log(selectedPaths.join(','));
  else {
    const changedFiles = args.length ? selectedPaths : parsePreviewPaths(readFileSync(0, 'utf8'));
    const repoRules = OcrRuleFileSchema.parse(JSON.parse(readFileSync('.opencodereview/rule.json', 'utf8')));
    console.log(JSON.stringify(buildComposedRuleFile(changedFiles, repoRules)));
  }
}
