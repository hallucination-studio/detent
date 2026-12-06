// Exact local commands only. Arguments and compound shell expressions go through the request hook.
export const localDevCommands = [
  'pwd', 'ls', 'git status', 'git status --short', 'git diff', 'git diff --stat', 'git diff --check', 'npm test', 'npm run test',
  'npm run build', 'npm run check', 'npm run lint', 'npm run typecheck', 'npm run deadcode',
  'pnpm test', 'yarn test', 'cargo test', 'go test ./...', 'pytest', 'vitest run', 'npx vitest run', 'npx --no-install vitest run',
];

interface Word { value: string; quoted: boolean; variable: boolean; glob: boolean; assignment: boolean }
interface Segment { envAssignments: Word[]; command?: Word; args: Word[] }
const emptyWord = (): Word => ({ value: '', quoted: false, variable: false, glob: false, assignment: false });

// Accept simple commands and pipelines. Syntax that needs a shell parser requires review.
function tokenize(line: string, remote: boolean): Segment[] | undefined {
  const result: Segment[] = [];
  let words: Word[] = [], word = emptyWord(), quote = '', redirect = '', unsupported = false;
  function endWord() {
    if (word.value || word.quoted) {
      if (!redirect) words.push(word);
      else if (word.variable || word.glob || (redirect.endsWith('&')
        ? !/^[012-]$/.test(word.value) : remote && word.value !== '/dev/null')) unsupported = true;
      redirect = '';
    }
    word = emptyWord();
  }
  function endCommand() {
    endWord();
    if (redirect) unsupported = true;
    let first = 0;
    while (words[first]?.assignment) first++;
    if (words.length) result.push({ envAssignments: words.slice(0, first), command: words[first], args: words.slice(first + 1) });
    words = [];
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i], next = line[i + 1];
    if (c === '\\' && quote !== "'") {
      if (!next) return;
      if (next === '\n') { i++; continue; }
      if (!quote || '$`"\\'.includes(next)) { word.quoted = true; word.value += next; i++; continue; }
    }
    if (c === "'" || c === '"') {
      if (!quote || quote === c) { word.quoted = true; quote = quote ? '' : c; continue; }
    }
    if (quote !== "'") {
      if (c === '`') return;
      if (c === '$') {
        const variable = /^\$(?:\?|[a-zA-Z_]\w*|\{[a-zA-Z_]\w*\})/.exec(line.slice(i));
        if (!variable) return;
        word.variable = true;
        word.value += variable[0];
        i += variable[0].length - 1;
        continue;
      }
    }
    if (!quote) {
      if (c === '#' && !word.value && !word.quoted) {
        while (i + 1 < line.length && line[i + 1] !== '\n') i++;
        continue;
      }
      if (c === ';' || c === '\n' || c === '|' || c === '&') {
        if (c === '&' && next !== '&') return;
        if ((c === '|' || c === '&') && next === c) i++;
        endCommand(); continue;
      }
      if (/\s/.test(c)) { endWord(); continue; }
      if ('()'.includes(c)) return;
      if (c === '<' || c === '>') {
        if (next === '(' || next === '<' || next === '|') return;
        if (!word.quoted && /^\d+$/.test(word.value) && !redirect) word = emptyWord();
        endWord();
        if (redirect) return;
        redirect = c;
        if (next === '&' || (c === '>' && next === '>')) redirect += line[++i];
        continue;
      }
      if ('*?[{'.includes(c)) word.glob = true;
      if (c === '=' && !word.quoted && /^[a-zA-Z_]\w*$/.test(word.value)) word.assignment = true;
    }
    word.value += c;
  }
  if (quote) return;
  endCommand();
  return unsupported ? undefined : result;
}

const indirect = '间接执行命令或脚本，需人工核验实际操作';
const dangerous = new Set('rm rmdir dd shutdown reboot poweroff halt kill killall pkill drop truncate delete'.split(' '));
const interpreters = new Set([
  'node', 'nodejs', 'deno', 'bun', 'bash', 'dash', 'ash', 'sh', 'ksh', 'zsh', 'csh', 'fish', 'pwsh', 'powershell',
  'awk', 'gawk', 'mawk', 'nawk', 'osascript', 'eval', 'exec', 'source', '.', 'xargs', 'parallel', 'psql', 'mysql', 'sqlite3',
]);
const versionedInterpreter = /^(?:python|pypy|perl|ruby|php|lua)(?:\d+(?:\.\d+)*)?$/i;
const reserved = new Set('! { } if then else elif fi while until for do done case esac function coproc time'.split(' '));
const executableOptions = new Set(['--post-renderer', '--post-renderer-args', '--exec-path', '--ext-diff', '--textconv']);
const dataCommands = new Set(['echo', 'printf', 'cd', 'ls', 'cat', 'grep', 'wc', 'test', '[', 'yamllint']);
const binDirs = new Set(['/bin', '/usr/bin', '/sbin', '/usr/sbin', '/usr/local/bin', '/usr/local/sbin', '$PATH', '${PATH}']);
const readVerbs: Record<string, readonly string[]> = {
  kubectl: ['get', 'describe', 'logs', 'version', 'api-resources', 'api-versions', 'explain', 'top'],
  helm: ['get', 'list', 'status', 'history', 'show', 'version', 'lint', 'template'],
  systemctl: ['status', 'show', 'cat', 'is-active', 'is-enabled', 'list-units', 'list-unit-files'],
};

// Skip known global options without treating their values as verbs. Unknown leading options need review.
function operands(args: Word[]) {
  const result: Word[] = [];
  const valued = ['-n', '--namespace', '--context', '--kube-context', '--kubeconfig', '-o', '--output'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].value;
    if (valued.includes(arg)) { if (!args[++i]) return []; }
    else if (arg.startsWith('-')) {
      if (!result.length && !arg.includes('=') && !['--user', '--system', '--no-pager', '-A', '--all-namespaces'].includes(arg)) return [];
    } else result.push(args[i]);
  }
  return result;
}
const computed = (word: Word) => word.variable || word.glob;
function classify({ envAssignments, command, args }: Segment): string | undefined {
  for (const item of envAssignments) {
    if (item.value.startsWith('PATH=')) {
      if (item.value.slice(5).split(':').some(dir => !binDirs.has(dir))) return indirect;
    } else if (command || computed(item) || /^(?:BASH_ENV|ENV|IFS|SHELLOPTS|BASHOPTS|LD_\w+|DYLD_\w+)=/.test(item.value)) return indirect;
  }
  if (!command) return;
  const name = command.value.split('/').at(-1)!;
  if (computed(command) || !name || reserved.has(name) || interpreters.has(name.toLowerCase()) || versionedInterpreter.test(name) || /^\.\.?\//.test(command.value) ||
      /\.(?:sh|py|rb|pl|js)$/i.test(name)) return indirect;
  if (dangerous.has(name) || /^mkfs(?:\.|$)/.test(name)) return '命中高危操作 ' + name + '，可能删除数据、中断进程或服务';
  if (['export', 'declare', 'typeset', 'readonly', 'unset', 'alias', 'enable', 'builtin'].includes(name)) return indirect;
  if (name === 'printf' && args[0]?.value === '-v') return indirect;
  if (['git', 'helm'].includes(name) && args.some(arg => executableOptions.has(arg.value.split('=')[0]))) return indirect;
  if (name === 'git') {
    let i = 0;
    while (args[i]?.value === '-C') i += 2;
    const verb = args[i]?.value;
    if (verb && (['rm', 'clean', 'reset', '-c', '--config-env'].includes(verb) || verb.startsWith('--config-env='))) return indirect;
  }
  if (['docker', 'podman'].includes(name) && args.some((arg, i) =>
    (i === 0 || i === 1 && ['container', 'image', 'volume', 'network', 'system'].includes(args[0].value)) &&
    ['rm', 'rmi', 'prune', 'kill', 'exec', 'run'].includes(arg.value))) return indirect;
  // Wrapper options can select another executable or shell. Inspect only unambiguous forms.
  if (['env', 'command', 'nohup', 'timeout', 'sudo'].includes(name)) {
    if (name === 'sudo') return indirect;
    const inner = [...args];
    if (name === 'timeout' && !/^\d+(?:\.\d+)?[smhd]?$/.test(inner.shift()?.value ?? '')) return indirect;
    if (inner[0]?.value === '--') inner.shift();
    const assignments: Word[] = [];
    if (name === 'env') while (inner.length && /^[a-zA-Z_]\w*=/.test(inner[0].value)) assignments.push(inner.shift()!);
    const program = inner.shift();
    return !program || program.value.startsWith('-') ? indirect : classify({ envAssignments: assignments, command: program, args: inner });
  }
  if (name === 'find' && args.some(arg => /^-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint.*|fprintf)$/.test(arg.value))) return indirect;
  if (name === 'service') return operands(args)[1]?.value === 'status' ? undefined : '命中系统服务状态变更规则';
  if (Object.hasOwn(readVerbs, name)) {
    const [verb, sub] = operands(args);
    if (!verb || computed(verb)) return indirect;
    if (name === 'kubectl' && verb.value === 'delete') return '命中高危操作 delete，可能删除集群资源';
    if (name === 'kubectl' && verb.value === 'rollout' && sub && !computed(sub) && ['status', 'history'].includes(sub.value)) return;
    if (!readVerbs[name].includes(verb.value))
      return name === 'helm' ? '命中 Helm 部署变更规则' : name === 'systemctl' ? '命中系统服务状态变更规则' : '命中 Kubernetes 集群变更或容器命令规则';
    // A glob in a read-only resource selector or output argument cannot select the executable or verb.
    if (args.some(arg => arg.variable) && !(name === 'helm' && ['lint', 'template'].includes(verb.value))) return indirect;
    return;
  }
  if (args.some(computed) && !dataCommands.has(name)) {
    const verb = args[0]?.value === '-C' ? args[2] : args[0];
    if (name !== 'git' || !verb || computed(verb) || !['status', 'diff', 'log', 'ls-files', 'show', '--version'].includes(verb.value)) return indirect;
  }
}

export function shellApprovalReason(command: string, remote = false) {
  const segments = tokenize(command, remote);
  if (!segments) return indirect;
  let loop: 'outside' | 'header' | 'body' = 'outside';
  for (let segment of segments) {
    const { command: program, args, envAssignments } = segment;
    if (remote && [...envAssignments, ...args, ...(program ? [program] : [])].some(word => word.variable)) return indirect;
    // A simple for-list binds data, while commands in its body still need individual classification.
    const keyword = program && !program.quoted && !envAssignments.length && program.value;
    if (keyword === 'for' && loop === 'outside') {
      if (!/^[a-z][a-z0-9_]*$/.test(args[0]?.value ?? '') || args[1]?.value !== 'in' || args[1].quoted) return indirect;
      loop = 'header';
      continue;
    }
    if (loop === 'header') {
      if (keyword !== 'do' || !args[0]) return indirect;
      segment = { command: args[0], args: args.slice(1), envAssignments: [] };
      loop = 'body';
    } else if (loop === 'body' && keyword === 'done' && !args.length) {
      loop = 'outside';
      continue;
    }
    if (loop === 'body' && (!segment.command || !dataCommands.has(segment.command.value) || segment.envAssignments.length)) return indirect;
    const reason = classify(segment);
    if (reason) return reason;
  }
  return loop === 'outside' ? undefined : indirect;
}

export function requiresShellApproval(command: string, remote = false) {
  return !!shellApprovalReason(command, remote);
}
