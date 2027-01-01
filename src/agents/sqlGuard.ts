/**
 * Pure TypeScript SQL guardrail validator for DuckDB-Wasm execution.
 * Runs identically in the UI thread, inside the DuckDB Web Worker (defense-in-depth),
 * and on the server if desired. Zero Node.js or browser DOM dependencies.
 */

export type SqlGuardErrorCode =
  | 'EMPTY_SQL'
  | 'MULTI_STATEMENT'
  | 'FORBIDDEN_KEYWORD'
  | 'EXTERNAL_READ'
  | 'NOT_READ_ONLY'
  | 'INVALID_SOURCE_TABLE'
  | 'UNTERMINATED_LITERAL';

export interface SqlGuardFailure {
  ok: false;
  code: SqlGuardErrorCode;
  reason: string;
}

export interface QaSqlGuardSuccess {
  ok: true;
  sql: string;
  appliedRowLimit: number;
  warnings: string[];
}

export interface CleaningSqlGuardSuccess {
  ok: true;
  selectSql: string;
  stageSql: string;
  warnings: string[];
}

export type QaSqlGuardResult = QaSqlGuardSuccess | SqlGuardFailure;
export type CleaningSqlGuardResult = CleaningSqlGuardSuccess | SqlGuardFailure;

export const ALLOWED_TABLES = new Set([
  'raw_dataset',
  'active_dataset',
  'candidate_cleaned',
]);

const FORBIDDEN_KEYWORDS = [
  'ATTACH',
  'DETACH',
  'COPY',
  'PRAGMA',
  'EXPORT',
  'IMPORT',
  'INSTALL',
  'LOAD',
  'CHECKPOINT',
  'VACUUM',
  'SET',
  'RESET',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'REPLACE',
  'CALL',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
  'CREATE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'FORCE',
  'SECRET',
  'CREATE_SECRET',
  'GRANT',
  'REVOKE',
  'USE',
  'COMMENT',
  'EXPLAIN',
];

const EXTERNAL_READ_FUNCTIONS = [
  'read_csv',
  'read_csv_auto',
  'read_parquet',
  'read_json',
  'read_json_auto',
  'read_ndjson',
  'read_ndjson_auto',
  'read_blob',
  'read_text',
  'read_xlsx',
  'read_excel',
  'parquet_scan',
  'parquet_metadata',
  'parquet_schema',
  'sqlite_scan',
  'sqlite_attach',
  'postgres_scan',
  'postgres_attach',
  'mysql_scan',
  'mysql_attach',
  'iceberg_scan',
  'iceberg_metadata',
  'delta_scan',
  'azure_scan',
  'http_get',
  'http_post',
  'glob',
  'sniff_csv',
  'duckdb_extensions',
  'duckdb_secrets',
  'duckdb_settings',
];

const EXTERNAL_URI_PATTERN = /\b(?:https?|file|s3|s3a|s3n|gs|gcs|az|abfs|abfss|hf|ftp):\/\//i;

interface StrippedSql {
  cleaned: string;
  normalizedNoLiterals: string;
  statementCount: number;
  hasTrailingSemicolon: boolean;
  unterminated: boolean;
}

/**
 * Strips SQL comments while preserving string literals and quoted identifiers.
 * Also builds a literal-stripped version for safe keyword/semicolon scanning.
 */
function scanAndStripSql(input: string): StrippedSql {
  let cleaned = '';
  let noLiterals = '';
  let i = 0;
  const n = input.length;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let statementCount = 0;
  let hasContentInCurrent = false;
  let lastWasSemicolon = false;

  while (i < n) {
    const ch = input[i];
    const next = i + 1 < n ? input[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        cleaned += '\n';
        noLiterals += '\n';
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        cleaned += ' ';
        noLiterals += ' ';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (inSingle) {
      cleaned += ch;
      if (ch === "'" && next === "'") {
        cleaned += "'";
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        noLiterals += "'";
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      cleaned += ch;
      noLiterals += ch;
      if (ch === '"' && next === '"') {
        cleaned += '"';
        noLiterals += '"';
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasContentInCurrent = true;
      lastWasSemicolon = false;
      cleaned += ch;
      noLiterals += "''";
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      hasContentInCurrent = true;
      lastWasSemicolon = false;
      cleaned += ch;
      noLiterals += ch;
      i += 1;
      continue;
    }

    if (ch === ';') {
      if (hasContentInCurrent) {
        statementCount += 1;
        hasContentInCurrent = false;
      }
      lastWasSemicolon = true;
      cleaned += ch;
      noLiterals += ch;
      i += 1;
      continue;
    }

    if (!/\s/.test(ch)) {
      hasContentInCurrent = true;
      lastWasSemicolon = false;
    }

    cleaned += ch;
    noLiterals += ch;
    i += 1;
  }

  if (hasContentInCurrent) {
    statementCount += 1;
  }

  return {
    cleaned: cleaned.trim(),
    normalizedNoLiterals: noLiterals.trim(),
    statementCount,
    hasTrailingSemicolon: lastWasSemicolon,
    unterminated: inSingle || inDouble || inBlockComment,
  };
}

function stripSingleTrailingSemicolon(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed.endsWith(';')) {
    return trimmed.slice(0, -1).trim();
  }
  return trimmed;
}

function detectExternalReads(cleanedSql: string, noLiterals: string): string | null {
  if (EXTERNAL_URI_PATTERN.test(cleanedSql)) {
    return 'External URI schemes (http/https/file/s3/gs/hf) are blocked.';
  }

  for (const fn of EXTERNAL_READ_FUNCTIONS) {
    const pattern = new RegExp(`\\b${fn}\\s*\\(`, 'i');
    if (pattern.test(noLiterals)) {
      return `External reader or system function "${fn}()" is blocked.`;
    }
  }

  // Block quoted file path reads such as: SELECT * FROM 'data.csv' or JOIN '/etc/passwd'
  if (/\b(?:FROM|JOIN)\s+'[^']*'/i.test(cleanedSql)) {
    return 'Reading directly from quoted file paths in FROM/JOIN is blocked.';
  }

  return null;
}

function detectForbiddenKeyword(noLiterals: string, allowWords: Set<string> = new Set()): string | null {
  // Remove double-quoted identifiers before scanning keywords so columns like "update" or "set" work
  const noIdentifiers = noLiterals.replace(/"(?:""|[^"])*"/g, ' __ident__ ');
  for (const kw of FORBIDDEN_KEYWORDS) {
    if (allowWords.has(kw)) continue;
    const pattern = new RegExp(`\\b${kw}\\b`, 'i');
    if (pattern.test(noIdentifiers)) {
      return kw;
    }
  }
  return null;
}

function startsWithSelectOrWith(noLiterals: string): boolean {
  return /^(?:SELECT|WITH)\b/i.test(noLiterals.trim());
}

/**
 * Extracts referenced table names from FROM/JOIN clauses (ignoring CTE aliases defined in WITH).
 */
function findReferencedTables(noLiterals: string): string[] {
  const cteNames = new Set<string>();
  const ctePattern = /\bWITH\s+(?:RECURSIVE\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(|,\s*([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(/gi;
  let cteMatch: RegExpExecArray | null;
  while ((cteMatch = ctePattern.exec(noLiterals)) !== null) {
    const name = (cteMatch[1] || cteMatch[2] || '').toLowerCase();
    if (name) cteNames.add(name);
  }

  const tables: string[] = [];
  const tablePattern = /\b(?:FROM|JOIN)\s+("?(?:[a-zA-Z_][a-zA-Z0-9_]*)"?)/gi;
  let match: RegExpExecArray | null;
  while ((match = tablePattern.exec(noLiterals)) !== null) {
    const raw = (match[1] ?? '').replace(/^"|"$/g, '').toLowerCase();
    if (!raw || raw === 'select' || raw === 'values' || raw === 'unnest' || raw === 'generate_series' || raw === 'range') {
      continue;
    }
    if (!cteNames.has(raw)) {
      tables.push(raw);
    }
  }
  return tables;
}

/**
 * Removes an outer `CREATE [OR REPLACE] [TEMP|TEMPORARY] TABLE <name> AS` wrapper
 * so LLM cleaning snippets can safely be redirected into `candidate_cleaned`.
 */
function unwrapCreateTableAs(sql: string): { unwrapped: string; hadWrapper: boolean; targetTable: string | null } {
  const match = sql.match(
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+AS\s+([\s\S]+)$/i,
  );
  if (!match) {
    return { unwrapped: sql, hadWrapper: false, targetTable: null };
  }
  return {
    unwrapped: match[2].trim(),
    hadWrapper: true,
    targetTable: (match[1] ?? '').replace(/^"|"$/g, '').toLowerCase(),
  };
}

/**
 * Validates and caps read-only Q&A SQL queries.
 * - Single statement only
 * - Read-only SELECT or WITH only
 * - Blocks ATTACH, COPY TO, PRAGMA, mutations, external reads
 * - Guarantees a row limit (default 200)
 */
export function validateQaSql(rawSql: string, maxRows = 200): QaSqlGuardResult {
  const safeMaxRows = Math.max(1, Math.min(1000, Math.floor(maxRows)));
  const stripped = scanAndStripSql(rawSql ?? '');

  if (stripped.unterminated) {
    return {
      ok: false,
      code: 'UNTERMINATED_LITERAL',
      reason: 'SQL contains an unterminated string literal, quoted identifier, or block comment.',
    };
  }

  if (!stripped.cleaned) {
    return {
      ok: false,
      code: 'EMPTY_SQL',
      reason: 'SQL query is empty.',
    };
  }

  if (stripped.statementCount > 1) {
    return {
      ok: false,
      code: 'MULTI_STATEMENT',
      reason: 'Multi-statement SQL scripts are blocked. Submit a single SELECT or WITH query.',
    };
  }

  const singleCleaned = stripSingleTrailingSemicolon(stripped.cleaned);
  const singleNoLiterals = stripSingleTrailingSemicolon(stripped.normalizedNoLiterals);

  const externalErr = detectExternalReads(singleCleaned, singleNoLiterals);
  if (externalErr) {
    return { ok: false, code: 'EXTERNAL_READ', reason: externalErr };
  }

  const forbidden = detectForbiddenKeyword(singleNoLiterals);
  if (forbidden) {
    return {
      ok: false,
      code: 'FORBIDDEN_KEYWORD',
      reason: `Disallowed SQL keyword "${forbidden}". Q&A queries must be strictly read-only.`,
    };
  }

  if (!startsWithSelectOrWith(singleNoLiterals)) {
    return {
      ok: false,
      code: 'NOT_READ_ONLY',
      reason: 'Only read-only SELECT or WITH queries are permitted in Q&A.',
    };
  }

  const warnings: string[] = [];
  let finalSql = singleCleaned;

  // Enforce row limit via safe subquery wrapper if missing or exceeding safeMaxRows
  const trailingLimitMatch = singleNoLiterals.match(/\bLIMIT\s+(\d+)\s*(?:OFFSET\s+\d+)?$/i);
  if (!trailingLimitMatch) {
    finalSql = `SELECT * FROM (\n${singleCleaned}\n) AS _datum_qa_bounded\nLIMIT ${safeMaxRows}`;
    warnings.push(`Applied automatic LIMIT ${safeMaxRows}.`);
  } else {
    const requested = Number(trailingLimitMatch[1]);
    if (!Number.isFinite(requested) || requested > safeMaxRows) {
      finalSql = `SELECT * FROM (\n${singleCleaned}\n) AS _datum_qa_bounded\nLIMIT ${safeMaxRows}`;
      warnings.push(`Capped query row limit from ${requested} to ${safeMaxRows}.`);
    }
  }

  return {
    ok: true,
    sql: finalSql,
    appliedRowLimit: safeMaxRows,
    warnings,
  };
}

/**
 * Validates LLM-proposed or user-edited cleaning SQL and compiles it into a safe
 * staging statement targeting `candidate_cleaned` exclusively.
 * `raw_dataset` and `active_dataset` can NEVER be directly mutated or dropped.
 */
export function validateCleaningSql(rawSql: string): CleaningSqlGuardResult {
  const stripped = scanAndStripSql(rawSql ?? '');

  if (stripped.unterminated) {
    return {
      ok: false,
      code: 'UNTERMINATED_LITERAL',
      reason: 'Cleaning SQL contains an unterminated string literal, identifier, or comment.',
    };
  }

  if (!stripped.cleaned) {
    return {
      ok: false,
      code: 'EMPTY_SQL',
      reason: 'Cleaning SQL snippet is empty.',
    };
  }

  if (stripped.statementCount > 1) {
    return {
      ok: false,
      code: 'MULTI_STATEMENT',
      reason: 'Multi-statement cleaning scripts are blocked. Provide a single SELECT/WITH transformation.',
    };
  }

  const singleCleaned = stripSingleTrailingSemicolon(stripped.cleaned);
  const singleNoLiterals = stripSingleTrailingSemicolon(stripped.normalizedNoLiterals);

  const externalErr = detectExternalReads(singleCleaned, singleNoLiterals);
  if (externalErr) {
    return { ok: false, code: 'EXTERNAL_READ', reason: externalErr };
  }

  const warnings: string[] = [];
  const { unwrapped, hadWrapper, targetTable } = unwrapCreateTableAs(singleCleaned);
  if (hadWrapper) {
    warnings.push(
      `Redirected CREATE TABLE "${targetTable ?? 'output'}" into isolated staging table "candidate_cleaned".`,
    );
  }

  const innerStripped = scanAndStripSql(unwrapped);
  const innerClean = stripSingleTrailingSemicolon(innerStripped.cleaned);
  const innerNoLiterals = stripSingleTrailingSemicolon(innerStripped.normalizedNoLiterals);

  const forbidden = detectForbiddenKeyword(innerNoLiterals);
  if (forbidden) {
    return {
      ok: false,
      code: 'FORBIDDEN_KEYWORD',
      reason: `Disallowed keyword "${forbidden}" inside cleaning SQL. Cleaning must be expressed as a single SELECT/WITH query.`,
    };
  }

  if (!startsWithSelectOrWith(innerNoLiterals)) {
    return {
      ok: false,
      code: 'NOT_READ_ONLY',
      reason: 'Cleaning SQL must be a SELECT or WITH query (or CREATE TABLE ... AS SELECT). It will be staged into candidate_cleaned.',
    };
  }

  const refs = findReferencedTables(innerNoLiterals);
  const invalidRef = refs.find((t) => t === 'candidate_cleaned');
  if (invalidRef) {
    return {
      ok: false,
      code: 'INVALID_SOURCE_TABLE',
      reason: 'Cleaning SQL cannot read self-referentially from candidate_cleaned. Read from active_dataset or raw_dataset.',
    };
  }

  // Safely quote/check any unexpected external table name
  const unknownRef = refs.find((t) => !ALLOWED_TABLES.has(t));
  if (unknownRef) {
    return {
      ok: false,
      code: 'INVALID_SOURCE_TABLE',
      reason: `Table "${unknownRef}" is not available in the local DuckDB sandbox. Reference active_dataset or raw_dataset.`,
    };
  }

  const stageSql = `CREATE OR REPLACE TABLE candidate_cleaned AS\n${innerClean}`;
  return {
    ok: true,
    selectSql: innerClean,
    stageSql,
    warnings,
  };
}

/**
 * Safely quotes a DuckDB column identifier.
 */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
