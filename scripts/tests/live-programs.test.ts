import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { owner } from '../../effects/tests/fixtures.js';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { archiveLiquidArtifact, defaultTurnExp, RUNTIME_MIGRATIONS_DIR } from '../../runtime/src/index.js';
import { extractInvokedScripts, inspectArchivedPrograms } from '../live-programs.js';

const shell = (command: string, workdir?: string) => ({
  name: 'bash', failed: false, arguments: JSON.stringify({ command, workdir }),
});
const root = '/lab/session';

it.each([
  ['python3 plan.py', 'plan.py'],
  ['time python3 work/audit.py', 'work/audit.py'],
  ['/usr/bin/time python3 work/audit.py', 'work/audit.py'],
  ['env A=x python3 work/audit.py', 'work/audit.py'],
  ['env -i -u DEP A=x nice -n 3 /usr/bin/python3.12 -u work/audit.py', 'work/audit.py'],
  ['nice -n 5 python3 work/audit.py', 'work/audit.py'],
  ['(cd work && python3 audit.py)', 'work/audit.py'],
  ['cd work && cd .. && time python3 work/audit.py', 'work/audit.py'],
  ['python3 "work/my audit.py"', 'work/my audit.py'],
  ['./work/run.sh', 'work/run.sh'],
  ['node ./work/test.mjs | cat', 'work/test.mjs'],
  ['node --import tsx work/run.ts', 'work/run.ts'],
  ['tsx /lab/session/work/test.ts', 'work/test.ts'],
  ["ruby 'work/test.rb'", 'work/test.rb'],
  ['sh work/test.sh', 'work/test.sh'],
  ['bash -x work/test.sh', 'work/test.sh'],
  ['sqlite3 sample.db < work/query.sql', 'work/query.sql'],
  ['false || python3 plan.py', 'plan.py'],
])('recognizes %s', (command, path) => {
  expect(extractInvokedScripts([shell(command)], root)).toEqual([path]);
});

it('keeps shell, subshell, pipeline and working directories separate', () => {
  expect(extractInvokedScripts([
    shell('(cd work && python3 audit.py); python3 main.py; cd inner | cat; ./run.sh'),
    shell('python3 audit323.py', 'work'),
    { ...shell('python3 audit324.py'), meta: { cwd: root + '/work' } },
  ], root)).toEqual(['work/audit.py', 'main.py', 'run.sh', 'work/audit323.py', 'work/audit324.py']);
});

it.each([
  'echo "python3 audit.py"', 'cat work/audit.py', "python3 -c 'print(\"audit.py\")'",
  'python3 -c "fake.py"', 'python3 -m audit.py', 'node -e "audit.js"', 'bash -c "python3 audit.py"',
  'false && python3 audit.py', 'true || python3 audit.py', "cat <<'EOF'\npython3 fake.py\nEOF",
  'python3 $SCRIPT', 'python3 "${DIR}/audit.py"', 'python3 $(echo audit.py)', 'cd "$DIR" && python3 run.py',
  'python3 ../escape.py', 'python3 /lab/session-other/escape.py', 'cd .. && ./escape.py',
  'python3 work/*.py', 'python3 "unterminated.py', 'python3 ~/audit.py',
])('does not infer a script from %s', command => {
  expect(extractInvokedScripts([shell(command)], root)).toEqual([]);
});

it('ignores failed, unresolved, malformed, non-shell and external calls', () => {
  const call = shell('python3 work/audit.py');
  expect(extractInvokedScripts([{ ...call, failed: true }, { ...call, failed: undefined },
    { ...call, name: 'write' }, { ...call, arguments: '{' }, { ...call, meta: { cwd: '/outside' } },
    shell('sh run.sh', '$DIR')], root)).toEqual([]);
});

it('correlates successful MCP provenance, exact source, compact index and grant digest independently of invocation', async () => {
  const db = await createTestDatabase([{ domain: 'runtime', dir: RUNTIME_MIGRATIONS_DIR }]);
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'detent-programs-')));
  try {
    const liquidArchive = db.client;
    const scriptPath = 'work/run.py';
    mkdirSync(join(workspace, 'work'));
    writeFileSync(join(workspace, scriptPath), 'print("reproducible")');
    const options = { liquidArchive, contract: owner, userIntent: 'example',
      binding: { issueIid: 323, projectId: 1, unitId: 'one', trustDomain: 'one', speakerId: 1, speakerUsername: 'test',
        audienceLevel: 'internal' as const, triggerEventId: 'test', eventKind: 'issue', exp: defaultTurnExp('lab') } };
    const receiptDigest = 'a'.repeat(64);
    const result = await archiveLiquidArtifact(liquidArchive, { workspace, scriptPath, receiptDigest, issueRef: '#323',
      resourceScope: owner.resourceScope, effectFamily: 'external.invoke', classification: 'internal', summary: 'one', notes: 'proof' });
    const call = { tool: 'archive_liquid_artifact', script_path: scriptPath, result };
    const input = { workspace, options, receiptDigest, trace: [call], invoked: ['elsewhere/run.py'] };
    expect(await inspectArchivedPrograms(input)).toMatchObject({ agentArchived: true, archiveValid: true,
      invocationObserved: false, hostRecovered: false });
    expect((await inspectArchivedPrograms({ ...input, invoked: [scriptPath] })).invocationObserved).toBe(true);
    for (const override of [{ receiptDigest: 'b'.repeat(64) }, { trace: [{ ...call, script_path: 'elsewhere/run.py' }] },
      { trace: [{ ...call, result: { ...result, artifactId: 'other' } }] },
      { trace: [{ ...call, result: { ...result, indexBytes: 2049 } }] }])
      expect((await inspectArchivedPrograms({ ...input, ...override })).archiveValid).toBe(false);
    const missing = { ...input, invoked: [scriptPath], trace: [{ ...call, result: { error: 'RECEIPT_REQUIRED' } }] };
    expect(await inspectArchivedPrograms(missing)).toMatchObject({ agentArchived: false, scripts: [] });
    expect(await inspectArchivedPrograms({ ...missing, recover: true })).toMatchObject({
      agentArchived: false, hostRecovered: true, invocationObserved: true, archiveValid: true });
    writeFileSync(join(workspace, scriptPath), 'print("other")');
    expect((await inspectArchivedPrograms(input)).archiveValid).toBe(false);
  } finally { rmSync(workspace, { recursive: true, force: true }); await db.close(); }
});
