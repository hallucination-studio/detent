import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { validateArtifactProxySocket, validateSocket } from './linux-container.js';
import { endpoints, launcher, readOnlyInputs, type IsolationDriver, type IsolationSpec } from './types.js';

// Resolve the CLI and its local shell from the installed SDK's own dependency tree.
const sdk = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-sdk-client/package.json');
const fromSdk = createRequire(sdk);
const paths = (items: string[]) => items.map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ');

export class MacosSeatbeltIsolationDriver implements IsolationDriver {
  readonly platform = 'darwin';
  async prepareLaunch(spec: IsolationSpec) {
    if (process.platform !== this.platform) throw Error('MACOS_SANDBOX_REQUIRED');
    const manifest = fromSdk.resolve('@deepseek-ai/dsh/package.json');
    const cli = fromSdk(manifest);
    if (cli.version !== fromSdk(sdk).version) throw Error('DSH_VERSION_MISMATCH');
    const bin = join(dirname(manifest), cli.bin.dsh);
    const repo = join(dirname(sdk), '../../..');
    const writable = [spec.workspace, spec.sessionHome, spec.tmpDir, ...spec.memory ? [spec.memory.history] : []].map(p => realpathSync(p));
    if (writable.includes('/')) throw Error('UNSAFE_MOUNT');
    writable.push('/dev/null');
    const inputs = [...readOnlyInputs(spec), ...spec.hubDir ? [spec.hubDir] : [],
      ...spec.detentCliPath ? [spec.detentCliPath] : []].map(p => realpathSync(p));
    const artifact = spec.artifactProxySocket ? validateArtifactProxySocket(spec.artifactProxySocket) : undefined;
    const shell = createRequire(manifest).resolve('@deepseek-ai/dsh-bash-local');
    const allowed = endpoints(spec);
    const gateway = spec.gatewaySocket ? validateSocket(spec.gatewaySocket) : undefined;
    const sockets = new Set<Socket>();
    const relays: ReturnType<typeof createServer>[] = [];
    const cleanup = () => {
      for (const relay of relays) relay.close();
      for (const socket of sockets) socket.destroy();
    };
    async function forward(path: string) {
      const relay = createServer(client => {
        const peer = connect(path);
        for (const socket of [client, peer]) {
          sockets.add(socket);
          socket.on('close', () => { sockets.delete(socket); client.destroy(); peer.destroy(); });
          socket.on('error', () => socket.destroy());
        }
        client.pipe(peer).pipe(client);
      });
      relays.push(relay);
      relay.listen(0, '127.0.0.1');
      await once(relay, 'listening');
      const address = relay.address();
      if (!address || typeof address === 'string') throw Error('GATEWAY_RELAY_FAILED');
      allowed.push({ host: '127.0.0.1', port: address.port });
      return 'http://127.0.0.1:' + address.port;
    }
    const overrides: NodeJS.ProcessEnv = {};
    try {
      if (gateway) overrides.DETENT_GATEWAY_URL = await forward(gateway);
      if (artifact) {
        const proxy = await forward(artifact);
        for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
          overrides[name] = overrides[name.toLowerCase()] = proxy;
        overrides.NO_PROXY = overrides.no_proxy = '127.0.0.1,localhost,::1';
      }
    } catch (error) {
      cleanup();
      throw error;
    }
    const launch = launcher('macos-seatbelt', shell, (_patch, dir) => {
      const readable = [...writable, '/dev', '/bin', '/usr', '/System', '/Library', '/opt/homebrew',
        '/private/etc', '/private/var/db/timezone', '/private/var/db/dyld', '/private/preboot',
        join(repo, 'node_modules'), join(repo, 'package.json'), ...inputs, dir];
      const policy = [
        '(version 1)', '(allow default)', '(deny file-read-data file-write*)',
        '(allow file-read-data (literal "/") ' + paths(readable) + ')',
        // Even a memory volume under a system read path must not make
        // siblings or the host's candidate store visible to this guest.
        ...spec.memory ? [
          '(deny file-read-data ' + paths([spec.memory.root]) + ')',
          '(allow file-read-data ' + paths([spec.memory.history, spec.memory.origin]) + ')',
        ] : [],
        '(deny file-read-data (subpath "/Library/Keychains") (subpath "/private/etc/ssh") (subpath "/opt/homebrew/etc"))',
        // Homebrew Node loads OpenSSL before JS. Keep private keys and other service configs out.
        '(allow file-read-data',
        '  (literal "/opt/homebrew/etc/openssl@3/openssl.cnf") (literal "/opt/homebrew/etc/openssl@4/openssl.cnf")',
        '  (literal "/opt/homebrew/etc/openssl@3/cert.pem") (literal "/opt/homebrew/etc/openssl@4/cert.pem")',
        '  (literal "/opt/homebrew/etc/ca-certificates/cert.pem"))',
        '(allow file-write* ' + paths(writable) + ')',
        '(deny file-write* ' + paths(inputs) + ')',
        '(deny process-info* (target others))', '(deny signal (target others))',
        '(deny network*)',
        ...artifact ? ['(allow network-outbound (remote unix-socket (path-literal ' + JSON.stringify(artifact) + ')))'] : [],
        ...allowed.map(({ port }) => '(allow network-outbound (remote ip "localhost:' + port + '"))'),
      ].join('\n');
      return ['/usr/bin/sandbox-exec', '-p', policy, '--',
        ...artifact ? ['/usr/bin/env', 'DETENT_ARTIFACT_PROXY_SOCKET=' + artifact,
          ...Object.entries(overrides).filter(([key]) => /_proxy$/i.test(key)).map(([key, value]) => key + '=' + value)] : [],
        process.execPath, ...spec.zone2 ? [] : [bin]];
    }, cleanup, spec.detentCliPath && dirname(spec.detentCliPath));
    return { ...launch, envOverrides: overrides };
  }
}
