export interface SqlDiffFile { path: string; addedLines: string[] }

// Keep delimiters inside literals and quoted identifiers out of the statement stream.
function statements(lines: string[]) {
  const sql = lines.join('\n');
  const tokens = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`/g;
  const text = sql.replace(tokens, token => token.startsWith('--') || token.startsWith('/*') ? ' ' : ' identifier ');
  if (text.includes('/*')) throw Error('INCOMPLETE_SQL_COMMENT');
  return text.toUpperCase().replace(/\s+/g, ' ').split(';');
}

export function scanSqlDiff(files: readonly SqlDiffFile[]) {
  let expandDdl = false;
  const contractDdl: string[] = [];
  for (const file of files) {
    if (!/\.sql$/i.test(file.path)) continue;
    for (const sql of statements(file.addedLines)) {
      const alter = /\bALTER TABLE\b/.test(sql);
      if (/\bCREATE (?:UNIQUE |TEMPORARY |TEMP )?(?:TABLE|INDEX)\b/.test(sql) ||
          (alter && /\bADD\b/.test(sql))) expandDdl = true;
      const flag = (operation: string) => contractDdl.push(file.path + ': ' + operation);
      if (/\bDROP (?:TEMPORARY )?TABLE\b/.test(sql)) flag('DROP TABLE');
      if (/\bDROP COLUMN\b/.test(sql) || (alter && /\bDROP\b/.test(sql))) flag('DROP COLUMN');
      if (/\bTRUNCATE\b/.test(sql)) flag('TRUNCATE');
      if (/\bALTER TYPE\b|\bALTER (?:COLUMN )?\S+ (?:SET DATA )?TYPE\b/.test(sql) ||
          (alter && /\b(?:MODIFY|CHANGE)\b/.test(sql))) flag('ALTER TYPE');
      if (/\bRENAME TABLE\b/.test(sql) || (alter && /\bRENAME TO\b/.test(sql))) flag('RENAME TABLE');
      if (/\bRENAME COLUMN\b/.test(sql) || (alter && /\bRENAME (?!TO\b|TABLE\b)\S+ TO\b/.test(sql)))
        flag('RENAME COLUMN');
    }
  }
  return { expandDdl, contractDdl };
}
