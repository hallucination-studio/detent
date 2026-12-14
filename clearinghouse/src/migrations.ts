import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('../migrations/', import.meta.url));
export const CLEARINGHOUSE_MIGRATIONS_DIR = existsSync(sourceDir)
  ? sourceDir : fileURLToPath(new URL('../../../clearinghouse/migrations/', import.meta.url));
