/**
 * Typed RPC protocol between the main UI thread (duckdbClient.ts)
 * and the dedicated DuckDB-Wasm Web Worker (duckdb.worker.ts).
 */

export type IsolatedTableName = 'raw_dataset' | 'active_dataset' | 'candidate_cleaned';

export interface DuckDbColumnMeta {
  name: string;
  duckdbType: string;
  nullable: boolean;
  nullCount: number;
  nullRate: number; // 0 to 100
  distinctCount: number;
}

export interface TableDiffColumn {
  column: string;
  status: 'unchanged' | 'modified' | 'added' | 'removed';
  beforeType: string | null;
  afterType: string | null;
  beforeNullRate: number | null;
  afterNullRate: number | null;
  nullRateDelta: number | null;
  typeChanged: boolean;
}

export interface CandidateDiffSummary {
  proposalId: string | null;
  proposalTitle: string;
  selectSql: string;
  stageSql: string;
  beforeRowCount: number;
  afterRowCount: number;
  rowCountDelta: number;
  beforeColumnCount: number;
  afterColumnCount: number;
  beforeMissingRate: number;
  afterMissingRate: number;
  missingRateDelta: number;
  typeErrorCount: number;
  typeErrorDetails: string[];
  columns: TableDiffColumn[];
  sampleRows: Record<string, string | number | boolean | null>[];
  sampleColumns: string[];
  warnings: string[];
  executionMs: number;
}

export interface AcceptedSqlStep {
  id: string;
  proposalId: string | null;
  title: string;
  sql: string;
  rowCountBefore: number;
  rowCountAfter: number;
  missingRateBefore: number;
  missingRateAfter: number;
  acceptedAt: string;
}

export interface DuckDbQueryResult {
  sql: string;
  columns: string[];
  rows: Record<string, string | number | boolean | null>[];
  rowCount: number;
  appliedRowLimit: number;
  truncated: boolean;
  warnings: string[];
  executionMs: number;
}

export interface DuckDbChartAggregates {
  histogram: Array<{ label: string; start: number; end: number; count: number }>;
  histogramStats: {
    mean: number;
    median: number;
    skewness: number;
    min: number;
    max: number;
    count: number;
  } | null;
  scatterPoints: Array<{ x: number; y: number }>;
  scatterCorrelation: number | null;
  scatterCount: number;
  categories: Array<{ value: string; count: number; percent: number }>;
  missingness: Array<{ name: string; missingPct: number; outlierPct: number }>;
  quantiles: Array<{
    name: string;
    min: number;
    q1: number;
    median: number;
    q3: number;
    max: number;
  }>;
  correlationColumns: string[];
  correlationMatrix: number[][];
}

export interface DuckDbSessionStatus {
  initialized: boolean;
  datasetName: string | null;
  rawRowCount: number;
  activeRowCount: number;
  hasCandidate: boolean;
  candidateRowCount: number;
  acceptedStepsCount: number;
}

export interface LoadCsvPayload {
  name: string;
  csvText: string;
  delimiter?: string;
}

export interface LoadCsvResult {
  datasetName: string;
  rawRowCount: number;
  activeRowCount: number;
  columns: DuckDbColumnMeta[];
  executionMs: number;
}

export interface StageCleaningPayload {
  proposalId: string | null;
  proposalTitle: string;
  sql: string;
}

export interface RunQaQueryPayload {
  sql: string;
  sourceTable?: 'active_dataset' | 'raw_dataset';
  maxRows?: number;
}

export interface GetTablePreviewPayload {
  table: IsolatedTableName;
  limit?: number;
  offset?: number;
  search?: string;
  sortCol?: string | null;
  sortAsc?: boolean;
}

export interface TablePreviewResult {
  table: IsolatedTableName;
  columns: string[];
  rows: Record<string, string | number | boolean | null>[];
  totalRows: number;
}

export interface GetChartAggregatesPayload {
  histCol?: string | null;
  scatterX?: string | null;
  scatterY?: string | null;
  catCol?: string | null;
  numericColumns: string[];
  binCount?: number;
}

export interface WorkerRequestMap {
  INIT: { payload: Record<string, never>; response: { ready: true; version: string } };
  LOAD_CSV: { payload: LoadCsvPayload; response: LoadCsvResult };
  STAGE_CLEANING_SQL: { payload: StageCleaningPayload; response: CandidateDiffSummary };
  ACCEPT_CANDIDATE: {
    payload: Record<string, never>;
    response: {
      acceptedStep: AcceptedSqlStep;
      activeRowCount: number;
      activeColumns: DuckDbColumnMeta[];
    };
  };
  DISCARD_CANDIDATE: {
    payload: Record<string, never>;
    response: { discarded: true };
  };
  RUN_QA_QUERY: { payload: RunQaQueryPayload; response: DuckDbQueryResult };
  GET_TABLE_PREVIEW: { payload: GetTablePreviewPayload; response: TablePreviewResult };
  GET_CHART_AGGREGATES: { payload: GetChartAggregatesPayload; response: DuckDbChartAggregates };
  GET_STATUS: { payload: Record<string, never>; response: DuckDbSessionStatus };
  RESET_SESSION: { payload: Record<string, never>; response: { wiped: true } };
}

export type WorkerAction = keyof WorkerRequestMap;

export type WorkerRequestMessage<K extends WorkerAction = WorkerAction> = {
  requestId: string;
  action: K;
  payload: WorkerRequestMap[K]['payload'];
};

export type WorkerResponseMessage<K extends WorkerAction = WorkerAction> =
  | {
      requestId: string;
      ok: true;
      result: WorkerRequestMap[K]['response'];
    }
  | {
      requestId: string;
      ok: false;
      error: string;
      code?: string;
    };
