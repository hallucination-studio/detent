import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Only the source CLI needs tsx to resolve the engine's NodeNext .js imports to TypeScript.
const { inspectCi, inspectEvolution, inspectTrustContracts, readRegularFile }: typeof import('./lint-guard.js') =
  import.meta.filename.endsWith('.ts')
    ? await (await import('tsx/esm/api')).tsImport('./lint-guard.ts', { parentURL: import.meta.url, tsconfig: false })
    : await import('./lint-guard.js');

export function verifyHubRepo(root: string): string[] {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return ['Hub repository directory required'];
  const failures: string[] = [];
  const present = (dir: string) => lstatSync(join(root, dir), { throwIfNoEntry: false });
  for (const dir of ['clearinghouse', 'effects', 'verification', 'runtime', 'gitlab', 'storage', 'dsh', 'docker'])
    if (present(dir)) failures.push(dir + ' engine directory forbidden in hub repo');
  for (const dir of ['agents', 'workflows', 'bot', 'constitution', 'policy', 'sop'])
    if (present(dir)) failures.push(dir + ' retired directory');

  const ci = '.gitlab-ci.yml';
  try {
    failures.push(...inspectCi(readRegularFile(root, ci).toString('utf8'), { hubMode: true }));
  } catch { failures.push(ci + ' missing'); }

  const owners = '.gitlab/CODEOWNERS';
  try {
    const patterns = new Set(readRegularFile(root, owners).toString('utf8').split(/\r?\n/)
      .map(line => line.trim().split(/\s+/)[0]));
    if ((!patterns.has('/trust/') && !patterns.has('/trust/**')) || !patterns.has('/.gitlab-ci.yml'))
      failures.push(owners + ' incomplete');
  } catch { failures.push(owners + ' missing'); }

  failures.push(...inspectTrustContracts(root), ...inspectEvolution(root, { optional: true }));
  return failures;
}

if (import.meta.main) {
  const failures = verifyHubRepo(process.argv[2] ?? process.cwd());
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else console.log('Detent Hub repository checks passed');
}
