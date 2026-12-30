// DSH supplies bwrap's profile, writable binds and command as separate argv.
// Some container runtimes prohibit a nested procfs. Keep the PID namespace
// and expose an empty read-only mount instead. Never bind the outer /proc.
const emptyProc = [
  'if [ "$#" -lt 11 ] || [ "$1" != --ro-bind ] || [ "$2" != / ] || [ "$3" != / ] ||',
  '   [ "$4" != --dev ] || [ "$5" != /dev ] || [ "$6" != --unshare-pid ] ||',
  '   [ "$7" != --proc ] || [ "$8" != /proc ] || [ "$9" != --die-with-parent ]; then',
  '  echo "detent-bwrap: unsupported sandbox profile" >&2',
  '  exit 125',
  'fi',
  'shift 9',
  'exec /usr/bin/bwrap --ro-bind / / --dev /dev --unshare-pid --tmpfs /proc --remount-ro /proc --die-with-parent "$@"',
].join('\n');

export function sandboxRunner(platform: 'linux' | 'darwin', env: NodeJS.ProcessEnv) {
  const flag = env.DETENT_BWRAP_EMPTY_PROC?.trim();
  if (!flag || flag === '0') return;
  if (platform !== 'linux' || flag !== '1') throw Error('UNSUPPORTED_ISOLATION_DRIVER');
  return {
    runnerCommand: ['/bin/sh', '-ec', emptyProc, 'detent-bwrap'],
    runnerFailureSignatures: ['bwrap: '],
  };
}
