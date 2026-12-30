import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { createConnection } from 'mysql2/promise';

function resolveStateCacheDir(env = process.env): string {
  const raw = env.DETENT_E2E_STATE_DIR?.trim();
  if (!raw) return resolve('.cache/e2e-state');
  const resolved = resolve(raw);
  if (basename(resolved) !== 'e2e-state' || basename(dirname(resolved)) !== '.cache')
    throw Error('DETENT_E2E_STATE_DIR must point to a .cache/e2e-state directory');
  return resolved;
}

export const cache = resolveStateCacheDir();
const stateFile = cache + '/stack.json';
export const secret = () => randomBytes(32).toString('hex');
const defaults = { SSH: 22, KILL_SWITCH: 13101, EXECUTOR: 13102, LOCAL_WEBHOOK: 28080, REMOTE_WEBHOOK: 28080, SSH_REVERSE: 28081,
  GITLAB: 18080, MYSQL: 13306, JUMPSERVER: 18088, KOKO: 12222, K3S_APP: 18091, PROMETHEUS: 18095, NODE1_SSH: 12201,
  NODE2_SSH: 12202, NODE1_APP: 18092 };
export function configuration(env = process.env, run = false) {
  const mode = env.E2E_MODE || 'remote-ssh';
  if (!['remote-ssh','local'].includes(mode)) throw Error('Use E2E_MODE=remote-ssh or local');
  const remote = mode === 'remote-ssh';
  const reuse = env.E2E_REUSE_CORE === 'true';
  const required = [...(remote ? ['E2E_REMOTE_HOST','E2E_SSH_TARGET'] : []),
    ...(run ? ['DEEPSEEK_API_KEY'] : []), ...(reuse ? ['GITLAB_BASE_URL','E2E_GITLAB_ADMIN_TOKEN',
      'MYSQL_HOST','MYSQL_PORT','E2E_MYSQL_ADMIN_USER','E2E_MYSQL_ADMIN_PASSWORD'] : [])];
  const missing = required.filter(key => !env[key]?.trim());
  if (missing.length) throw Error('Copy e2e/.env.e2e.example to e2e/.env.e2e and set ' + missing.join(', '));
  const host = env.E2E_REMOTE_HOST || '127.0.0.1';
  const target = env.E2E_SSH_TARGET || '';
  const repoRoot = dirname(dirname(resolveStateCacheDir(env)));
  const dir = remote ? env.E2E_REMOTE_DIR || '/tmp/detent-e2e' : join(repoRoot, 'e2e/remote');
  if (!/^[\w][\w.-]*$/.test(host) || remote && (!/^[\w][\w.@-]*$/.test(target) ||
    !/^\/[\w./-]+$/.test(dir) || dir.split('/').includes('..') || !dir.split('/').filter(Boolean).length)) throw Error('Invalid E2E SSH host or directory');
  const ports = { ...defaults };
  for (const key of Object.keys(ports) as (keyof typeof ports)[]) {
    const n = Number(env['E2E_' + key + '_PORT'] || ports[key]);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw Error('Invalid E2E_' + key + '_PORT');
    ports[key] = n;
  }
  // Older local env files assigned the two live ports in the opposite order.
  if (!env.E2E_K3S_APP_PORT && env.E2E_NODE2_APP_PORT === '18092' && ports.NODE1_APP === 18091)
    ports.NODE1_APP = 18092;
  if (ports.K3S_APP === ports.NODE1_APP) throw Error('Live service ports must differ');
  const ssh = ['-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','ConnectTimeout=12','-p',String(ports.SSH),
    ...(env.E2E_SSH_IDENTITY_FILE ? ['-i',env.E2E_SSH_IDENTITY_FILE] : [])];
  const origin = (port: number) => 'http://' + host + ':' + port;
  const gitlab = reuse ? env.GITLAB_BASE_URL!.replace(/\/$/, '') : origin(ports.GITLAB);
  const parsed = URL.parse(gitlab);
  if (!parsed || !['https:','http:'].includes(parsed.protocol) || parsed.username || parsed.password ||
    parsed.search || parsed.hash || !/^https?:\/\/[\w.-]+(?::\d+)?(?:\/[\w.-]+)*$/.test(gitlab)) throw Error('Invalid GITLAB_BASE_URL');
  if (reuse && (!Number.isInteger(Number(env.MYSQL_PORT)) || Number(env.MYSQL_PORT) < 1 || Number(env.MYSQL_PORT) > 65535))
    throw Error('Invalid MYSQL_PORT');
  if (remote && ports.REMOTE_WEBHOOK === ports.SSH_REVERSE) throw Error('Forwarder and SSH reverse ports must differ');
  const callbackPort = remote ? ports.REMOTE_WEBHOOK : ports.LOCAL_WEBHOOK;
  return { remote, reuse, host, dir, ports, target, ssh, gitlab, origin,
    callback: 'http://host.docker.internal:' + callbackPort + '/webhooks/gitlab',
    mysql: { host: reuse ? env.MYSQL_HOST! : host, port: reuse ? Number(env.MYSQL_PORT) : ports.MYSQL,
      user: reuse ? env.E2E_MYSQL_ADMIN_USER! : 'root' },
    timeout: Number(env.E2E_TIMEOUT_MS || 1800000) };
}
type Config = ReturnType<typeof configuration>;
export function reverseArgs(c: Config) {
  return [...c.ssh, '-N','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
    '-R','127.0.0.1:' + c.ports.SSH_REVERSE + ':127.0.0.1:' + c.ports.LOCAL_WEBHOOK, c.target];
}

export const roles = ['bot','root_owner','dev_user','prod_owner','outsider_user'] as const;
export type Role = typeof roles[number];
interface State {
  binding: string; id: string; admin: string; mysql: string; jmsSecrets: string[];
  jms: { accessKeyId:string; accessKeySecret:string; writeKeyId:string; writeKeySecret:string; adminUserId:string;
    node1AssetId:string; node2AssetId:string; kokoKey:string };
  users: Record<Role,{ id: number; username: string; token: string }>;
  read: string; runner?: number; pid?: number; hostKeys: string[];
}
export async function poll<T>(label: string, test: () => Promise<T | undefined | false>, timeout = 120000, delay = 1500): Promise<T> {
  const end = Date.now() + timeout;
  do {
    if (process.exitCode) throw Error('Interrupted');
    const result = await test();
    if (result !== undefined && result !== false) return result;
    await sleep(delay);
  } while (Date.now() < end);
  throw Error('Timed out waiting for ' + label);
}

function command(file: string, args: string[], input?: string | Buffer, cwd?: string) {
  try {
    const env = { ...process.env };
    if (file === 'docker') {
      for (const name of Object.keys(env)) if (name.startsWith('E2E_') || name.startsWith('JMS_') ||
        ['PUBLIC_KEY','MYSQL_ROOT_PASSWORD','BRIDGE_BIND','PROMETHEUS_DIR'].includes(name)) delete env[name];
    }
    return execFileSync(file, args, { env, cwd, stdio: 'pipe', input, timeout: 1800000, maxBuffer: 32 << 20 }).toString().trim();
  } catch (error) {
    const detail = (error as { stderr?: Buffer }).stderr?.toString().split('\n').filter(Boolean).at(-1);
    throw Error(file + ' failed' + (detail && !input ? ' — ' + detail : ''));
  }
}

export class Stack {
  c: Config;
  s: State;
  constructor(c: Config, create = false) {
    this.c = c;
    const binding = JSON.stringify([c.remote,c.target,c.dir,c.host,c.ports,c.gitlab,c.mysql,c.reuse]);
    if (existsSync(stateFile)) {
      this.s = JSON.parse(readFileSync(stateFile,'utf8'));
      if (!/^[a-f0-9]{10}$/.test(this.s.id)) throw Error('Invalid stack id');
      const saved = JSON.parse(this.s.binding);
      if (create && !this.s.jmsSecrets && !this.s.admin && !this.s.pid && !Object.keys(this.s.users).length &&
          JSON.stringify([...saved.slice(0,4),c.ports,...saved.slice(5)]) === binding) {
        this.s.binding = binding;
        this.s.jmsSecrets = [secret(),secret(),secret(),secret()];
        this.save();
      }
      if (binding !== this.s.binding) throw Error('Stack settings changed. Run down with the original settings first.');
    } else {
      if (!create) throw Error('No saved stack. Run npm run e2e:up first.');
      mkdirSync(cache, { recursive: true, mode: 0o700 });
      this.s = { binding, id: secret().slice(0,10), admin: '', mysql: secret(), jmsSecrets: [secret(),secret(),secret(),secret()],
        jms: {} as State['jms'], users: {} as State['users'], read: '', hostKeys: [] };
      this.save();
    }
  }
  save() {
    writeFileSync(stateFile + '.new', JSON.stringify(this.s), { mode: 0o600 });
    renameSync(stateFile + '.new', stateFile);
  }
  db() {
    return createConnection({ ...this.c.mysql, password: this.c.reuse ? process.env.E2E_MYSQL_ADMIN_PASSWORD : this.s.mysql,
      ssl: { rejectUnauthorized: false }, connectTimeout: 10000 });
  }
  async api(path: string, role: Role | 'admin' = 'admin', method = 'GET', data?: object, optional = false) {
    const admin = this.c.reuse ? process.env.E2E_GITLAB_ADMIN_TOKEN! : this.s.admin;
    const token = role === 'admin' ? admin : this.s.users[role].token;
    const res = await fetch(this.c.gitlab + '/api/v4' + path, { method, redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { 'private-token': token, 'content-type': 'application/json' }, body: data && JSON.stringify(data) });
    if (optional && res.status === 404) return undefined;
    if (!res.ok) throw Error('GitLab ' + method + ' ' + path + ' HTTP ' + res.status);
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }
  compose(args: string[], input?: string) {
    const c = this.c;
    const options = ['compose','-p','detent-' + this.s.id,'--env-file',c.remote ? '.env.stack' : cache + '/compose.env',
      ...(!c.reuse ? ['--profile','core'] : []), ...(c.remote || process.platform === 'linux' ? ['--profile','bridge'] : []), ...args];
    if (!c.remote) return command('docker', options, input, c.dir);
    return command('ssh', [...c.ssh,c.target,'cd ' + c.dir + ' && docker ' + options.map(a => "'" + a.replaceAll("'", "'\\''") + "'").join(' ')], input);
  }
  ssh(node:1|2,script:string,input?:string) {
    const { c } = this;
    return command('ssh',['-F','/dev/null','-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes',
      '-o','ConnectTimeout=8','-o','UserKnownHostsFile=' + cache + '/known_hosts','-i',cache + '/id',
      '-p',String(node === 1 ? c.ports.NODE1_SSH:c.ports.NODE2_SSH),'ops@' + c.host,script],input);
  }
  async scrape(enabled:boolean) {
    const data = enabled ? readFileSync('e2e/remote/prometheus/prometheus.yml','utf8') : 'scrape_configs: []\n';
    this.compose(['exec','-T','--user','0','prometheus','sh','-ec',
      'cat >/etc/prometheus/prometheus.yml.new && mv /etc/prometheus/prometheus.yml.new /etc/prometheus/prometheus.yml'],data);
    const res = await fetch(this.c.origin(this.c.ports.PROMETHEUS) + '/-/reload',
      {method:'POST',signal:AbortSignal.timeout(10000)});
    if (!res.ok) throw Error('Prometheus reload HTTP ' + res.status);
  }
  private stage() {
    const { c, s } = this;
    if (!c.reuse && ['127.0.0.1','localhost'].includes(c.host))
      throw Error('Set E2E_REMOTE_HOST to a GitLab address reachable from the Runner and Pods');
    if (!existsSync(cache + '/id')) command('ssh-keygen',['-q','-t','ed25519','-N','','-f',cache + '/id']);
    const vars: Record<string,string> = { E2E_REMOTE_HOST: c.host, JMS_SECRET:s.jmsSecrets[0], JMS_BOOTSTRAP:s.jmsSecrets[1],
      JMS_DB_PASSWORD:s.jmsSecrets[2], JMS_REDIS_PASSWORD:s.jmsSecrets[3], MYSQL_ROOT_PASSWORD: s.mysql,
      PUBLIC_KEY: readFileSync(cache + '/id.pub','utf8').trim().split(' ').slice(0,2).join(' ') };
    for (const [key,val] of Object.entries(c.ports)) vars['E2E_' + key + '_PORT'] = String(val);
    if (!c.remote) {
      vars.PROMETHEUS_DIR = cache + '/prometheus';
      mkdirSync(vars.PROMETHEUS_DIR,{recursive:true,mode:0o755});
      writeFileSync(vars.PROMETHEUS_DIR + '/prometheus.yml',readFileSync('e2e/remote/prometheus/prometheus.yml'));
      command('chmod',['755',vars.PROMETHEUS_DIR]);
      command('chmod',['644',vars.PROMETHEUS_DIR + '/prometheus.yml']);
      vars.E2E_REMOTE_WEBHOOK_PORT = vars.E2E_SSH_REVERSE_PORT = String(c.ports.LOCAL_WEBHOOK);
      if (process.platform === 'linux') vars.BRIDGE_BIND = command('docker',['network','inspect','bridge','--format','{{(index .IPAM.Config 0).Gateway}}']);
    }
    const contents = Object.entries(vars).map(([k,v]) => k + '=' + JSON.stringify(v)).join('\n') + '\n';
    if (!c.remote) writeFileSync(cache + '/compose.env',contents,{ mode: 0o600 });
    else {
      const archive = execFileSync('tar',['-C','e2e/remote','-cf','-','docker-compose.yml','.dockerignore','runner','prometheus','target-node']);
      command('ssh',[...c.ssh,c.target,'umask 077; mkdir -p ' + c.dir + ' && cd ' + c.dir +
        ' && test "$(stat -c %u .)" = "$(id -u)" && test ! -L .env.stack && tar -xf - && chmod 755 prometheus && chmod 644 prometheus/prometheus.yml'],archive);
      command('ssh',[...c.ssh,c.target,'umask 077; cd ' + c.dir + ' && cat > .env.stack'],contents);
    }
  }
  private async bootstrap() {
    const { c,s } = this;
    if (!c.reuse && !s.admin) {
      s.admin = this.compose(['exec','-T','gitlab','gitlab-rails','runner','-'],`
ApplicationSetting.current.update!(allow_local_requests_from_web_hooks_and_services: true,
 outbound_local_requests_whitelist: ['host.docker.internal','127.0.0.1','172.16.0.0/12'])
u = User.find_by_username!('root')
t = u.personal_access_tokens.create!(name: 'fixture-admin', scopes: [:api], expires_at: 30.days.from_now)
puts t.token
`).split('\n').at(-1)!;
      this.save();
    }
    for (const role of roles) {
      if (s.users[role]?.token) continue;
      const username = role + (c.reuse ? '_' + s.id : '');
      const { id } = s.users[role] || await this.api('/users','admin','POST',{ username, name: role, password: secret() + 'Az1!',
        email: username + '@example.org', skip_confirmation: true });
      s.users[role] = { id,username,token:'' };
      this.save();
      const { token } = await this.api('/users/' + id + '/personal_access_tokens','admin','POST',{ name: 'fixture', scopes: ['api','write_repository'] });
      s.users[role] = { id, username, token };
      this.save();
    }
    if (!s.read) {
      s.read = (await this.api('/users/' + s.users.bot.id + '/personal_access_tokens','admin','POST',
        { name: 'fixture-read', scopes: ['read_api','read_repository'] })).token;
      this.save();
    }
    if (!c.reuse) this.compose(['exec','-T','--user','0','gitlab-runner','chown','gitlab-runner','/srv/ci']);
    if (!c.reuse && !s.runner) {
      const runner = await this.api('/user/runners','admin','POST',{ runner_type: 'instance_type', description: 'detent', run_untagged: true });
      this.compose(['exec','-T','gitlab-runner','sh','-c',
        'read -r CI_SERVER_TOKEN; export CI_SERVER_TOKEN; gitlab-runner register --non-interactive --url http://gitlab --clone-url http://gitlab --executor shell'],runner.token + '\n');
      s.runner = runner.id;
      this.save();
    }
    if (!c.reuse) {
      this.compose(['exec','-T','--user','0','gitlab-runner','sh','-ec',
        "if test -f /etc/gitlab-runner/config.toml; then sed -i 's/^concurrent = [0-9][0-9]*$/concurrent = 4/' /etc/gitlab-runner/config.toml; fi"]);
    }
    await poll('online GitLab runner',async () => (await this.api('/runners/all?status=online&per_page=100'))
      .some((r: {id: number}) => c.reuse || r.id === s.runner));
  }
  private tunnelAlive() {
    if (!this.s.pid) return false;
    try {
      const cmd = command('ps',['-ww','-p',String(this.s.pid),'-o','command=']);
      return cmd.includes('ssh ') && cmd.includes(reverseArgs(this.c).slice(-3).join(' '));
    } catch { return false; }
  }
  async up() {
    this.stage();
    this.compose(['up','-d','--build','--wait']);
    const { c,s } = this;
    const k3s = this.compose(['ps','-q','k3s']);
    if (!/^[a-f0-9]{12,64}$/.test(k3s)) throw Error('Missing K3s container');
    const image = 'detent-node-detent-' + s.id + ':local';
    const transfer = 'docker save ' + image + ' | docker exec -i ' + k3s + ' ctr -n k8s.io images import -';
    await poll('K3s containerd',async () => {
      try { return !!this.compose(['exec','-T','k3s','ctr','version']); } catch { return false; }
    });
    if (c.remote) command('ssh',[...c.ssh,c.target,"bash -o pipefail -c '" + transfer + "'"]);
    else command('bash',['-o','pipefail','-c',transfer]);
    this.compose(['exec','-T','k3s','ctr','-n','k8s.io','images','tag','--force','docker.io/library/' + image,
      'docker.io/library/order-runtime:local']);
    await this.bootstrap();
    const result = this.compose(['exec','-T','jms-core','python','apps/manage.py','shell','-c',
      'import sys; exec(sys.stdin.read())'],readFileSync('e2e/remote/bootstrap-jms.py','utf8'));
    s.jms = JSON.parse(result.split('\n').find(line => line.startsWith('{"adminUserId"')) ?? 'null');
    if (!s.jms?.node2AssetId || !s.jms.writeKeySecret) throw Error('JumpServer bootstrap failed');
    s.jms.kokoKey = await poll('KoKo SSH host key',async () => {
      try {
        return command('ssh-keyscan',['-T','5','-p',String(c.ports.KOKO),c.host]).split('\n')
          .find(line => line.includes(' ssh-'))?.split(' ').slice(1).join(' ');
      } catch { return false; }
    });
    this.s.hostKeys = await poll('target SSH host keys',async () => {
      try {
        return [1,2].map(i => this.compose(['exec','-T','target-node-0' + i,'cat','/etc/ssh/ssh_host_ed25519_key.pub']));
      } catch { return undefined; }
    });
    writeFileSync(cache + '/known_hosts',this.s.hostKeys.map((key,i) =>
      '[' + this.c.host + ']:' + (i ? this.c.ports.NODE2_SSH : this.c.ports.NODE1_SSH) + ' ' + key).join('\n') + '\n');
    const controller = await poll('Ansible controller',async () => {
      try { return this.ssh(1,'cat .ssh/id_ed25519.pub'); } catch { return false; }
    });
    for (const node of [1,2] as const) {
      this.ssh(node,'cat >.ssh/authorized_keys',readFileSync(cache + '/id.pub','utf8').trim() + '\n' + controller + '\n');
    }
    this.ssh(1,'cat >.ssh/known_hosts',s.hostKeys.map((key,i) => 'target-node-0' + (i+1) + ' ' + key).join('\n') + '\n');
    if (this.c.remote && !this.tunnelAlive()) {
      const log = openSync(cache + '/tunnel.log','a',0o600);
      const tunnel = spawn('ssh',reverseArgs(this.c),{ detached: true, stdio: ['ignore',log,log] });
      closeSync(log);
      await once(tunnel,'spawn');
      tunnel.unref();
      this.s.pid = tunnel.pid;
    }
    this.save();
    await this.preflight();
  }
  async preflight() {
    const { c } = this;
    for (const url of [c.gitlab + '/users/sign_in', c.origin(c.ports.JUMPSERVER) + '/api/health/',
      c.origin(c.ports.PROMETHEUS) + '/-/ready']) {
      await poll(url,async () => fetch(url,{signal: AbortSignal.timeout(5000)}).then(r => r.ok, () => false),60000);
    }
    const db = await this.db();
    try {
      const [version] = await db.query('SELECT VERSION() version');
      if (!Array.isArray(version) || !String((version[0] as {version:string}).version).startsWith('8.'))
        throw Error('A dedicated MySQL 8 instance is required');
    } finally { await db.end(); }
    await this.api('/user','bot');
    if (!c.reuse) {
      if (!(await this.api('/runners/' + this.s.runner)).online) throw Error('Runner offline');
      this.compose(['exec','-T','--user','0','gitlab-runner','sh','-ec',
        "if test -f /etc/gitlab-runner/config.toml; then sed -i 's/^concurrent = [0-9][0-9]*$/concurrent = 4/' /etc/gitlab-runner/config.toml; fi"]);
    }
    if (!command('ssh-keyscan',['-T','5','-p',String(c.ports.KOKO),c.host]).includes(this.s.jms.kokoKey))
      throw Error('KoKo host key changed');
    for (const node of [1,2] as const) if (this.ssh(node,'whoami') !== 'ops') throw Error('SSH identity');
    await poll('ready K3s node via bastion',async () => {
      try { return this.ssh(1,'kubectl get nodes --no-headers').includes(' Ready '); } catch { return false; }
    });
    const challenge = secret();
    const root = mkdtempSync(cache + '/probe-');
    writeFileSync(root + '/' + challenge,challenge);
    const listener = spawn('python3',['-m','http.server',String(c.ports.LOCAL_WEBHOOK),'--bind','127.0.0.1',
      '--directory',root],{stdio:'ignore'});
    try {
      await once(listener,'spawn');
      await poll('reverse webhook from GitLab',async () => {
        if (c.remote && !this.tunnelAlive()) throw Error('SSH reverse tunnel exited, see tunnel.log');
        if (listener.exitCode !== null) throw Error('Local webhook port unavailable');
        try {
          return this.compose(['exec','-T',c.reuse ? 'target-node-01':'gitlab','curl','-fsS','--max-time','5',
            new URL('/' + challenge,c.callback).href]) === challenge;
        } catch { return false; }
      },30000);
    } finally {
      if (listener.exitCode === null && listener.pid) {
        const stopped = once(listener,'exit');
        listener.kill();
        await stopped;
      }
      rmSync(root,{recursive:true,force:true});
    }
  }
  async down() {
    if (this.tunnelAlive()) {
      process.kill(this.s.pid!,'SIGTERM');
      await poll('tunnel shutdown',async () => !this.tunnelAlive(),10000,200);
    }
    if (this.c.reuse) for (const user of Object.values(this.s.users))
      await this.api('/users/' + user.id,'admin','DELETE',undefined,true);
    this.compose(['down','-v','--remove-orphans']);
    if (this.c.remote) command('ssh',[...this.c.ssh,this.c.target,'cd ' + this.c.dir + ' && unlink .env.stack']);
    rmSync(cache,{ recursive:true,force:true });
  }
}
