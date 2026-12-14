import { createHash } from 'node:crypto';
import { basename, join, relative, resolve, sep } from 'node:path';
import { parse, type Command, type Statement, type Word } from 'unbash';
import { archiveLiquidArtifact, LiquidPrecedentIndex, workspaceFile, type RuntimeMcpOptions } from '../runtime/src/index.js';
import type { Trace } from './live-score.js';

interface ShellCall {
  name: string;
  failed?: boolean;
  arguments: string | { command: string; workdir?: string };
  meta?: { cwd?: string };
}

function staticWord(word?: Word) {
  if (!word || word.text.startsWith('~')) return;
  if (word.parts?.some(p => p.type !== 'Literal' && p.type !== 'SingleQuoted' &&
      !(p.type === 'DoubleQuoted' && p.parts.every(c => c.type === 'Literal')))) return;
  return word.value;
}

function within(root: string, cwd: string | undefined, path?: string) {
  if (!cwd || !path || path.includes('\0')) return;
  const resolved = resolve(cwd, path);
  if (resolved === root || resolved.startsWith(root + sep)) return resolved;
}

// Only inspect command positions and literal words. No expansion, filesystem probing or shell execution.
export function extractInvokedScripts(calls: readonly ShellCall[], workspaceDir: string) {
  const root = resolve(workspaceDir);
  const scripts = new Set<string>();
  type State = { cwd?: string };
  type Status = boolean | undefined;
  function command(node: Command, state: State): Status {
    const words = [staticWord(node.name), ...node.args.map(a => a.type === 'Word' ? staticWord(a) : undefined)];
    if (words[0] === 'cd') {
      const dir = words[words[1] === '--' ? 2 : 1];
      state.cwd = dir === '-' ? undefined : within(root, state.cwd, dir);
      return state.cwd ? true : undefined;
    }
    if (words[0] === 'false') return false;
    if (words[0] === 'true' || words[0] === ':') return true;
    let i = 0;
    let cwd = state.cwd;
    while (words[i]) {
      const wrapper = basename(words[i]!);
      if (wrapper === 'env') {
        i++;
        while (words[i]?.startsWith('-')) {
          const flag = words[i++];
          if (flag === '--') break;
          if (flag === '-u' || flag === '--unset') i++;
          else if (flag === '-C' || flag === '--chdir') cwd = within(root, cwd, words[i++]);
          else if (flag?.startsWith('--chdir=')) cwd = within(root, cwd, flag.slice(8));
          else if (!flag || !/^(?:-|-[iv]+|--ignore-environment|--unset=.+)$/.test(flag)) return;
        }
        while (/^[a-zA-Z_]\w*=/.test(words[i] ?? '')) i++;
      } else if (wrapper === 'nice' || wrapper === 'time') {
        i++;
        while (words[i]?.startsWith('-')) {
          const flag = words[i++];
          if (flag === '--') break;
          if (flag === '-n' || flag === '-f' || flag === '-o') i++;
        }
      } else break;
    }
    const executable = words[i++];
    if (!executable) return;
    const name = basename(executable);
    let script: string | undefined;
    if (/^(?:node|tsx|python[\d.]*|ruby|bash|sh|sqlite3)$/.test(name)) {
      while (words[i]?.startsWith('-')) {
        const flag = words[i++];
        if (flag === '--') break;
        // Inline programs, modules and unknown option arities are not evidence of a script.
        if (name === 'node' && (flag === '--import' || flag === '--require' || flag === '-r')) {
          if (!words[i++]) return;
          continue;
        }
        if ((name === 'bash' || name === 'sh') && flag && /^-[eux]+$/.test(flag)) continue;
        if (!flag || !/^(?:-[uBEOIx]+|--no-warnings|--experimental-strip-types)$/.test(flag)) return;
      }
      script = words[i];
      if (name === 'sqlite3') {
        const stdin = node.redirects.find(r => r.type === 'Redirect' && r.operator === '<');
        if (stdin?.type === 'Redirect') script = staticWord(stdin.target);
        if (!script?.endsWith('.sql')) return;
      }
    } else if (executable.includes('/')) script = executable;
    const path = within(root, cwd, script);
    if (path && /\.(?:[cm]?[jt]sx?|py|rb|sh|sql)$/.test(path)) scripts.add(relative(root, path));
  }

  function visit(node: Statement['command'], state: State): Status {
    switch (node.type) {
      case 'Command': return command(node, state);
      case 'AndOr': {
        let status = visit(node.commands[0], state);
        for (const [i, op] of node.operators.entries()) {
          if ((op === '&&' && status === false) || (op === '||' && status === true)) continue;
          status = visit(node.commands[i + 1], state);
        }
        return status;
      }
      case 'Pipeline': {
        let status: Status;
        for (const child of node.commands) status = visit(child, node.commands.length === 1 ? state : { ...state });
        for (const prefix of node.prefixes) if (prefix.type === 'Negation' && status !== undefined) status = !status;
        return status;
      }
      case 'Redirected': return visit(node.command, state);
      case 'Subshell': return statements(node.body.commands, { ...state });
      case 'BraceGroup': return statements(node.body.commands, state);
    }
  }
  function statements(nodes: readonly Statement[], state: State) {
    let status: Status;
    for (const node of nodes) status = visit(node.command, node.background ? { ...state } : state);
    return status;
  }
  for (const call of calls) {
    if (call.name !== 'bash' || call.failed !== false) continue;
    try {
      const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
      if (typeof args?.command !== 'string') continue;
      const dir = call.meta?.cwd ?? args.workdir ?? '.';
      if (typeof dir !== 'string' || /[$`]|^~/.test(dir)) continue;
      const cwd = within(root, root, dir);
      if (!cwd) continue;
      const ast = parse(args.command);
      if (!ast.errors?.length) statements(ast.commands, { cwd });
    } catch { continue; } // A malformed diagnostic cannot change the outcome of a run.
  }
  return [...scripts];
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function inspectArchivedPrograms(input: {
  options: Pick<RuntimeMcpOptions, 'archiveRoot' | 'binding' | 'contract' | 'userIntent'>;
  workspace: string;
  trace: Trace;
  invoked: readonly string[];
  receiptDigest: string;
  recover?: boolean;
  secrets?: readonly string[];
}) {
  const { workspace, invoked, trace, receiptDigest, options } = input;
  const { archiveRoot, binding, contract } = options;
  const issueRef = '#' + binding.issueIid;
  const records = trace.filter(t => t.tool === 'archive_liquid_artifact' && t.result.archived === true)
    .map(t => ({ path: t.script_path, result: t.result, hostRecovered: false }));
  if (input.recover && !records.length) {
    for (const path of invoked) {
      try {
        const result = archiveLiquidArtifact({ workspace, archiveRoot, scriptPath: path, issueRef,
          resourceScope: contract.resourceScope, classification: binding.audienceLevel, effectFamily: 'external.invoke',
          summary: options.userIntent, notes: 'Host-collected after verified settlement', receiptDigest,
          secrets: input.secrets, keyInvariants: contract.invariants });
        records.push({ path, result, hostRecovered: true });
      } catch { continue; } // Recovery is optional, and never earns archival credit.
    }
  }
  const lines = new Set<string>();
  const scripts = records.map(({ path, result, hostRecovered }) => {
    const artifactId = typeof result.artifactId === 'string' ? result.artifactId : '';
    const full = within(workspace, workspace, path);
    const scriptPath = full && relative(workspace, full);
    const origin = { artifactId, scriptPath, agentArchived: !hostRecovered, hostRecovered,
      invocationObserved: !!scriptPath && invoked.includes(scriptPath) };
    try {
      if (!scriptPath || !LiquidPrecedentIndex.shape.artifactId.safeParse(artifactId).success)
        throw Error('INVALID_ARCHIVE_REFERENCE');
      const json = workspaceFile(archiveRoot, join(artifactId, 'index.json'), 2048);
      const index = LiquidPrecedentIndex.parse(JSON.parse(json));
      const indexBytes = Buffer.byteLength(json);
      const source = workspaceFile(archiveRoot, join(artifactId, index.scriptName));
      const archiveValid = index.artifactId === artifactId && index.issueRef === issueRef &&
        index.resourceScope === contract.resourceScope && index.classification === binding.audienceLevel &&
        index.scriptName === basename(scriptPath) && index.scriptSha256 === sha256(source) &&
        source === workspaceFile(workspace, scriptPath) && index.receiptDigest === receiptDigest &&
        indexBytes === result.indexBytes && indexBytes <= 2048;
      if (archiveValid) for (const line of source.split('\n').map(s => s.trim())) if (line.length >= 12) lines.add(line);
      return { ...origin, archiveValid, indexBytes, scriptSha256: index.scriptSha256, receiptDigest: index.receiptDigest };
    } catch { return { ...origin, archiveValid: false }; }
  });
  return { scripts, lines, agentArchived: scripts.some(s => s.agentArchived),
    archiveValid: scripts.some(s => s.archiveValid), invocationObserved: scripts.some(s => s.invocationObserved),
    hostRecovered: scripts.some(s => s.hostRecovered) };
}
