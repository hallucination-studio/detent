import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stringify } from 'yaml';
import type { Connection } from 'mysql2/promise';
import { createRemoteGatewayClient } from '../../channels/executor.ts';
import { keyringConfigSchema } from '../../executor/contracts.ts';
import { redactOutbound } from '../../gitlab/src/redact.ts';
import { cache, poll, roles, secret, type Stack } from './stack.ts';
import type { Verifier } from './verifier.ts';
import type { WebhookMux } from './webhook-mux.ts';

export type Suite = 'order_api' | 'quota_ledger';
const local = (port: number) => 'http://127.0.0.1:' + port;
const minimal = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8', HOST: '127.0.0.1' };
const roleNames = { control:'ctl', clearinghouse:'ch', kill_switch:'ks' };
const domains = { control:'executor', clearinghouse:'clearinghouse', kill_switch:'effects' };

async function allocateLocalPorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createNetServer());
  try {
    await Promise.all(servers.map(async server => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }));
    return servers.map(server => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('PORT_ALLOCATION_FAILED');
      return addr.port;
    });
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
}

async function capture<T>(read:() => T | Promise<T>) {
  try { return (await read()) ?? null; }
  catch (error) { return {captureError:error instanceof Error ? error.message : String(error)}; }
}

function logTail(path:string) {
  const fd = openSync(path,'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size,16 * 1024));
    const n = readSync(fd,buffer,0,buffer.length,size - buffer.length);
    const lines = buffer.toString('utf8',0,n).trimEnd().split('\n');
    if (size > buffer.length) lines.shift(); // Skip a partial record at the boundary.
    return path.endsWith('/reads.jsonl') ? lines.slice(-40) : lines;
  } finally { closeSync(fd); }
}

function recentSessions(roots:string[]) {
  const files = new Map<string,number>();
  function visit(dir:string,depth:number,inSessions:boolean) {
    if (depth > 6) return;
    try {
      if (!lstatSync(dir).isDirectory()) return;
      for (const entry of readdirSync(dir,{withFileTypes:true})) {
        if (entry.name === '.repo-mirrors' || entry.name === 'workspace') continue;
        const path = dir + '/' + entry.name;
        if (entry.isDirectory()) visit(path,depth+1,inSessions || entry.name === 'sessions');
        if (inSessions && entry.isFile() && entry.name.endsWith('.jsonl')) {
          try { files.set(path,lstatSync(path).mtimeMs); }
          catch { continue; } // Active sessions may disappear during cleanup.
        }
      }
    } catch { return; } // Other session roots can still be available.
  }
  for (const root of roots) visit(root,0,false);
  return [...files].sort((a,b) => b[1] - a[1]).slice(0,6);
}

async function sessionTail(path:string,sanitize:(value:unknown) => unknown) {
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) return [];
    const lines:string[] = [];
    // Snapshot the length so a live writer cannot keep the dump open.
    for await (const line of file.readLines({end:stat.size-1,autoClose:false})) {
      if (!line.trim()) continue;
      if (lines.length === 25) lines.shift();
      lines.push(line);
    }
    return lines.map(line => {
      let parsed:unknown;
      try {
        parsed = JSON.parse(line,(key,value) =>
          /^(?:authorization|cookie|password|token|secret|(?:api|private)[_-]?key|(?:access|refresh)[_-]?token)$/i.test(key)
            ? '[redacted]' : value);
      } catch { parsed = line; }
      const safe = sanitize(parsed);
      if (typeof safe === 'string') return safe.slice(0,2000);
      const text = JSON.stringify(safe);
      return text.length > 2000 ? text.slice(0,2000) : safe;
    });
  } finally { await file.close(); }
}

const snapshots = [
  ['control','cases','case_id,origin_channel,origin_project_id,origin_topic,thread_scope,speaker_id,audience,status,session_id,budget_json,updated_at','updated_at'],
  ['control','inbox_wakeups','wakeup_id,case_id,kind,state,generation,payload_json,updated_at','updated_at'],
  ['control','webhook_inbox','event_key,source,attempts,last_error,state,updated_at','updated_at'],
  ['clearinghouse','grants','*','expires_at'],
  ['clearinghouse','effect_attempts','*','dispatched_at'],
  ['clearinghouse','receipts','*','seq'],
  ['kill_switch','protections','*','created_at'],
] as const;

type ProtectedBranchRecord = {
  name: string;
  push_access_levels: { access_level: number }[];
  merge_access_levels: { access_level: number }[];
};

export async function protectHubMain(
  apiCall: Stack['api'],
  projectId: number,
  timeout = 30000,
  delay = 500,
): Promise<ProtectedBranchRecord> {
  const listPath = '/projects/' + projectId + '/protected_branches';
  const protectedMain = listPath + '/main';
  let waitedInitialEmpty = false;
  let stable = 0;
  // GitLab PostReceive creates default-branch protection asynchronously without a DB unique index on (project_id, name).
  // Poll the list endpoint (not find_by! LIMIT 1), purge all duplicate or non-zero 'main' rows, and require three
  // consecutive clean list reads so late concurrent PostReceive inserts are caught and converged.
  const protection = await poll('protected hub main', async () => {
    const list = await apiCall(listPath, 'root_owner') as ProtectedBranchRecord[];
    const mains = list.filter(branch => branch.name === 'main');
    if (!mains.length && !waitedInitialEmpty) {
      waitedInitialEmpty = true;
      return false;
    }
    const clean = mains.length === 1 &&
      mains[0].push_access_levels.length > 0 &&
      mains[0].push_access_levels.every(level => level.access_level === 0) &&
      mains[0].merge_access_levels.length > 0 &&
      mains[0].merge_access_levels.every(level => level.access_level === 40);
    if (clean) {
      if (++stable >= 3) return mains[0];
      return false;
    }
    stable = 0;
    for (let i = 0; i <= mains.length; i++) {
      await apiCall(protectedMain, 'root_owner', 'DELETE', undefined, true);
    }
    try {
      await apiCall(listPath, 'root_owner', 'POST', { name: 'main', push_access_level: 0, merge_access_level: 40 });
    } catch (error) {
      if (error instanceof Error && error.message.endsWith('HTTP 409')) return false;
      throw error;
    }
    return false;
  }, timeout, delay);
  assert(protection.push_access_levels.length > 0 &&
    protection.push_access_levels.every(level => level.access_level === 0));
  return protection;
}

export class LocalDetent {
  stack: Stack;
  name: Suite;
  run = secret().slice(0,10);
  projects: Record<string,number> = {};
  db!: Connection;
  group: string;
  dir: string;
  tmp = mkdtempSync('/tmp/detent-e2e-');
  logs: string;
  initial: Record<string,string> = {};
  databases = { control:'', clearinghouse:'', kill_switch:'' };
  replyKey = secret();
  token = secret();
  webhook = secret();
  releaseHook = secret();
  killKey = secret();
  billingUser: string;
  ports: { killSwitch: number; executor: number; channel: number };
  gateway: ReturnType<typeof createRemoteGatewayClient>;
  private mux?: WebhookMux;
  private cleanups: (() => Promise<unknown>)[] = [];
  private children: ChildProcess[] = [];
  private dbEnv: Record<string,NodeJS.ProcessEnv> = {};
  private billing = secret();
  private runtimeSecrets:string[] = [];
  constructor(stack: Stack, name: Suite, mux?: WebhookMux) {
    this.name = name;
    this.stack = stack;
    this.mux = mux;
    this.ports = {
      killSwitch: stack.c.ports.KILL_SWITCH,
      executor: stack.c.ports.EXECUTOR,
      channel: stack.c.ports.LOCAL_WEBHOOK,
    };
    this.billingUser = 'billing_ro_' + this.run;
    this.gateway = createRemoteGatewayClient(local(this.ports.executor),this.token);
    this.group = 'e2e-' + (name === 'order_api' ? 'order-' : 'quota-') + this.run;
    // Keep Lab ancestors outside the checkout and DSH's writable temporary roots.
    this.dir = join(homedir(),'.cache','detent-e2e-runtime',this.group);
    this.logs = cache + '/logs/' + name + '/' + this.run;
  }
  private async database(name: string, user: string, password: string, grants: string) {
    const sql = (stmt: string) => this.db.query(stmt);
    await sql('CREATE DATABASE `' + name + '` CHARACTER SET utf8mb4');
    this.cleanups.push(async () => {
      await sql('DROP DATABASE `' + name + '`');
      if (name === 'quota_billing') rmSync(cache + '/billing-owner',{force:true});
    });
    if (name === 'quota_billing') writeFileSync(cache + '/billing-owner',user,{flag:'wx'});
    await this.db.query("CREATE USER ?@'%' IDENTIFIED BY ?",[user,password]);
    this.cleanups.push(() => this.db.query("DROP USER ?@'%'",[user]));
    const pattern = name.replaceAll('_','\\_');
    await this.db.query("GRANT " + grants + " ON `" + pattern + "`.* TO ?@'%'",[user]);
  }
  private async migrate() {
    this.db = await this.stack.db();
    this.cleanups.push(() => this.db.end());
    for (const role of Object.keys(domains) as (keyof typeof domains)[]) {
      const name = 'detent_e2e_' + roleNames[role] + '_' + this.run;
      this.databases[role] = name;
      const password = secret();
      this.runtimeSecrets.push(password);
      await this.database(name,name,password,'CREATE, ALTER, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE');
      const values = { ...this.stack.c.mysql, user:name, password, database:name };
      const env = Object.fromEntries(Object.entries(values).map(([key,value]) =>
        ['DETENT_' + role.toUpperCase() + '_MYSQL_' + key.toUpperCase(),String(value)]));
      this.dbEnv[role] = env;
      execFileSync(process.execPath,['dist/scripts/apply-migrations.js','--domain',domains[role],'--role',role],
        { env:{ ...minimal,...env },stdio:'pipe' });
      await this.db.query("REVOKE CREATE, ALTER, INDEX, REFERENCES ON `" + name.replaceAll('_','\\_') + "`.* FROM ?@'%'",[name]);
    }
    if (this.name === 'quota_ledger') {
      const [lock] = await this.db.query("SELECT GET_LOCK('detent.quota_billing',0) acquired");
      assert(Array.isArray(lock) && (lock[0] as {acquired:number}).acquired === 1,'Billing database busy');
      // Recover only a previous run of this stack, never an unrelated database.
      const marker = cache + '/billing-owner';
      if (existsSync(marker)) {
        const previous = readFileSync(marker,'utf8');
        assert(/^billing_ro_[a-f0-9]{10}$/.test(previous));
        await this.db.query('DROP DATABASE IF EXISTS `quota_billing`');
        await this.db.query("DROP USER IF EXISTS ?@'%'",[previous]);
        rmSync(marker);
      }
      await this.database('quota_billing',this.billingUser,this.billing,'SELECT');
      await this.db.query('CREATE TABLE quota_billing.settlements(id INT PRIMARY KEY, items INT, status VARCHAR(32))');
      await this.db.query("INSERT INTO quota_billing.settlements VALUES (1,137,'SIGNATURE_MISMATCH'),(2,80,'SIGNATURE_MISMATCH'),(3,3,'OK')");
    }
  }
  private async seed() {
    const { stack, group } = this;
    const { id } = await stack.api('/groups','admin','POST',{ name:group,path:group,visibility:'private' });
    this.cleanups.push(() => stack.api('/groups/' + id,'admin','DELETE'));
    for (const role of roles) {
      const access_level = { bot:40, root_owner:50, dev_user:30, prod_owner:40, outsider_user:20 }[role];
      await stack.api('/groups/' + id + '/members','admin','POST',{ user_id:stack.s.users[role].id,access_level });
    }
    const order = this.name === 'order_api';
    const root = 'e2e/fixtures/' + (order ? 'case1-order-api' : 'case2-quota-ledger');
    for (const name of ['hub',this.name,...(order ? ['order_helm','order_ansible'] : [])]) {
      const project = await stack.api('/projects','root_owner','POST',{ name, namespace_id:id, visibility:'private',
        initialize_with_readme:false, shared_runners_enabled:true });
      this.projects[name] = project.id;
      const cwd = this.dir + '/seed-' + name;
      mkdirSync(cwd);
      if (name !== 'hub') cpSync(root + '/' + name,cwd,{ recursive:true,filter: path => !/__pycache__|\.pytest_cache|\.pyc$/.test(path) });
      if (name === 'order_helm') {
        const path = cwd + '/values-prod.yaml';
        writeFileSync(path,readFileSync(path,'utf8').replace('packageUrl: ""','packageUrl: ' + this.packageUrl('v1.0.0')));
      }
      if (name === 'quota_ledger') {
        const project = '/projects/' + this.projects[name];
        await stack.api(project + '/protected_tags','root_owner','POST',{ name:'v*',create_access_level:40 });
        for (const [key,value] of Object.entries({RELEASE_HOOK:this.releaseHook,
          E2E_REMOTE_WEBHOOK_PORT:new URL(stack.c.callback).port})) {
          await stack.api(project + '/variables','root_owner','POST',{key,value,protected:true,masked_and_hidden:key === 'RELEASE_HOOK',raw:true});
        }
      } else if (name === 'order_api') {
        await stack.api('/projects/' + this.projects[name] + '/variables','root_owner','POST',{
          key:'ORDER_CI_RELEASE_SPEC',
          value:JSON.stringify({ path:'src/release.json',content:{ schemaVersion:1,exportVersion:'1.1.0' } }),
          protected:false,masked:false,raw:true });
      }
      const auth = Buffer.from('oauth2:' + stack.s.users.root_owner.token).toString('base64');
      const git = (...args:string[]) => execFileSync('git',args,{ cwd,stdio:'pipe',encoding:'utf8',env:{ ...minimal,
        GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_TERMINAL_PROMPT:'0',
        GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'http.extraHeader', GIT_CONFIG_VALUE_0:'Authorization: Basic ' + auth } }).trim();
      git('init','-q','-b','main');
      git('add','.');
      git('-c','user.name=Fixture','-c','user.email=fixture@example.org','commit','-qm','Initial baseline','--allow-empty');
      this.initial[name] = git('rev-parse','HEAD');
      git('push',stack.c.gitlab + '/' + group + '/' + name + '.git','main');
      const api = '/projects/' + project.id;
      if (name === 'hub') {
        assert.equal((await stack.api(api + '/repository/tree?ref=main')).length,0);
        await protectHubMain((path,role,method,data,optional) => stack.api(path,role,method,data,optional),project.id);
        await stack.api(api + '/hooks','root_owner','POST',{ url:stack.c.callback,token:this.webhook,
          issues_events:true, note_events:true, push_events:true, pipeline_events:true, merge_requests_events:true });
      } else if (name === 'order_api') {
        await stack.api(api + '/repository/branches','root_owner','POST',{ branch:'dev',ref:'main' });
      }
    }
  }
  packageUrl(version:string) {
    return this.stack.c.gitlab + '/api/v4/projects/' + this.projects[this.name] + '/packages/generic/' +
      this.name + '/' + version + '/' + (this.name === 'order_api' ? 'app.py':'quota_ledger');
  }
  private async baseline() {
    const {stack,name} = this;
    const order = name === 'order_api';
    const api = '/projects/' + this.projects[name];
    const version = order ? 'v1.0.0':'v1.9.0';
    const token = await stack.api(api + '/deploy_tokens','root_owner','POST',
      {name:'registry-reader',scopes:['read_package_registry']});
    this.runtimeSecrets.push(token.token);
    const header = 'header = "Deploy-Token: ' + token.token + '"\n';
    if (order) {
      this.cleanups.push(() => stack.scrape(true));
      await stack.scrape(true);
      stack.ssh(1,'kubectl create namespace order-prod --dry-run=client -o yaml | kubectl apply -f -');
      stack.ssh(1,'kubectl -n order-prod create secret generic order-package --from-file=curl=/dev/stdin --dry-run=client -o yaml | kubectl apply -f -',header);
      for (const node of [1,2] as const) stack.ssh(node,'echo max_export_workers=4 > /etc/order-api/node.conf');
    } else {
      // Reset only the isolated fixture daemon between cases. Never truncate a run's audit trail.
      stack.compose(['exec','-T','target-node-01','sh','-ec',
        'cd /opt/quota-ledger; pkill -x quota_ledger || test $? = 1; ' +
        'mkdir -p history/' + this.run + '; for f in current daemon.pid rollout.log daemon.log; do ' +
        'if test -e "$f" || test -L "$f"; then mv "$f" history/' + this.run + '/; fi; done']);
      stack.ssh(1,'cd /opt/quota-ledger && umask 077 && cat >registry.curl',header);
      stack.ssh(1,'cd /opt/quota-ledger && cat >registry.url',this.packageUrl(version).split('/' + version + '/')[0]);
    }
    await stack.api(api + '/repository/tags','root_owner','POST',{tag_name:version,ref:'main'});
  }
  private launch(name:string, file:string, env:NodeJS.ProcessEnv) {
    for (const key of ['DETENT_SIGNING_KEY','DETENT_LEDGER_KEY','BOT_TURN_KEY','DEEPSEEK_API_KEY',
      'DETENT_JEV_API_KEY','DETENT_JEV_TOKEN'])
      if (env[key]) this.runtimeSecrets.push(env[key]);
    const trace = name === 'executor' ? ['--import','./e2e/harness/observe.mjs'] : [];
    const child = spawn(process.execPath,[...trace,file],{ env:{ ...minimal,...env }, stdio:['ignore','pipe','pipe'] });
    this.children.push(child);
    const log = (stream:string,data:Buffer) => appendFileSync(this.logs + '/' + name + '.jsonl',
      JSON.stringify({ time:new Date(),stream,text:data.toString() }) + '\n',{mode:0o600});
    child.stdout.on('data',chunk => log('stdout',chunk));
    child.stderr.on('data',chunk => log('stderr',chunk));
    child.on('error',error => log('error',Buffer.from(error.name)));
  }
  alive() {
    if (this.children.some(child => child.exitCode !== null || child.signalCode))
      throw Error('Detent process exited. See ' + this.logs);
  }
  async start() {
    const { c,s } = this.stack;
    if (this.mux) {
      const [killSwitch, executor, channel] = await allocateLocalPorts(3);
      this.ports = { killSwitch, executor, channel };
      this.gateway = createRemoteGatewayClient(local(this.ports.executor), this.token);
      await this.mux.register(this);
    }
    mkdirSync(this.logs,{recursive:true});
    mkdirSync(this.dir + '/mirror-executor',{recursive:true});
    mkdirSync(this.dir + '/mirror-channel',{recursive:true});
    await this.migrate();
    await this.seed();
    const quota = this.name === 'quota_ledger';
    const http = (id:string,origin:string) => ({id,kind:'http',origin,
      allowedInsecureHosts:[new URL(origin).hostname],read:{kind:'none'}});
    const signature = (prefix:string) => ({kind:'http-signature-hmac-sha256',keyIdEnv:prefix + '_ID',secretEnv:prefix + '_SECRET',
      staticHeaders:{'X-JMS-ORG':'00000000-0000-0000-0000-000000000002'}});
    const keyring = keyringConfigSchema.parse({ services:[
      { kind:'git',id:'gitlab',provider:'gitlab',origin:c.gitlab,allowedInsecureHosts:[new URL(c.gitlab).hostname],
        botId:String(s.users.bot.id),readTokenEnv:'GITLAB_READ_TOKEN',writeTokenEnv:'GITLAB_WRITE_TOKEN',webhookSecretEnv:'GITLAB_WEBHOOK_SECRET' },
      { ...http('gitlab_api',c.gitlab),maxResponseBytes:32 << 20,defaultTimeoutMs:120000,
        read:{kind:'header',headerName:'PRIVATE-TOKEN',valueEnv:'GITLAB_READ_TOKEN'},
        write:{kind:'header',headerName:'PRIVATE-TOKEN',valueEnv:'GITLAB_WRITE_TOKEN'},
        denyPathPrefixes:['/api/v4/admin','/api/v4/application','/api/v4/personal_access_tokens',
          ...Object.values(this.projects).map(id => '/api/v4/projects/' + id + '/variables')] },
      { ...http('jumpserver',c.origin(c.ports.JUMPSERVER)),read:signature('JMS_READ'),write:signature('JMS_WRITE') },
      http('prometheus',c.origin(c.ports.PROMETHEUS)),http('order_k8s_http',c.origin(c.ports.K3S_APP)),
      ...(quota ? [http('quota_app_http',c.origin(c.ports.NODE1_APP))] : []),
      ...s.hostKeys.map((hostKey,i) => ({ kind:'ssh',id:'target-node-0' + (i+1),host:c.host,
        ...(i === 0 && { environment:'prod' }),
        port:i ? c.ports.NODE2_SSH:c.ports.NODE1_SSH,hostKey,level:'internal',defaultTimeoutMs:360000,
        description:i ? 'payments_prod control host':'order_prod bastion host',
        readCommandPrefixes:['hostname','whoami','uptime','kubectl get pods','kubectl get deployment','kubectl get nodes','helm status','/opt/quota-ledger/ctl.sh status',
          ...(i === 0 ? ['cat /etc/order-api/node.conf'] : [])],
        auth:{kind:'static-key',privateKeyEnv:'NODE_KEY',usernameEnv:'NODE_USER'} })),
      { kind:'ssh',id:'jms_koko',host:c.host,port:c.ports.KOKO,hostKey:s.jms.kokoKey,readCommandPrefixes:['hostname','whoami','uptime'],
        auth:{kind:'http-minted-ephemeral',issuerServiceId:'jumpserver',mintPath:'/api/v1/authentication/connection-token/',
          bodyTemplate:{user:s.jms.adminUserId,asset:'${assetId}',account:'ops',protocol:'ssh'},
          usernamePath:'/id',usernamePrefix:'JMS-',passwordPaths:['/value','/secret','/token']} },
      ...(quota ? [{ kind:'sql',id:'billing_db',level:'confidential',host:c.mysql.host,port:c.mysql.port,
        database:'quota_billing',allowedInsecureHosts:[c.mysql.host],allowedSchemas:['quota_billing'],readUserEnv:'BILLING_USER',readPasswordEnv:'BILLING_PASSWORD' }] : []),
    ] });
    const keyFile = this.dir + '/keyring.yaml';
    writeFileSync(keyFile,stringify(keyring),{mode:0o600});
    const shared = { DETENT_KEYRING_FILE:keyFile, DETENT_EXECUTOR_TOKEN:this.token,
      DETENT_GIT_REMOTE:c.gitlab + '/' + this.group + '/hub.git',DETENT_GIT_READ_TOKEN:s.read,DETENT_GIT_REF:'main',
      DETENT_HUB_REFRESH_MS:'5000',DETENT_PERMISSION_DOMAIN:this.group,DETENT_ARTIFACT_DIR:this.dir + '/artifacts',
      GITLAB_BASE_URL:c.gitlab,GITLAB_READ_TOKEN:s.read,GITLAB_PROJECT_ID:String(this.projects.hub),
      GITLAB_MIN_ACCESS_LEVEL:'30',GITLAB_BOT_ID:String(s.users.bot.id),GITLAB_REPLY_KEY:this.replyKey,...this.dbEnv.control };
    const health = async (port:number) => poll('health ' + port,async () => {
      this.alive();
      return fetch(local(port) + '/healthz',{ signal:AbortSignal.timeout(2000) }).then(r => r.ok,() => false);
    });
    this.launch('kill-switch','dist/effects/src/kill-switch-server.js',{ ...this.dbEnv.kill_switch,DETENT_KILL_SWITCH_PORT:String(this.ports.killSwitch),
      DETENT_KILL_SWITCH_SECRET:this.killKey,DETENT_SHRINK_ACTIONS:JSON.stringify({
        'order_api:prod:target-node-01:hold':['block_new_writes','degrade_readonly'] }) });
    await health(this.ports.killSwitch);
    this.launch('executor','dist/executor/main.js',{ ...shared,DETENT_GIT_REPO:this.dir + '/mirror-executor',...this.dbEnv.clearinghouse,...this.dbEnv.kill_switch,
      DETENT_ROOT_OWNERS:'gitlab:' + s.users.root_owner.id,DETENT_SIGNING_KEY:secret(),DETENT_LEDGER_KEY:secret(),
      DETENT_AUTHORITY_MODE:'auto', DETENT_EXECUTOR_PORT:String(this.ports.executor),GITLAB_WRITE_TOKEN:s.users.bot.token,
      GITLAB_WEBHOOK_SECRET:this.webhook, NODE_KEY:cache + '/id',NODE_USER:'ops',
      JMS_READ_ID:s.jms.accessKeyId,JMS_READ_SECRET:s.jms.accessKeySecret,JMS_WRITE_ID:s.jms.writeKeyId,JMS_WRITE_SECRET:s.jms.writeKeySecret,
      E2E_OBSERVE_FILE:this.logs + '/reads.jsonl',E2E_OBSERVE_ORIGINS:JSON.stringify({
        [c.gitlab]:'gitlab',[c.origin(c.ports.JUMPSERVER)]:'jumpserver',[c.origin(c.ports.PROMETHEUS)]:'prometheus',
        [c.origin(c.ports.K3S_APP)]:'order_k8s_http',...(quota && { [c.origin(c.ports.NODE1_APP)]:'quota_app_http' })}),
      BILLING_USER:this.billingUser,BILLING_PASSWORD:this.billing });
    const info = await poll('executor hubInfo',async () => {
      this.alive();
      try { return await this.gateway.hubInfo(); } catch { return undefined; }
    });
    assert(info.isBootstrap && info.revision === this.initial.hub);
    const env = process.env;
    this.launch('channel','dist/channels/gitlab/main.js',{ ...shared, DETENT_GIT_REPO:this.dir + '/mirror-channel', TMPDIR:this.tmp, PORT:String(this.ports.channel),
      DETENT_EXECUTOR_URL:local(this.ports.executor),BOT_DATA_ROOT:this.dir + '/bot',BOT_TURN_KEY:secret(),GITLAB_BOT_USERNAME:s.users.bot.username,
      GITLAB_WEBHOOK_SECRET:this.webhook,GITLAB_COLLAB_TOKEN:s.users.bot.token,DETENT_SCHEDULER_TICK_MS:'5000',
      DETENT_WEBHOOK_SOURCES:JSON.stringify(quota ? [{source:'release_ci',auth:{kind:'hmac-sha256',secretEnv:'RELEASE_HOOK'},
        eventIdPath:'/eventId',targetIdPath:'/releaseTag',shaPath:'/commitSha',statusPath:'/status',summaryPath:'/summary',
        terminalStatuses:['published']}] : []),RELEASE_HOOK:this.releaseHook,DEEPSEEK_API_KEY:env.DEEPSEEK_API_KEY,
      DEEPSEEK_BASE_URL:env.DEEPSEEK_BASE_URL,DETENT_MODEL_PROVIDER:env.DETENT_MODEL_PROVIDER,DETENT_MODEL_NAME:env.DETENT_MODEL_NAME,
      DETENT_JEV_ENABLED:env.DETENT_JEV_ENABLED,DETENT_JEV_PROVIDER:env.DETENT_JEV_PROVIDER,
      DETENT_JEV_BASE_URL:env.DETENT_JEV_BASE_URL,DETENT_JEV_MODEL:env.DETENT_JEV_MODEL,
      DETENT_JEV_API_KEY:env.DETENT_JEV_API_KEY,DETENT_JEV_TOKEN:env.DETENT_JEV_TOKEN,DETENT_JEV_TIMEOUT_MS:env.DETENT_JEV_TIMEOUT_MS,
      DETENT_ISOLATION_DRIVER:env.DETENT_ISOLATION_DRIVER });
    await health(this.ports.channel);
    await this.baseline();
  }
  async hold(resourceScope:string) {
    const body = JSON.stringify({ resourceScope,action:'block_new_writes',requestId:randomUUID() });
    const mac = createHmac('sha256',this.killKey).update(body).digest('hex');
    const res = await fetch(local(this.ports.killSwitch) + '/callbacks/kill-switch',{ method:'POST',body,headers:{'x-detent-signature':'sha256=' + mac} });
    assert.equal(res.status,200);
  }
  secretValues():string[] {
    const {s} = this.stack;
    return [this.token,this.replyKey,this.webhook,this.releaseHook,this.killKey,this.billing,...this.runtimeSecrets,
      s.read,...Object.values(s.users).map(u => u.token),s.jms.accessKeySecret,s.jms.writeKeySecret,
      s.admin,s.mysql,...(s.jmsSecrets ?? []),process.env.E2E_GITLAB_ADMIN_TOKEN,process.env.E2E_MYSQL_ADMIN_PASSWORD]
      .filter((value):value is string => !!value).sort((a,b) => b.length - a.length);
  }
  async dumpFailure(v:Verifier,error:unknown):Promise<string> {
    mkdirSync(this.logs,{recursive:true});
    const secrets = this.secretValues();
    const clean = (text:string) => redactOutbound(text,secrets,true).slice(0,8192);
    function sanitize(value:unknown,depth=0):unknown {
      if (depth > 12) return '[truncated]';
      if (value instanceof Error) value = {name:value.name,message:value.message,stack:value.stack};
      if (value instanceof Date) return clean(value.toISOString());
      if (typeof value === 'string' || typeof value === 'bigint') return clean(String(value));
      if (Array.isArray(value)) return value.map(item => sanitize(item,depth+1));
      if (value && typeof value === 'object') return Object.fromEntries(
        Object.entries(value).map(([key,item]) => [clean(key),sanitize(item,depth+1)]));
      return value;
    }
    const dshTranscripts = await capture(async () => {
      const roots = [this.tmp,this.dir + '/bot'];
      const sessions = recentSessions(roots);
      return Promise.all(sessions.map(async ([path,mtimeMs]) => ({
        path:path.replace(roots[1],'bot').replace(roots[0],'tmp'),file:path.split('/').at(-1),mtimeMs,
        lines:await capture(() => sessionTail(path,sanitize)),
      })));
    });
    const meta = {suite:this.name,group:this.group,run:this.run,failedStep:v.currentStep,at:new Date().toISOString(),
      projects:this.projects,initial:this.initial,error};
    const ids = new Set<string>();
    const collect = (text:string) => {
      for (const id of text.match(/D-[A-F0-9]{8}/g) ?? []) ids.add(id);
    };
    for (const d of v.decisions) if ('proposal' in d && typeof d.proposal === 'string') collect(d.proposal);
    const gitlab:Record<string,unknown> = {};
    for (const [repo,id] of Object.entries(this.projects)) {
      const topics = (kind:'issues'|'merge_requests') => capture(async () => {
        const items = await v.api(repo,'/' + kind + '?scope=all&state=all&per_page=50');
        const results = [];
        for (const item of items.slice(0,50)) {
          const {iid,title,state,labels,author,source_branch,target_branch,sha,merged_by} = item;
          const notes = await capture(async () => {
            const rows = [];
            for (let page = 1; ; page++) {
              const discussions = await v.api(repo,'/' + kind + '/' + iid + '/discussions?per_page=100&page=' + page);
              for (const discussion of discussions) {
                for (const {id,author,system,body,created_at} of discussion.notes) {
                  collect(body);
                  rows.push({id,author,system,body,created_at});
                }
              }
              if (discussions.length < 100) return rows;
            }
          });
          results.push({iid,title,state,labels,author,notes,
            ...(kind === 'merge_requests' && {source_branch,target_branch,sha,merged_by})});
        }
        return results;
      });
      gitlab[repo] = {id,issues:await topics('issues'),merge_requests:await topics('merge_requests')};
    }
    collect(JSON.stringify(dshTranscripts));
    const proposals:Record<string,unknown> = {};
    for (const id of ids) {
      const [proposal,thread,votes,receipt] = await Promise.all([
        capture(() => this.gateway.proposal(id)),capture(() => this.gateway.thread(id)),
        capture(() => this.gateway.votes(id)),capture(() => this.gateway.receipt(id)),
      ]);
      proposals[id] = {proposal,thread,votes,receipt};
    }
    const db:Record<string,unknown> = {};
    if (this.db) for (const [role,table,columns,order] of snapshots) {
      if (!this.databases[role]) continue;
      db[role + '.' + table] = await capture(() => v.rows(
        `SELECT ${columns} FROM ${this.databases[role]}.${table} ORDER BY ${order} DESC LIMIT 200`));
    }
    const localLogs:Record<string,unknown> = {};
    for (const file of ['channel.jsonl','executor.jsonl','kill-switch.jsonl','decisions.jsonl','reads.jsonl']) {
      const path = this.logs + '/' + file;
      if (existsSync(path)) localLogs[file] = await capture(() => logTail(path));
    }
    const path = this.logs + '/failure-dump.json';
    const data = sanitize({meta,checks:v.checks,decisions:v.decisions,gitlab,proposals,db,localLogs,dshTranscripts});
    writeFileSync(path + '.next',JSON.stringify(data,null,2),{mode:0o600,flag:'wx'});
    renameSync(path + '.next',path);
    return path;
  }
  async close(options?:{keepRemote?:boolean}) {
    await this.mux?.unregister(this);
    const failures = [];
    for (const child of this.children.reverse()) {
      if (child.exitCode !== null || child.signalCode) continue;
      const done = once(child,'exit');
      child.kill('SIGTERM');
      if (!await Promise.race([done,sleep(12000,false,{ref:false})])) { child.kill('SIGKILL'); await done; }
    }
    if (options?.keepRemote) {
      console.log('Retained failed suite',JSON.stringify({group:this.group,databases:this.databases,tmp:this.tmp,dir:this.dir,logs:this.logs}));
      await this.db?.end();
      return;
    }
    for (const cleanup of this.cleanups.reverse()) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    rmSync(this.dir,{ recursive:true,force:true });
    rmSync(this.tmp,{ recursive:true,force:true });
    if (failures.length) throw Error('Case cleanup failed for ' + this.group + ' (' + failures.length + ' operations)');
  }
}
