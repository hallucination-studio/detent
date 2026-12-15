import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// Start long, independent database workloads together even on cold CI workers.
class ScaleFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const priority = (file: TestSpecification) => {
      if (/\/(delivery|fault-injection-[a-z]+)\.test\.ts$/.test(file.moduleId)) return 0;
      if (/\/(runtime|clearinghouse|gitlab)\.test\.ts$/.test(file.moduleId)) return 1;
      if (/\/(effects|verification|receipt-projection)\.test\.ts$/.test(file.moduleId)) return 2;
      return 3;
    };
    return (await super.sort(files)).sort((a, b) => priority(a) - priority(b));
  }
}

export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
    sequence: process.argv.some(a => a.startsWith('--sequence.shuffle')) ? {} : { sequencer: ScaleFirst },
    setupFiles: ['storage/tests/mysql-setup.ts'],
    include: [
      '{clearinghouse,effects,verification,runtime,gitlab,storage,scripts}/tests/**/*.test.ts',
      'solutions/**/tests/**/*.test.ts',
    ],
  },
});
