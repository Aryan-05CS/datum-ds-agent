/// <reference lib="webworker" />
import * as duckdb from '@duckdb/duckdb-wasm';
import duckdb_wasm_mvp from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url';
import mvp_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url';
import duckdb_wasm_eh from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import eh_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import { quoteIdent, validateCleaningSql, validateQaSql } from '../agents/sqlGuard';
import type {
  AcceptedSqlStep,
  CandidateDiffSummary,
  DuckDbChartAggregates,
  DuckDbColumnMeta,
  DuckDbQueryResult,
  DuckDbSessionStatus,
  GetChartAggregatesPayload,
  GetTablePreviewPayload,
  IsolatedTableName,
  LoadCsvPayload,
  LoadCsvResult,
  RunQaQueryPayload,
  StageCleaningPayload,
  TableDiffColumn,
  TablePreviewResult,
  WorkerAction,
  WorkerRequestMessage,
  WorkerResponseMessage,
} from './duckdb.protocol';

const MANUAL_BUNDLES: duckdb.DuckDBBundles = {
  mvp: {
    mainModule: duckdb_wasm_mvp,
    mainWorker: mvp_worker,
  },
  eh: {
    mainModule: duckdb_wasm_eh,
    mainWorker: eh_worker,
  },
};

let db: duckdb.AsyncDuckDB | null = null;
let conn: duckdb.AsyncDuckDBConnection | null = null;
let internalWorker: Worker | null = null;
let currentDatasetName: string | null = null;
let pendingCandidate: {
  proposalId: string | null;
  proposalTitle: string;
  selectSql: string;
  beforeRowCount: number;
  afterRowCount: number;
  beforeMissingRate: number;
  afterMissingRate: number;
} | null = null;
let acceptedSteps: AcceptedSqlStep[] = [];
const VIRTUAL_CSV_NAME = 'datum_uploaded_source.csv';

function normalizeCellValue(val: unknown): string | number | boolean | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    const asNum = Number(val);
    return Number.isSafeInteger(asNum) ? asNum : val.toString();
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'boolean' || typeof val === 'string') {
    return val;
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  return String(val);
}

function arrowTableToRecords(table: {
  schema: { fields: Array<{ name: string }> };
  numRows: number;
  toArray: () => Array<{ toJSON?: () => Record<string, unknown> } & Record<string, unknown>>;
}): { columns: string[]; rows: Record<string, string | number | boolean | null>[] } {
  const columns = table.schema.fields.map((f) => f.name);
  const rawRows = table.toArray();
  const rows = rawRows.map((row) => {
    const jsonObj = typeof row.toJSON === 'function' ? row.toJSON() : row;
    const out: Record<string, string | number | boolean | null> = {};
    for (const col of columns) {
      out[col] = normalizeCellValue(jsonObj[col]);
    }
    return out;
  });
  return { columns, rows };
}

async function ensureDb(): Promise<duckdb.AsyncDuckDBConnection> {
  if (db && conn) return conn;

  const bundle = await duckdb.selectBundle(MANUAL_BUNDLES);
  if (!bundle.mainWorker) {
    throw new Error('Could not resolve local DuckDB-Wasm worker bundle.');
  }

  internalWorker = new Worker(bundle.mainWorker);
  const logger = new duckdb.VoidLogger();
  db = new duckdb.AsyncDuckDB(logger, internalWorker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  conn = await db.connect();

  // Harden session: keep purely in-memory with zero external access
  try {
    await conn.query("SET enable_external_access = false");
  } catch {
    // Non-fatal on builds where external access is already compiled off
  }
  return conn;
}

async function queryScalarNumber(c: duckdb.AsyncDuckDBConnection, sql: string): Promise<number> {
  const res = await c.query(sql);
  const { columns, rows } = arrowTableToRecords(res);
  if (rows.length === 0 || columns.length === 0) return 0;
  const v = rows[0][columns[0]];
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function tableExists(c: duckdb.AsyncDuckDBConnection, tableName: IsolatedTableName): Promise<boolean> {
  const count = await queryScalarNumber(
    c,
    `SELECT COUNT(*)::INT AS cnt FROM information_schema.tables WHERE table_name = '${tableName}'`,
  );
  return count > 0;
}

async function describeTableMeta(
  c: duckdb.AsyncDuckDBConnection,
  tableName: IsolatedTableName,
): Promise<{ rowCount: number; columns: DuckDbColumnMeta[]; overallNullRate: number }> {
  const exists = await tableExists(c, tableName);
  if (!exists) {
    return { rowCount: 0, columns: [], overallNullRate: 0 };
  }

  const rowCount = await queryScalarNumber(c, `SELECT COUNT(*)::BIGINT AS cnt FROM ${tableName}`);
  const descRes = await c.query(`DESCRIBE ${tableName}`);
  const desc = arrowTableToRecords(descRes);

  const columns: DuckDbColumnMeta[] = [];
  let totalNulls = 0;
  const totalCells = rowCount * desc.rows.length;

  for (const row of desc.rows) {
    const colName = String(row.column_name ?? '');
    const duckdbType = String(row.column_type ?? 'VARCHAR');
    const nullable = String(row.null ?? 'YES').toUpperCase() === 'YES';
    const quoted = quoteIdent(colName);

    let nullCount = 0;
    let distinctCount = 0;
    if (rowCount > 0) {
      const statRes = await c.query(
        `SELECT
          COUNT(*) FILTER (WHERE ${quoted} IS NULL)::BIGINT AS nulls,
          COUNT(DISTINCT ${quoted})::BIGINT AS distincts
         FROM ${tableName}`,
      );
      const parsed = arrowTableToRecords(statRes);
      if (parsed.rows[0]) {
        nullCount = Number(parsed.rows[0].nulls ?? 0);
        distinctCount = Number(parsed.rows[0].distincts ?? 0);
      }
    }
    totalNulls += nullCount;

    columns.push({
      name: colName,
      duckdbType,
      nullable,
      nullCount,
      nullRate: rowCount > 0 ? (nullCount / rowCount) * 100 : 0,
      distinctCount,
    });
  }

  const overallNullRate = totalCells > 0 ? (totalNulls / totalCells) * 100 : 0;
  return { rowCount, columns, overallNullRate };
}

function isNumericDuckDbType(t: string): boolean {
  const u = t.toUpperCase();
  return (
    u.includes('INT') ||
    u.includes('FLOAT') ||
    u.includes('DOUBLE') ||
    u.includes('DECIMAL') ||
    u.includes('NUMERIC') ||
    u.includes('REAL')
  );
}

function formatBinEdge(num: number): string {
  const abs = Math.abs(num);
  if (abs >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  if (abs >= 100) return num.toFixed(0);
  if (abs >= 1) return num.toFixed(1);
  return num.toFixed(2);
}

async function handleInit(): Promise<{ ready: true; version: string }> {
  const c = await ensureDb();
  const verRes = await c.query('SELECT version() AS ver');
  const { rows } = arrowTableToRecords(verRes);
  return { ready: true, version: String(rows[0]?.ver ?? 'duckdb-wasm') };
}

async function handleLoadCsv(payload: LoadCsvPayload): Promise<LoadCsvResult> {
  const started = performance.now();
  const c = await ensureDb();

  // Wipe previous session tables before loading a new dataset
  await c.query('DROP TABLE IF EXISTS candidate_cleaned');
  await c.query('DROP TABLE IF EXISTS active_dataset');
  await c.query('DROP TABLE IF EXISTS raw_dataset');
  pendingCandidate = null;
  acceptedSteps = [];

  if (db) {
    try {
      await db.dropFile(VIRTUAL_CSV_NAME);
    } catch {
      // Ignore missing previous file
    }
    const encoded = new TextEncoder().encode(payload.csvText);
    await db.registerFileBuffer(VIRTUAL_CSV_NAME, encoded);
  }

  const delimClause = payload.delimiter
    ? `, delim='${payload.delimiter.replace(/'/g, "''")}'`
    : '';

  // Strictly immutable raw_dataset created from the registered in-memory buffer
  await c.query(
    `CREATE TABLE raw_dataset AS
     SELECT * FROM read_csv_auto('${VIRTUAL_CSV_NAME}', header=true, ignore_errors=false, nullstr=['', 'NA', 'N/A', 'na', 'n/a', 'null', 'NULL', 'None', 'NaN', 'nan', 'nil', 'undefined', '-', '--', '?']${delimClause})`,
  );

  // Immediately clone into active_dataset so raw_dataset is never modified
  await c.query('CREATE TABLE active_dataset AS SELECT * FROM raw_dataset');
  currentDatasetName = payload.name;

  const meta = await describeTableMeta(c, 'active_dataset');
  return {
    datasetName: payload.name,
    rawRowCount: meta.rowCount,
    activeRowCount: meta.rowCount,
    columns: meta.columns,
    executionMs: Math.round(performance.now() - started),
  };
}

async function handleStageCleaningSql(payload: StageCleaningPayload): Promise<CandidateDiffSummary> {
  const started = performance.now();
  const c = await ensureDb();

  if (!(await tableExists(c, 'active_dataset'))) {
    throw new Error('No dataset is loaded in DuckDB. Upload or load a CSV first.');
  }

  // Defense-in-depth validation inside the worker thread
  const check = validateCleaningSql(payload.sql);
  if (!check.ok) {
    throw new Error(`SQL Guard blocked query [${check.code}]: ${check.reason}`);
  }

  const beforeMeta = await describeTableMeta(c, 'active_dataset');

  // Execute exclusively into isolated staging table `candidate_cleaned`
  await c.query('DROP TABLE IF EXISTS candidate_cleaned');
  await c.query(check.stageSql);

  const afterMeta = await describeTableMeta(c, 'candidate_cleaned');

  const beforeMap = new Map(beforeMeta.columns.map((col) => [col.name, col]));
  const afterMap = new Map(afterMeta.columns.map((col) => [col.name, col]));
  const allNames = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()]));

  const columns: TableDiffColumn[] = [];
  const typeErrorDetails: string[] = [];

  for (const name of allNames) {
    const b = beforeMap.get(name) ?? null;
    const a = afterMap.get(name) ?? null;
    if (b && !a) {
      columns.push({
        column: name,
        status: 'removed',
        beforeType: b.duckdbType,
        afterType: null,
        beforeNullRate: b.nullRate,
        afterNullRate: null,
        nullRateDelta: null,
        typeChanged: false,
      });
    } else if (!b && a) {
      columns.push({
        column: name,
        status: 'added',
        beforeType: null,
        afterType: a.duckdbType,
        beforeNullRate: null,
        afterNullRate: a.nullRate,
        nullRateDelta: null,
        typeChanged: false,
      });
    } else if (b && a) {
      const typeChanged = b.duckdbType !== a.duckdbType;
      const nullDelta = a.nullRate - b.nullRate;
      const modified = typeChanged || Math.abs(nullDelta) > 0.001;

      if (typeChanged) {
        // Check if narrowing cast introduced unexpected new NULLs (type-conversion errors)
        const newlyNull = Math.max(0, a.nullCount - b.nullCount);
        if (newlyNull > 0 && isNumericDuckDbType(a.duckdbType)) {
          typeErrorDetails.push(
            `${name}: ${newlyNull} value(s) became NULL during ${b.duckdbType} → ${a.duckdbType}`,
          );
        }
      }

      columns.push({
        column: name,
        status: modified ? 'modified' : 'unchanged',
        beforeType: b.duckdbType,
        afterType: a.duckdbType,
        beforeNullRate: b.nullRate,
        afterNullRate: a.nullRate,
        nullRateDelta: nullDelta,
        typeChanged,
      });
    }
  }

  const sampleRes = await c.query('SELECT * FROM candidate_cleaned LIMIT 8');
  const sample = arrowTableToRecords(sampleRes);

  pendingCandidate = {
    proposalId: payload.proposalId,
    proposalTitle: payload.proposalTitle,
    selectSql: check.selectSql,
    beforeRowCount: beforeMeta.rowCount,
    afterRowCount: afterMeta.rowCount,
    beforeMissingRate: beforeMeta.overallNullRate,
    afterMissingRate: afterMeta.overallNullRate,
  };

  return {
    proposalId: payload.proposalId,
    proposalTitle: payload.proposalTitle,
    selectSql: check.selectSql,
    stageSql: check.stageSql,
    beforeRowCount: beforeMeta.rowCount,
    afterRowCount: afterMeta.rowCount,
    rowCountDelta: afterMeta.rowCount - beforeMeta.rowCount,
    beforeColumnCount: beforeMeta.columns.length,
    afterColumnCount: afterMeta.columns.length,
    beforeMissingRate: beforeMeta.overallNullRate,
    afterMissingRate: afterMeta.overallNullRate,
    missingRateDelta: afterMeta.overallNullRate - beforeMeta.overallNullRate,
    typeErrorCount: typeErrorDetails.length,
    typeErrorDetails,
    columns,
    sampleRows: sample.rows,
    sampleColumns: sample.columns,
    warnings: check.warnings,
    executionMs: Math.round(performance.now() - started),
  };
}

async function handleAcceptCandidate(): Promise<{
  acceptedStep: AcceptedSqlStep;
  activeRowCount: number;
  activeColumns: DuckDbColumnMeta[];
}> {
  const c = await ensureDb();
  if (!pendingCandidate || !(await tableExists(c, 'candidate_cleaned'))) {
    throw new Error('No staged candidate_cleaned table is waiting for approval.');
  }

  // Promote candidate_cleaned -> active_dataset while raw_dataset stays untouched
  await c.query('BEGIN TRANSACTION');
  try {
    await c.query('DROP TABLE IF EXISTS active_dataset');
    await c.query('ALTER TABLE candidate_cleaned RENAME TO active_dataset');
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  }

  const acceptedStep: AcceptedSqlStep = {
    id: `step_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    proposalId: pendingCandidate.proposalId,
    title: pendingCandidate.proposalTitle,
    sql: pendingCandidate.selectSql,
    rowCountBefore: pendingCandidate.beforeRowCount,
    rowCountAfter: pendingCandidate.afterRowCount,
    missingRateBefore: pendingCandidate.beforeMissingRate,
    missingRateAfter: pendingCandidate.afterMissingRate,
    acceptedAt: new Date().toISOString(),
  };
  acceptedSteps = [...acceptedSteps, acceptedStep];
  pendingCandidate = null;

  const meta = await describeTableMeta(c, 'active_dataset');
  return {
    acceptedStep,
    activeRowCount: meta.rowCount,
    activeColumns: meta.columns,
  };
}

async function handleDiscardCandidate(): Promise<{ discarded: true }> {
  const c = await ensureDb();
  await c.query('DROP TABLE IF EXISTS candidate_cleaned');
  pendingCandidate = null;
  return { discarded: true };
}

async function handleRunQaQuery(payload: RunQaQueryPayload): Promise<DuckDbQueryResult> {
  const started = performance.now();
  const c = await ensureDb();
  const check = validateQaSql(payload.sql, payload.maxRows ?? 200);
  if (!check.ok) {
    throw new Error(`SQL Guard blocked query [${check.code}]: ${check.reason}`);
  }

  const res = await c.query(check.sql);
  const { columns, rows } = arrowTableToRecords(res);
  return {
    sql: check.sql,
    columns,
    rows,
    rowCount: rows.length,
    appliedRowLimit: check.appliedRowLimit,
    truncated: rows.length >= check.appliedRowLimit,
    warnings: check.warnings,
    executionMs: Math.round(performance.now() - started),
  };
}

async function handleGetTablePreview(payload: GetTablePreviewPayload): Promise<TablePreviewResult> {
  const c = await ensureDb();
  const allowed: IsolatedTableName[] = ['raw_dataset', 'active_dataset', 'candidate_cleaned'];
  if (!allowed.includes(payload.table)) {
    throw new Error(`Invalid preview table: ${payload.table}`);
  }
  if (!(await tableExists(c, payload.table))) {
    return { table: payload.table, columns: [], rows: [], totalRows: 0 };
  }

  const meta = await describeTableMeta(c, payload.table);
  const limit = Math.max(1, Math.min(200, Math.floor(payload.limit ?? 60)));
  const offset = Math.max(0, Math.floor(payload.offset ?? 0));

  let whereSql = '';
  if (payload.search && payload.search.trim() && meta.columns.length > 0) {
    const safeTerm = payload.search.trim().replace(/'/g, "''").toLowerCase();
    const clauses = meta.columns.map(
      (col) => `LOWER(CAST(${quoteIdent(col.name)} AS VARCHAR)) LIKE '%${safeTerm}%'`,
    );
    whereSql = `WHERE ${clauses.join(' OR ')}`;
  }

  let orderSql = '';
  if (payload.sortCol && meta.columns.some((col) => col.name === payload.sortCol)) {
    orderSql = `ORDER BY ${quoteIdent(payload.sortCol)} ${payload.sortAsc === false ? 'DESC' : 'ASC'} NULLS LAST`;
  }

  const res = await c.query(
    `SELECT * FROM ${payload.table} ${whereSql} ${orderSql} LIMIT ${limit} OFFSET ${offset}`,
  );
  const { columns, rows } = arrowTableToRecords(res);
  return {
    table: payload.table,
    columns,
    rows,
    totalRows: meta.rowCount,
  };
}

async function handleGetChartAggregates(
  payload: GetChartAggregatesPayload,
): Promise<DuckDbChartAggregates> {
  const c = await ensureDb();
  const result: DuckDbChartAggregates = {
    histogram: [],
    histogramStats: null,
    scatterPoints: [],
    scatterCorrelation: null,
    scatterCount: 0,
    categories: [],
    missingness: [],
    quantiles: [],
    correlationColumns: [],
    correlationMatrix: [],
  };

  if (!(await tableExists(c, 'active_dataset'))) return result;

  const meta = await describeTableMeta(c, 'active_dataset');
  const colSet = new Set(meta.columns.map((col) => col.name));
  const numericCols = meta.columns
    .filter((col) => isNumericDuckDbType(col.duckdbType))
    .map((col) => col.name);

  // 1. Histogram + stats via DuckDB SQL
  if (payload.histCol && colSet.has(payload.histCol) && numericCols.includes(payload.histCol)) {
    const q = quoteIdent(payload.histCol);
    const statRes = await c.query(
      `SELECT
        COUNT(${q})::BIGINT AS cnt,
        MIN(${q})::DOUBLE AS mn,
        MAX(${q})::DOUBLE AS mx,
        AVG(${q})::DOUBLE AS avg_v,
        MEDIAN(${q})::DOUBLE AS med_v,
        SKEWNESS(${q})::DOUBLE AS skew_v
       FROM active_dataset
       WHERE ${q} IS NOT NULL`,
    );
    const st = arrowTableToRecords(statRes).rows[0];
    const cnt = Number(st?.cnt ?? 0);
    const mn = Number(st?.mn ?? 0);
    const mx = Number(st?.mx ?? 0);
    if (cnt > 0 && Number.isFinite(mn) && Number.isFinite(mx)) {
      result.histogramStats = {
        count: cnt,
        min: mn,
        max: mx,
        mean: Number(st?.avg_v ?? 0),
        median: Number(st?.med_v ?? 0),
        skewness: Number.isFinite(Number(st?.skew_v)) ? Number(st?.skew_v) : 0,
      };
      const bins = Math.min(payload.binCount ?? 12, Math.max(5, Math.ceil(Math.sqrt(cnt))));
      if (mn === mx) {
        result.histogram = [{ label: formatBinEdge(mn), start: mn, end: mx, count: cnt }];
      } else {
        const width = (mx - mn) / bins;
        const binRes = await c.query(
          `SELECT
            LEAST(${bins - 1}, GREATEST(0, FLOOR((${q} - ${mn}) / ${width})))::INT AS bin_idx,
            COUNT(*)::BIGINT AS cnt
           FROM active_dataset
           WHERE ${q} IS NOT NULL
           GROUP BY 1
           ORDER BY 1`,
        );
        const binMap = new Map<number, number>();
        for (const r of arrowTableToRecords(binRes).rows) {
          binMap.set(Number(r.bin_idx), Number(r.cnt));
        }
        result.histogram = Array.from({ length: bins }, (_, idx) => {
          const start = mn + idx * width;
          const end = idx === bins - 1 ? mx : mn + (idx + 1) * width;
          return {
            label: formatBinEdge(start),
            start,
            end,
            count: binMap.get(idx) ?? 0,
          };
        });
      }
    }
  }

  // 2. Scatter sample + Pearson correlation via DuckDB CORR()
  if (
    payload.scatterX &&
    payload.scatterY &&
    numericCols.includes(payload.scatterX) &&
    numericCols.includes(payload.scatterY)
  ) {
    const qx = quoteIdent(payload.scatterX);
    const qy = quoteIdent(payload.scatterY);
    const corrRes = await c.query(
      `SELECT COUNT(*)::BIGINT AS n, CORR(${qx}, ${qy})::DOUBLE AS r
       FROM active_dataset
       WHERE ${qx} IS NOT NULL AND ${qy} IS NOT NULL`,
    );
    const corrRow = arrowTableToRecords(corrRes).rows[0];
    result.scatterCount = Number(corrRow?.n ?? 0);
    const rNum = Number(corrRow?.r);
    result.scatterCorrelation = Number.isFinite(rNum) ? rNum : null;

    const ptRes = await c.query(
      `SELECT ${qx}::DOUBLE AS x, ${qy}::DOUBLE AS y
       FROM active_dataset
       WHERE ${qx} IS NOT NULL AND ${qy} IS NOT NULL
       LIMIT 350`,
    );
    result.scatterPoints = arrowTableToRecords(ptRes).rows.map((row) => ({
      x: Number(row.x),
      y: Number(row.y),
    }));
  }

  // 3. Categorical frequency breakdown
  if (payload.catCol && colSet.has(payload.catCol)) {
    const qc = quoteIdent(payload.catCol);
    const totalNonNull = await queryScalarNumber(
      c,
      `SELECT COUNT(${qc})::BIGINT AS cnt FROM active_dataset`,
    );
    if (totalNonNull > 0) {
      const catRes = await c.query(
        `SELECT CAST(${qc} AS VARCHAR) AS val, COUNT(*)::BIGINT AS cnt
         FROM active_dataset
         WHERE ${qc} IS NOT NULL
         GROUP BY 1
         ORDER BY 2 DESC
         LIMIT 12`,
      );
      result.categories = arrowTableToRecords(catRes).rows.map((row) => {
        const count = Number(row.cnt ?? 0);
        return {
          value: String(row.val ?? ''),
          count,
          percent: (count / totalNonNull) * 100,
        };
      });
    }
  }

  // 4. Quantile spread & missingness/outlier profile via DuckDB SQL
  const quantCols = numericCols.slice(0, 8);
  for (const colName of quantCols) {
    const q = quoteIdent(colName);
    const qRes = await c.query(
      `SELECT
        MIN(${q})::DOUBLE AS mn,
        QUANTILE_CONT(${q}, 0.25)::DOUBLE AS q1,
        MEDIAN(${q})::DOUBLE AS med,
        QUANTILE_CONT(${q}, 0.75)::DOUBLE AS q3,
        MAX(${q})::DOUBLE AS mx
       FROM active_dataset
       WHERE ${q} IS NOT NULL`,
    );
    const row = arrowTableToRecords(qRes).rows[0];
    if (row && row.mn !== null && row.mx !== null) {
      result.quantiles.push({
        name: colName,
        min: Number(row.mn),
        q1: Number(row.q1),
        median: Number(row.med),
        q3: Number(row.q3),
        max: Number(row.mx),
      });
    }
  }

  // Missingness + IQR outlier percentages
  const missingEntries: Array<{ name: string; missingPct: number; outlierPct: number }> = [];
  for (const col of meta.columns) {
    let outlierPct = 0;
    if (isNumericDuckDbType(col.duckdbType) && meta.rowCount > 0) {
      const q = quoteIdent(col.name);
      const qRes = await c.query(
        `WITH bounds AS (
           SELECT
             QUANTILE_CONT(${q}, 0.25)::DOUBLE AS q1,
             QUANTILE_CONT(${q}, 0.75)::DOUBLE AS q3
           FROM active_dataset
           WHERE ${q} IS NOT NULL
         )
         SELECT
           COUNT(*) FILTER (WHERE ${q} < q1 - 1.5 * (q3 - q1) OR ${q} > q3 + 1.5 * (q3 - q1))::DOUBLE * 100.0 / NULLIF(COUNT(${q}), 0) AS out_pct
         FROM active_dataset, bounds`,
      );
      const outRow = arrowTableToRecords(qRes).rows[0];
      const pct = Number(outRow?.out_pct ?? 0);
      if (Number.isFinite(pct)) outlierPct = Number(pct.toFixed(1));
    }
    const missingPct = Number(col.nullRate.toFixed(1));
    if (missingPct > 0 || outlierPct > 0) {
      missingEntries.push({ name: col.name, missingPct, outlierPct });
    }
  }
  result.missingness = missingEntries
    .sort((a, b) => b.missingPct + b.outlierPct - (a.missingPct + a.outlierPct))
    .slice(0, 12);

  // 5. Pearson Correlation Matrix via DuckDB CORR()
  const matrixCols = numericCols.slice(0, 10);
  if (matrixCols.length >= 2) {
    const selectParts: string[] = [];
    for (let i = 0; i < matrixCols.length; i++) {
      for (let j = i + 1; j < matrixCols.length; j++) {
        selectParts.push(
          `COALESCE(CORR(${quoteIdent(matrixCols[i])}, ${quoteIdent(matrixCols[j])}), 0)::DOUBLE AS c_${i}_${j}`,
        );
      }
    }
    const corrRes = await c.query(`SELECT ${selectParts.join(', ')} FROM active_dataset`);
    const corrRow = arrowTableToRecords(corrRes).rows[0] ?? {};
    const matrix: number[][] = Array.from({ length: matrixCols.length }, () =>
      Array.from({ length: matrixCols.length }, () => 0),
    );
    for (let i = 0; i < matrixCols.length; i++) {
      matrix[i][i] = 1;
      for (let j = i + 1; j < matrixCols.length; j++) {
        const val = Number(corrRow[`c_${i}_${j}`] ?? 0);
        const clamped = Number.isFinite(val) ? Math.max(-1, Math.min(1, val)) : 0;
        matrix[i][j] = clamped;
        matrix[j][i] = clamped;
      }
    }
    result.correlationColumns = matrixCols;
    result.correlationMatrix = matrix;
  }

  return result;
}

async function handleGetStatus(): Promise<DuckDbSessionStatus> {
  if (!db || !conn) {
    return {
      initialized: false,
      datasetName: null,
      rawRowCount: 0,
      activeRowCount: 0,
      hasCandidate: false,
      candidateRowCount: 0,
      acceptedStepsCount: 0,
    };
  }
  const hasRaw = await tableExists(conn, 'raw_dataset');
  const hasActive = await tableExists(conn, 'active_dataset');
  const hasCandidate = await tableExists(conn, 'candidate_cleaned');
  return {
    initialized: true,
    datasetName: currentDatasetName,
    rawRowCount: hasRaw ? await queryScalarNumber(conn, 'SELECT COUNT(*)::BIGINT FROM raw_dataset') : 0,
    activeRowCount: hasActive ? await queryScalarNumber(conn, 'SELECT COUNT(*)::BIGINT FROM active_dataset') : 0,
    hasCandidate,
    candidateRowCount: hasCandidate
      ? await queryScalarNumber(conn, 'SELECT COUNT(*)::BIGINT FROM candidate_cleaned')
      : 0,
    acceptedStepsCount: acceptedSteps.length,
  };
}

async function handleResetSession(): Promise<{ wiped: true }> {
  try {
    if (conn) {
      await conn.query('DROP TABLE IF EXISTS candidate_cleaned');
      await conn.query('DROP TABLE IF EXISTS active_dataset');
      await conn.query('DROP TABLE IF EXISTS raw_dataset');
      await conn.close();
    }
  } catch {
    // Ignore close errors during wipe
  }
  try {
    if (db) {
      try {
        await db.dropFile(VIRTUAL_CSV_NAME);
      } catch {
        // Ignore missing file
      }
      await db.terminate();
    }
  } catch {
    // Ignore terminate errors during wipe
  }
  try {
    internalWorker?.terminate();
  } catch {
    // Ignore
  }
  conn = null;
  db = null;
  internalWorker = null;
  currentDatasetName = null;
  pendingCandidate = null;
  acceptedSteps = [];
  return { wiped: true };
}

self.onmessage = async (event: MessageEvent<WorkerRequestMessage>) => {
  const { requestId, action, payload } = event.data;
  const reply = <K extends WorkerAction>(msg: WorkerResponseMessage<K>) => {
    self.postMessage(msg);
  };

  try {
    switch (action) {
      case 'INIT':
        reply<'INIT'>({ requestId, ok: true, result: await handleInit() });
        break;
      case 'LOAD_CSV':
        reply<'LOAD_CSV'>({
          requestId,
          ok: true,
          result: await handleLoadCsv(payload as LoadCsvPayload),
        });
        break;
      case 'STAGE_CLEANING_SQL':
        reply<'STAGE_CLEANING_SQL'>({
          requestId,
          ok: true,
          result: await handleStageCleaningSql(payload as StageCleaningPayload),
        });
        break;
      case 'ACCEPT_CANDIDATE':
        reply<'ACCEPT_CANDIDATE'>({
          requestId,
          ok: true,
          result: await handleAcceptCandidate(),
        });
        break;
      case 'DISCARD_CANDIDATE':
        reply<'DISCARD_CANDIDATE'>({
          requestId,
          ok: true,
          result: await handleDiscardCandidate(),
        });
        break;
      case 'RUN_QA_QUERY':
        reply<'RUN_QA_QUERY'>({
          requestId,
          ok: true,
          result: await handleRunQaQuery(payload as RunQaQueryPayload),
        });
        break;
      case 'GET_TABLE_PREVIEW':
        reply<'GET_TABLE_PREVIEW'>({
          requestId,
          ok: true,
          result: await handleGetTablePreview(payload as GetTablePreviewPayload),
        });
        break;
      case 'GET_CHART_AGGREGATES':
        reply<'GET_CHART_AGGREGATES'>({
          requestId,
          ok: true,
          result: await handleGetChartAggregates(payload as GetChartAggregatesPayload),
        });
        break;
      case 'GET_STATUS':
        reply<'GET_STATUS'>({
          requestId,
          ok: true,
          result: await handleGetStatus(),
        });
        break;
      case 'RESET_SESSION':
        reply<'RESET_SESSION'>({
          requestId,
          ok: true,
          result: await handleResetSession(),
        });
        break;
      default:
        reply({ requestId, ok: false, error: `Unknown worker action: ${String(action)}` });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reply({ requestId, ok: false, error: message });
  }
};
