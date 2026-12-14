import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('../migrations/', import.meta.url));
export const RUNTIME_MIGRATIONS_DIR = existsSync(sourceDir)
  ? sourceDir : fileURLToPath(new URL('../../../runtime/migrations/', import.meta.url));
