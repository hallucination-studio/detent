// The CLI returns one rule per path. Compose every matching project rule for the host reviewer.
import { readFileSync } from 'node:fs';
import { composeOcrRules, OcrRuleFileSchema } from '../packages/core/src/workflows/ocr-runner.js';

type FileEntry = { path: string };
const preview: { reviewable_files: FileEntry[]; excluded_files?: FileEntry[] } = JSON.parse(readFileSync(0, 'utf8'));
const repoRules = OcrRuleFileSchema.parse(JSON.parse(readFileSync('.opencodereview/rule.json', 'utf8')));
const changedFiles = [...preview.reviewable_files, ...(preview.excluded_files ?? [])].map(file => file.path);
console.log(JSON.stringify(composeOcrRules({ changedFiles, repoRules })));
