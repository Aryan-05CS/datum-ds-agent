import { validateCleaningSql, validateQaSql } from '../agents/sqlGuard';
import type {
  AcceptedSqlStep,
  CandidateDiffSummary,
  DuckDbChartAggregates,
  DuckDbColumnMeta,
  DuckDbQueryResult,
  DuckDbSessionStatus,
  GetChartAggregatesPayload,
  GetTablePreviewPayload,
  LoadCsvPayload,
  LoadCsvResult,
  RunQaQueryPayload,
  StageCleaningPayload,
  TablePreviewResult,
  WorkerAction,
  WorkerRequestMap,
  WorkerResponseMessage,
} from '../workers/duckdb.protocol';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: number;
  action: WorkerAction;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const INIT_TIMEOUT_MS = 60_000;

export class DuckDbClient {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private counter = 0;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const w = new Worker(new URL('../workers/duckdb.worker.ts', import.meta.url), {
      type: 'module',
    });

    w.onmessage = (event: MessageEvent<WorkerResponseMessage>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.requestId);
      if (!entry) return;
      window.clearTimeout(entry.timer);
      this.pending.delete(msg.requestId);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error));
      }
    };

    w.onerror = (event) => {
      const message = event.message || 'DuckDB Web Worker encountered an unexpected error.';
      this.rejectAll(new Error(message));
    };

    this.worker = w;
    return w;
  }

  private rejectAll(err: Error): void {
    for (const [, entry] of this.pending) {
      window.clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private call<K extends WorkerAction>(
    action: K,
    payload: WorkerRequestMap[K]['payload'],
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<WorkerRequestMap[K]['response']> {
    const worker = this.ensureWorker();
    const requestId = `req_${++this.counter}_${Date.now()}`;

    return new Promise<WorkerRequestMap[K]['response']>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`DuckDB worker request "${action}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        action,
      });

      worker.postMessage({ requestId, action, payload });
    });
  }

  async init(): Promise<{ ready: true; version: string }> {
    return this.call('INIT', {}, INIT_TIMEOUT_MS);
  }

  async loadCsv(payload: LoadCsvPayload): Promise<LoadCsvResult> {
    return this.call('LOAD_CSV', payload, INIT_TIMEOUT_MS);
  }

  /**
   * Client-side guardrail pre-check + off-main-thread execution into `candidate_cleaned`.
   */
  async stageCleaningSql(payload: StageCleaningPayload): Promise<CandidateDiffSummary> {
    const precheck = validateCleaningSql(payload.sql);
    if (!precheck.ok) {
      throw new Error(`Blocked by SQL guardrail [${precheck.code}]: ${precheck.reason}`);
    }
    return this.call('STAGE_CLEANING_SQL', payload);
  }

  async acceptCandidate(): Promise<{
    acceptedStep: AcceptedSqlStep;
    activeRowCount: number;
    activeColumns: DuckDbColumnMeta[];
  }> {
    return this.call('ACCEPT_CANDIDATE', {});
  }

  async discardCandidate(): Promise<{ discarded: true }> {
    return this.call('DISCARD_CANDIDATE', {});
  }

  /**
   * Client-side read-only guardrail pre-check + bounded execution against active_dataset.
   */
  async runQaQuery(payload: RunQaQueryPayload): Promise<DuckDbQueryResult> {
    const precheck = validateQaSql(payload.sql, payload.maxRows ?? 200);
    if (!precheck.ok) {
      throw new Error(`Blocked by SQL guardrail [${precheck.code}]: ${precheck.reason}`);
    }
    return this.call('RUN_QA_QUERY', payload);
  }

  async getTablePreview(payload: GetTablePreviewPayload): Promise<TablePreviewResult> {
    return this.call('GET_TABLE_PREVIEW', payload);
  }

  async getChartAggregates(payload: GetChartAggregatesPayload): Promise<DuckDbChartAggregates> {
    return this.call('GET_CHART_AGGREGATES', payload);
  }

  async getStatus(): Promise<DuckDbSessionStatus> {
    return this.call('GET_STATUS', {});
  }

  /**
   * Full local wipe: sends RESET_SESSION to drop all DuckDB tables and virtual files,
   * then terminates the Web Worker thread so all Wasm heap memory is reclaimed.
   */
  async resetSession(): Promise<void> {
    if (this.worker) {
      try {
        await this.call('RESET_SESSION', {}, 5_000);
      } catch {
        // Proceed with hard termination even if worker timed out or crashed
      }
      this.rejectAll(new Error('DuckDB session was cleared.'));
      this.worker.terminate();
      this.worker = null;
    }
  }
}

export const duckDbClient = new DuckDbClient();
