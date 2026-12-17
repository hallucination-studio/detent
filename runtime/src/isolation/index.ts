import { LinuxContainerIsolationDriver } from './linux-container.js';
import { MacosSeatbeltIsolationDriver } from './macos-seatbelt.js';
import type { IsolationDriver } from './types.js';

export type { IsolationDriver, IsolationLaunch, IsolationSpec } from './types.js';
export * from './linux-container.js';
export { MacosSeatbeltIsolationDriver };
export { endpoints as validateAllowedEndpoints } from './types.js';

export function selectIsolationDriver(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): IsolationDriver {
  switch (platform) {
    case 'darwin': return new MacosSeatbeltIsolationDriver();
    case 'linux': return new LinuxContainerIsolationDriver({
      dockerBin: env.DETENT_LINUX_DOCKER_BIN || undefined,
      image: env.DETENT_LINUX_DSH_IMAGE || undefined,
      proxyNetwork: env.DETENT_LINUX_PROXY_NETWORK || undefined,
    });
    default: throw Error('UNSUPPORTED_ISOLATION_PLATFORM');
  }
}
