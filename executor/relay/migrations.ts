import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const sourceDir = fileURLToPath(new URL('../migrations', import.meta.url));
export const RELAY_MIGRATIONS_DIR = existsSync(sourceDir + '/001_init.sql')
  ? sourceDir : fileURLToPath(new URL('../../../executor/migrations', import.meta.url));
