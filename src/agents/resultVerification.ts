import type {
  DatasetProfile,
  InlineChatChart,
  InlineMlSummary,
} from '../types';
import {
  detectToolResultFailure,
  type AgentToolName,
} from './agentPlan';
import type { ToolExecutionRecord } from './dynamicOrchestrator';
import type { ReflectionRecord } from './selfReflection';

export type VerificationStatus =
  | 'verified'
  | 'partially_verified'
  | 'unverified'
  | 'contradicted';

export type VerificationCategory =
  | 'evidence'
  | 'metric'
  | 'chart'
  | 'dataset'
  | 'model'
  | 'conclusion';

export type VerificationSeverity = 'info' | 'warning' | 'error';

export interface ExecutedToolArtifact {
  id: string;
  toolName: AgentToolName;
  args: Record<string, unknown>;
  round: number;
  failed: boolean;
  error?: string;
  outputJson: Record<string, unknown> | null;
  inlineChart?: InlineChatChart;
  inlineMl?: InlineMlSummary;
}

export interface VerificationEvidence {
  artifacts: readonly ExecutedToolArtifact[];
  executedHistory: readonly ToolExecutionRecord[];
  reflections?: readonly ReflectionRecord[];
  inlineChart?: InlineChatChart;
  inlineMl?: InlineMlSummary;
  profile?: DatasetProfile;
  schemaColumns?: readonly string[];
}

export interface VerificationRecord {
  id: string;
  category: VerificationCategory;
  status: VerificationStatus;
  severity: VerificationSeverity;
  description: string;
  evidence: string;
  expectedValue?: string | number;
  observedValue?: string | number;
  explanation: string;
  toolName?: AgentToolName;
  createdAt: string;
}

export interface VerificationSummary {
  overallStatus: VerificationStatus;
  verifiedCount: number;
  partiallyVerifiedCount: number;
  unverifiedCount: number;
  contradictedCount: number;
  records: VerificationRecord[];
  warnings: string[];
  limitationNote: string;
  verifiedAt: string;
}

export interface VerifyAgentResultInput {
  finalAnswer: string;
  evidence: VerificationEvidence;
  hadToolErrors?: boolean;
}

export const DEFAULT_FLOAT_ABS_TOLERANCE = 0.005;
export const DEFAULT_FLOAT_REL_TOLERANCE = 0.005;
export const MAX_VERIFICATION_RECORDS = 32;
export const MAX_VERIFICATION_TEXT_LENGTH = 260;

const VERIFICATION_LIMITATION_NOTE =
  'Deterministic verification checks measurable numbers, tool execution records, chart/ML structures, and explicit column or tool references; open-ended natural-language prose without measurable references is not exhaustively verified.';

let verificationCounter = 0;

function nextVerificationId(prefix: string): string {
  verificationCounter += 1;
  return `ver_${prefix}_${verificationCounter}`;
}

function truncateText(text: string, maxLen = MAX_VERIFICATION_TEXT_LENGTH): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseNumericToken(raw: string): number | null {
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function countDecimals(raw: string): number {
  const idx = raw.indexOf('.');
  if (idx === -1) return 0;
  return raw.length - idx - 1;
}

/**
 * Compares two numeric values using exact count comparison (when integerMode is true)
 * or rounding-aware + relative floating-point tolerance.
 */
export function compareNumericValues(
  expected: number,
  observed: number,
  options?: {
    integerExact?: boolean;
    absTolerance?: number;
    relTolerance?: number;
    reportedDecimals?: number;
  },
): { matches: boolean; diff: number; toleranceUsed: number } {
  if (!Number.isFinite(expected) || !Number.isFinite(observed)) {
    return { matches: false, diff: Number.NaN, toleranceUsed: 0 };
  }
  const diff = Math.abs(expected - observed);
  if (options?.integerExact) {
    return { matches: diff <= 1e-6, diff, toleranceUsed: 1e-6 };
  }

  const decimalTol =
    typeof options?.reportedDecimals === 'number' && options.reportedDecimals >= 0
      ? 0.5 * Math.pow(10, -options.reportedDecimals) + 1e-6
      : 0;
  const absTol = options?.absTolerance ?? DEFAULT_FLOAT_ABS_TOLERANCE;
  const relTol = options?.relTolerance ?? DEFAULT_FLOAT_REL_TOLERANCE;
  const effectiveTol = Math.max(absTol, decimalTol, Math.abs(expected) * relTol);

  return {
    matches: diff <= effectiveTol,
    diff,
    toleranceUsed: Number(effectiveTol.toFixed(6)),
  };
}

function buildRecord(params: {
  prefix: string;
  category: VerificationCategory;
  status: VerificationStatus;
  severity?: VerificationSeverity;
  description: string;
  evidence: string;
  expectedValue?: string | number;
  observedValue?: string | number;
  explanation: string;
  toolName?: AgentToolName;
}): VerificationRecord {
  const severity: VerificationSeverity =
    params.severity ??
    (params.status === 'contradicted'
      ? 'error'
      : params.status === 'unverified' || params.status === 'partially_verified'
        ? 'warning'
        : 'info');

  return {
    id: nextVerificationId(params.prefix),
    category: params.category,
    status: params.status,
    severity,
    description: truncateText(params.description, 140),
    evidence: truncateText(params.evidence),
    ...(params.expectedValue !== undefined ? { expectedValue: params.expectedValue } : {}),
    ...(params.observedValue !== undefined ? { observedValue: params.observedValue } : {}),
    explanation: truncateText(params.explanation),
    ...(params.toolName ? { toolName: params.toolName } : {}),
    createdAt: new Date().toISOString(),
  };
}

function getSchemaLookup(
  profile?: DatasetProfile,
  schemaColumns?: readonly string[],
  profileOutput?: Record<string, unknown> | null,
): { exact: Set<string>; lowerToCanonical: Map<string, string> } {
  const cols = new Set<string>();
  if (schemaColumns) {
    for (const c of schemaColumns) cols.add(c);
  }
  if (profile) {
    for (const c of profile.columns) cols.add(c.name);
  }
  if (profileOutput && Array.isArray(profileOutput.columns)) {
    for (const entry of profileOutput.columns) {
      if (isPlainObject(entry) && typeof entry.name === 'string') {
        cols.add(entry.name);
      }
    }
  }
  const lowerToCanonical = new Map<string, string>();
  for (const col of cols) {
    lowerToCanonical.set(col.toLowerCase(), col);
  }
  return { exact: cols, lowerToCanonical };
}

function validateChartArtifact(
  artifact: ExecutedToolArtifact,
  schemaLookup: { exact: Set<string>; lowerToCanonical: Map<string, string> },
): { records: VerificationRecord[]; validChart: boolean; isEmpty: boolean } {
  const records: VerificationRecord[] = [];
  const out = artifact.outputJson;
  const chart = artifact.inlineChart;

  if (artifact.failed || !out || detectToolResultFailure(out).failed) {
    records.push(
      buildRecord({
        prefix: 'chart_fail',
        category: 'chart',
        status: 'unverified',
        severity: 'warning',
        description: 'Chart tool execution did not succeed',
        evidence: artifact.error ?? String(out?.error ?? 'run_eda_and_chart failed'),
        explanation: 'Chart conclusions cannot be verified from a failed tool call.',
        toolName: 'run_eda_and_chart',
      }),
    );
    return { records, validChart: false, isEmpty: true };
  }

  const chartType = typeof out.chartType === 'string' ? out.chartType : '';
  const hasInline = Boolean(chart);
  const inlineData = chart && Array.isArray(chart.data) ? chart.data : [];
  const structValid =
    Boolean(chartType) &&
    hasInline &&
    typeof chart!.title === 'string' &&
    chart!.title.trim().length > 0 &&
    typeof chart!.xLabel === 'string' &&
    typeof chart!.yLabel === 'string' &&
    Array.isArray(chart!.data);

  if (!structValid) {
    records.push(
      buildRecord({
        prefix: 'chart_struct',
        category: 'chart',
        status: 'unverified',
        severity: 'warning',
        description: 'Chart output structure incomplete',
        evidence: `chartType=${chartType || 'missing'}, inlineChart=${hasInline ? 'present' : 'missing'}`,
        explanation:
          'run_eda_and_chart returned partial summary data without a complete inlineChart structure.',
        toolName: 'run_eda_and_chart',
      }),
    );
    return { records, validChart: false, isEmpty: inlineData.length === 0 };
  }

  const isEmpty =
    inlineData.length === 0 ||
    (chartType === 'scatter' && typeof out.pairedRows === 'number' && out.pairedRows === 0);

  if (isEmpty) {
    records.push(
      buildRecord({
        prefix: 'chart_empty',
        category: 'chart',
        status: 'partially_verified',
        severity: 'warning',
        description: 'Chart returned empty or zero paired rows',
        evidence: `chartType=${chartType}, dataPoints=${inlineData.length}, pairedRows=${String(out.pairedRows ?? 'n/a')}`,
        explanation:
          'Chart structure is valid, but it contains zero plotted data points; any visual trend claim must disclose insufficient data.',
        toolName: 'run_eda_and_chart',
      }),
    );
  } else {
    records.push(
      buildRecord({
        prefix: 'chart_struct',
        category: 'chart',
        status: 'verified',
        severity: 'info',
        description: `Verified ${chartType} chart structure (${inlineData.length} points/bins)`,
        evidence: `title="${chart!.title}", xLabel=${chart!.xLabel}, yLabel=${chart!.yLabel}, points=${inlineData.length}`,
        explanation: 'Chart contains valid metadata, axis labels, and non-empty plotted data.',
        toolName: 'run_eda_and_chart',
      }),
    );
  }

  // Verify requested axis columns match actual chart axes when specified
  const reqX = typeof artifact.args.x_column === 'string' ? artifact.args.x_column.trim() : '';
  const reqY = typeof artifact.args.y_column === 'string' ? artifact.args.y_column.trim() : '';
  const actualX =
    typeof out.xColumn === 'string'
      ? out.xColumn
      : typeof out.column === 'string'
        ? out.column
        : chart!.xLabel;
  const actualY = typeof out.yColumn === 'string' ? out.yColumn : chart!.yLabel;

  if (reqX) {
    const xMatches = reqX.toLowerCase() === actualX.toLowerCase();
    const xInSchema = schemaLookup.lowerToCanonical.has(reqX.toLowerCase());
    if (!xInSchema || !xMatches) {
      records.push(
        buildRecord({
          prefix: 'chart_xaxis',
          category: 'chart',
          status: xInSchema ? 'partially_verified' : 'contradicted',
          severity: xInSchema ? 'warning' : 'error',
          description: 'Requested X-axis column differs from plotted X axis',
          evidence: `requested x_column="${reqX}", actual x="${actualX}"`,
          expectedValue: reqX,
          observedValue: actualX,
          explanation: xInSchema
            ? `Requested X column "${reqX}" differed from rendered axis "${actualX}" (tool fell back to another column).`
            : `Requested X column "${reqX}" does not exist in dataset schema.`,
          toolName: 'run_eda_and_chart',
        }),
      );
    }
  }

  if (reqY && chartType === 'scatter') {
    const yMatches = reqY.toLowerCase() === actualY.toLowerCase();
    const yInSchema = schemaLookup.lowerToCanonical.has(reqY.toLowerCase());
    if (!yInSchema || !yMatches) {
      records.push(
        buildRecord({
          prefix: 'chart_yaxis',
          category: 'chart',
          status: yInSchema ? 'partially_verified' : 'contradicted',
          severity: yInSchema ? 'warning' : 'error',
          description: 'Requested Y-axis column differs from plotted Y axis',
          evidence: `requested y_column="${reqY}", actual y="${actualY}"`,
          expectedValue: reqY,
          observedValue: actualY,
          explanation: yInSchema
            ? `Requested Y column "${reqY}" differed from rendered axis "${actualY}".`
            : `Requested Y column "${reqY}" does not exist in dataset schema.`,
          toolName: 'run_eda_and_chart',
        }),
      );
    }
  }

  return { records, validChart: true, isEmpty };
}

function validateMlArtifact(
  artifact: ExecutedToolArtifact,
  schemaLookup: { exact: Set<string>; lowerToCanonical: Map<string, string> },
): { records: VerificationRecord[]; hasValidMetrics: boolean } {
  const records: VerificationRecord[] = [];
  const out = artifact.outputJson;

  if (artifact.failed || !out || detectToolResultFailure(out).failed) {
    records.push(
      buildRecord({
        prefix: 'ml_fail',
        category: 'model',
        status: 'unverified',
        severity: 'warning',
        description: 'Model training did not complete with metrics',
        evidence: artifact.error ?? String(out?.error ?? 'train_ml_model failed'),
        explanation:
          'ML training failed or was skipped; no model evaluation metrics are available to support performance claims.',
        toolName: 'train_ml_model',
      }),
    );
    return { records, hasValidMetrics: false };
  }

  const metrics = isPlainObject(out.metrics) ? out.metrics : null;
  const metricNumbers = metrics
    ? Object.entries(metrics).filter(
        ([, v]) => typeof v === 'number' && Number.isFinite(v),
      )
    : [];

  if (!metrics || metricNumbers.length === 0) {
    records.push(
      buildRecord({
        prefix: 'ml_nometrics',
        category: 'model',
        status: 'unverified',
        severity: 'error',
        description: 'ML model output lacks valid evaluation metrics',
        evidence: `modelLabel=${String(out.modelLabel ?? 'unknown')}, metricKeys=${metrics ? Object.keys(metrics).join(',') : 'none'}`,
        explanation:
          'Model output does not include finite held-out evaluation metrics (r2, mae, rmse, accuracy, or f1); performance claims cannot be verified.',
        toolName: 'train_ml_model',
      }),
    );
    return { records, hasValidMetrics: false };
  }

  const targetCol = typeof out.targetColumn === 'string' ? out.targetColumn : '';
  const reqTarget =
    typeof artifact.args.target_column === 'string' ? artifact.args.target_column.trim() : '';

  if (reqTarget && targetCol && reqTarget.toLowerCase() !== targetCol.toLowerCase()) {
    records.push(
      buildRecord({
        prefix: 'ml_target',
        category: 'model',
        status: 'contradicted',
        severity: 'error',
        description: 'Trained target column mismatches request',
        evidence: `requested="${reqTarget}", actual="${targetCol}"`,
        expectedValue: reqTarget,
        observedValue: targetCol,
        explanation: `Requested target "${reqTarget}", but model trained on "${targetCol}".`,
        toolName: 'train_ml_model',
      }),
    );
  } else if (targetCol && schemaLookup.exact.size > 0 && !schemaLookup.lowerToCanonical.has(targetCol.toLowerCase())) {
    records.push(
      buildRecord({
        prefix: 'ml_target_schema',
        category: 'model',
        status: 'contradicted',
        severity: 'error',
        description: 'Trained target column missing from dataset schema',
        evidence: `targetColumn="${targetCol}"`,
        explanation: `Model referenced target column "${targetCol}" which is absent from the schema.`,
        toolName: 'train_ml_model',
      }),
    );
  } else {
    const metricSummary = metricNumbers
      .map(([k, v]) => `${k}=${Number(v).toFixed(4)}`)
      .join(', ');
    records.push(
      buildRecord({
        prefix: 'ml_valid',
        category: 'model',
        status: 'verified',
        severity: 'info',
        description: `Verified ML model evaluation metrics (${String(out.modelLabel ?? 'model')})`,
        evidence: `target=${targetCol}, trainRows=${String(out.trainRowCount ?? 'n/a')}, testRows=${String(out.testRowCount ?? 'n/a')}, ${metricSummary}`,
        explanation: 'Model training returned valid finite evaluation metrics on a split test set.',
        toolName: 'train_ml_model',
      }),
    );
  }

  return { records, hasValidMetrics: true };
}

/**
 * Verifies tool execution artifacts and checks measurable claims / references in finalAnswer
 * against actual execution outputs. Strictly read-only: never executes tools or mutates state.
 */
export function verifyAgentResult(input: VerifyAgentResultInput): VerificationSummary {
  const { finalAnswer, evidence } = input;
  const answer = typeof finalAnswer === 'string' ? finalAnswer : '';
  const artifacts = evidence.artifacts ?? [];
  const profile = evidence.profile;
  const records: VerificationRecord[] = [];
  const warnings: string[] = [];

  // Latest successful outputs per tool (preserving failed artifacts too for contradiction checks)
  const latestSucceeded = (tool: AgentToolName): ExecutedToolArtifact | undefined => {
    for (let i = artifacts.length - 1; i >= 0; i--) {
      const a = artifacts[i];
      if (a.toolName === tool && !a.failed && a.outputJson && !detectToolResultFailure(a.outputJson).failed) {
        return a;
      }
    }
    return undefined;
  };
  const latestAny = (tool: AgentToolName): ExecutedToolArtifact | undefined => {
    for (let i = artifacts.length - 1; i >= 0; i--) {
      if (artifacts[i].toolName === tool) return artifacts[i];
    }
    return undefined;
  };

  const profileArt = latestSucceeded('profile_dataset');
  const qualityArt = latestSucceeded('inspect_data_quality');
  const cleaningArt = latestSucceeded('propose_cleaning');
  const chartArt = latestAny('run_eda_and_chart');
  const mlArt = latestAny('train_ml_model');

  const schemaLookup = getSchemaLookup(
    profile,
    evidence.schemaColumns,
    profileArt?.outputJson ?? null,
  );

  // ---------------- 1. Tool Output Integrity Checks ----------------
  if (profileArt?.outputJson) {
    const out = profileArt.outputJson;
    const rc = out.rowCount;
    const cc = out.columnCount;
    const cols = out.columns;
    const hasCore = typeof rc === 'number' && typeof cc === 'number' && Array.isArray(cols);
    const profileMismatch =
      profile &&
      hasCore &&
      (rc !== profile.rowCount || cc !== profile.columnCount);

    if (!hasCore) {
      records.push(
        buildRecord({
          prefix: 'prof_missing',
          category: 'dataset',
          status: 'unverified',
          severity: 'warning',
          description: 'profile_dataset output missing required schema fields',
          evidence: `keys=${Object.keys(out).join(',')}`,
          explanation: 'profile_dataset did not include rowCount, columnCount, and columns.',
          toolName: 'profile_dataset',
        }),
      );
    } else if (profileMismatch) {
      records.push(
        buildRecord({
          prefix: 'prof_mismatch',
          category: 'dataset',
          status: 'contradicted',
          severity: 'error',
          description: 'profile_dataset counts conflict with dataset profile',
          evidence: `tool=(${rc} rows, ${cc} cols), profile=(${profile!.rowCount} rows, ${profile!.columnCount} cols)`,
          expectedValue: `${profile!.rowCount}x${profile!.columnCount}`,
          observedValue: `${rc}x${cc}`,
          explanation: 'Reported row/column counts in profile_dataset differ from active dataset profile.',
          toolName: 'profile_dataset',
        }),
      );
    } else {
      records.push(
        buildRecord({
          prefix: 'prof_ok',
          category: 'dataset',
          status: 'verified',
          severity: 'info',
          description: `Verified dataset profile (${rc} rows × ${cc} columns)`,
          evidence: `rowCount=${rc}, columnCount=${cc}, missingPercent=${String(out.missingPercent ?? 'n/a')}%`,
          explanation: 'Dataset profiling output matches schema and includes valid column metadata.',
          toolName: 'profile_dataset',
        }),
      );
    }
  }

  if (qualityArt?.outputJson) {
    const out = qualityArt.outputJson;
    const totalIssues = out.totalIssuesFound;
    const filtered = out.filteredIssues;
    const sevFilter =
      typeof qualityArt.args.severity_filter === 'string' ? qualityArt.args.severity_filter : 'all';

    if (typeof totalIssues !== 'number' || !Array.isArray(filtered)) {
      records.push(
        buildRecord({
          prefix: 'qual_missing',
          category: 'evidence',
          status: 'unverified',
          severity: 'warning',
          description: 'inspect_data_quality missing required issue counts',
          evidence: `keys=${Object.keys(out).join(',')}`,
          explanation: 'Quality audit lacked totalIssuesFound or filteredIssues array.',
          toolName: 'inspect_data_quality',
        }),
      );
    } else {
      const invalidFilterItem = filtered.find((item) => {
        if (!isPlainObject(item) || typeof item.severity !== 'string') return false;
        if (sevFilter === 'high') return item.severity !== 'high';
        if (sevFilter === 'medium') return item.severity !== 'high' && item.severity !== 'medium';
        return false;
      });
      if (invalidFilterItem) {
        records.push(
          buildRecord({
            prefix: 'qual_sev',
            category: 'evidence',
            status: 'contradicted',
            severity: 'error',
            description: 'Quality issues contradict requested severity filter',
            evidence: `severity_filter=${sevFilter}`,
            explanation: 'Returned quality issues included severities outside the requested filter.',
            toolName: 'inspect_data_quality',
          }),
        );
      } else if (totalIssues > 0 && filtered.length === 0) {
        records.push(
          buildRecord({
            prefix: 'qual_hidden',
            category: 'evidence',
            status: 'partially_verified',
            severity: 'warning',
            description: `Severity filter (${sevFilter}) returned 0 of ${totalIssues} issues`,
            evidence: `totalIssuesFound=${totalIssues}, filteredIssues=0`,
            explanation:
              'Quality issues exist in the dataset even though the requested severity filter returned an empty list.',
            toolName: 'inspect_data_quality',
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'qual_ok',
            category: 'evidence',
            status: 'verified',
            severity: 'info',
            description:
              totalIssues === 0
                ? 'Verified quality audit: 0 data-quality issues found'
                : `Verified quality audit (${filtered.length}/${totalIssues} issues inspected)`,
            evidence: `totalIssuesFound=${totalIssues}, filteredIssues=${filtered.length}, duplicates=${String(out.duplicateRowCount ?? 0)}`,
            explanation:
              totalIssues === 0
                ? 'Quality audit ran successfully and confirmed a clean dataset with zero flagged issues.'
                : 'Quality issue counts and severity metadata are consistent.',
            toolName: 'inspect_data_quality',
          }),
        );
      }
    }
  }

  if (cleaningArt?.outputJson) {
    const out = cleaningArt.outputJson;
    const proposals = out.proposals;
    if (!Array.isArray(proposals)) {
      records.push(
        buildRecord({
          prefix: 'clean_missing',
          category: 'evidence',
          status: 'unverified',
          severity: 'warning',
          description: 'propose_cleaning output missing proposals array',
          evidence: `keys=${Object.keys(out).join(',')}`,
          explanation: 'Cleaning proposal output lacked the required proposals array.',
          toolName: 'propose_cleaning',
        }),
      );
    } else {
      const unknownCols = proposals
        .filter((p): p is Record<string, unknown> => isPlainObject(p))
        .map((p) => (typeof p.column === 'string' ? p.column.trim() : ''))
        .filter(
          (col) =>
            col &&
            col !== 'Dataset' &&
            schemaLookup.exact.size > 0 &&
            !schemaLookup.lowerToCanonical.has(col.toLowerCase()),
        );

      if (unknownCols.length > 0) {
        records.push(
          buildRecord({
            prefix: 'clean_cols',
            category: 'dataset',
            status: 'contradicted',
            severity: 'error',
            description: 'Cleaning proposal referenced unknown column(s)',
            evidence: `unknown=${unknownCols.join(', ')}`,
            explanation: `Cleaning proposals cited columns absent from dataset schema: ${unknownCols.join(', ')}.`,
            toolName: 'propose_cleaning',
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'clean_ok',
            category: 'evidence',
            status: 'verified',
            severity: 'info',
            description:
              proposals.length === 0
                ? 'Verified cleaning preview: no cleaning proposals needed'
                : `Verified ${proposals.length} read-only SQL cleaning proposal(s)`,
            evidence: `proposals=${proposals.length}, rawDatasetModified=${String(out.rawDatasetModified ?? false)}`,
            explanation:
              'Cleaning proposals match existing columns and leave raw_dataset unmodified.',
            toolName: 'propose_cleaning',
          }),
        );
      }
    }
  }

  let validChartAvailable = false;
  let chartIsEmpty = false;
  if (chartArt) {
    const chartCheck = validateChartArtifact(chartArt, schemaLookup);
    records.push(...chartCheck.records);
    validChartAvailable = chartCheck.validChart;
    chartIsEmpty = chartCheck.isEmpty;
  }

  let validMlAvailable = false;
  if (mlArt) {
    const mlCheck = validateMlArtifact(mlArt, schemaLookup);
    records.push(...mlCheck.records);
    validMlAvailable = mlCheck.hasValidMetrics;
  }

  // ---------------- 2. Numeric & Claim Checks in Final Response ----------------
  const verifiedNumberValues = new Set<number>();

  // 2a. Row count claims
  const expectedRowCount =
    typeof profileArt?.outputJson?.rowCount === 'number'
      ? profileArt.outputJson.rowCount
      : typeof qualityArt?.outputJson?.rowCount === 'number'
        ? qualityArt.outputJson.rowCount
        : profile?.rowCount;

  const rowMatches = Array.from(answer.matchAll(/\b(\d[\d,]*)\s+(?:total\s+|valid\s+|complete\s+)?rows?\b/gi));
  for (const m of rowMatches) {
    const prefixCtx = answer.slice(Math.max(0, (m.index ?? 0) - 24), m.index ?? 0).toLowerCase();
    // Skip training/test split row mentions when comparing dataset total row count
    if (/\b(train|test|paired|sampled|dropped|need|minimum|at least|only)\b/.test(prefixCtx)) {
      continue;
    }
    const observed = parseNumericToken(m[1]);
    if (observed === null) continue;
    // Duplicate row phrasing handled separately below
    if (/\bduplicate\s*$/.test(prefixCtx)) continue;

    if (expectedRowCount === undefined) {
      records.push(
        buildRecord({
          prefix: 'num_rows_unv',
          category: 'metric',
          status: 'unverified',
          description: 'Dataset row count claim lacks tool/profile evidence',
          observedValue: observed,
          evidence: 'No dataset profile or quality output available',
          explanation: `Final response stated ${observed} rows, which could not be verified without profiling evidence.`,
        }),
      );
    } else {
      const cmp = compareNumericValues(expectedRowCount, observed, { integerExact: true });
      if (cmp.matches) {
        verifiedNumberValues.add(observed);
        records.push(
          buildRecord({
            prefix: 'num_rows_ok',
            category: 'dataset',
            status: 'verified',
            description: `Verified row count (${observed} rows)`,
            expectedValue: expectedRowCount,
            observedValue: observed,
            evidence: `actual rowCount=${expectedRowCount}`,
            explanation: `Reported ${observed} rows matches actual dataset rowCount (${expectedRowCount}).`,
            toolName: profileArt ? 'profile_dataset' : qualityArt ? 'inspect_data_quality' : undefined,
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'num_rows_bad',
            category: 'dataset',
            status: 'contradicted',
            description: 'Reported row count contradicts actual dataset size',
            expectedValue: expectedRowCount,
            observedValue: observed,
            evidence: `actual rowCount=${expectedRowCount}, reported="${m[0]}"`,
            explanation: `Final response claimed ${observed} rows, but actual evidence shows ${expectedRowCount} rows.`,
            toolName: profileArt ? 'profile_dataset' : qualityArt ? 'inspect_data_quality' : undefined,
          }),
        );
      }
    }
  }

  // 2b. Column count claims
  const expectedColCount =
    typeof profileArt?.outputJson?.columnCount === 'number'
      ? profileArt.outputJson.columnCount
      : profile?.columnCount;
  const colCountMatches = Array.from(answer.matchAll(/\b(\d[\d,]*)\s+(?:total\s+)?columns?\b/gi));
  for (const m of colCountMatches) {
    const observed = parseNumericToken(m[1]);
    if (observed === null) continue;
    if (expectedColCount === undefined) {
      records.push(
        buildRecord({
          prefix: 'num_cols_unv',
          category: 'metric',
          status: 'unverified',
          observedValue: observed,
          description: 'Column count claim lacks schema evidence',
          evidence: 'No column profile available',
          explanation: `Final response stated ${observed} columns, which could not be verified.`,
        }),
      );
    } else {
      const cmp = compareNumericValues(expectedColCount, observed, { integerExact: true });
      if (cmp.matches) {
        verifiedNumberValues.add(observed);
        records.push(
          buildRecord({
            prefix: 'num_cols_ok',
            category: 'dataset',
            status: 'verified',
            description: `Verified column count (${observed} columns)`,
            expectedValue: expectedColCount,
            observedValue: observed,
            evidence: `actual columnCount=${expectedColCount}`,
            explanation: `Reported ${observed} columns matches actual columnCount (${expectedColCount}).`,
            toolName: profileArt ? 'profile_dataset' : undefined,
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'num_cols_bad',
            category: 'dataset',
            status: 'contradicted',
            description: 'Reported column count contradicts schema',
            expectedValue: expectedColCount,
            observedValue: observed,
            evidence: `actual columnCount=${expectedColCount}, reported="${m[0]}"`,
            explanation: `Final response claimed ${observed} columns, but schema has ${expectedColCount} columns.`,
            toolName: profileArt ? 'profile_dataset' : undefined,
          }),
        );
      }
    }
  }

  // 2c. Duplicate row count claims
  const expectedDupCount =
    typeof qualityArt?.outputJson?.duplicateRowCount === 'number'
      ? qualityArt.outputJson.duplicateRowCount
      : typeof profileArt?.outputJson?.duplicateRowCount === 'number'
        ? profileArt.outputJson.duplicateRowCount
        : profile?.duplicateRowCount;

  const dupMatches = Array.from(answer.matchAll(/\b(\d[\d,]*)\s+duplicate\s+rows?\b/gi));
  for (const m of dupMatches) {
    const observed = parseNumericToken(m[1]);
    if (observed === null) continue;
    if (expectedDupCount === undefined) {
      records.push(
        buildRecord({
          prefix: 'num_dup_unv',
          category: 'metric',
          status: 'unverified',
          observedValue: observed,
          description: 'Duplicate count claim lacks quality/profile evidence',
          evidence: 'No duplicate count recorded',
          explanation: `Claimed ${observed} duplicate rows without profiling or quality audit evidence.`,
        }),
      );
    } else {
      const cmp = compareNumericValues(expectedDupCount, observed, { integerExact: true });
      if (cmp.matches) {
        verifiedNumberValues.add(observed);
        records.push(
          buildRecord({
            prefix: 'num_dup_ok',
            category: 'metric',
            status: 'verified',
            description: `Verified duplicate count (${observed})`,
            expectedValue: expectedDupCount,
            observedValue: observed,
            evidence: `actual duplicateRowCount=${expectedDupCount}`,
            explanation: `Reported ${observed} duplicate rows matches actual count (${expectedDupCount}).`,
            toolName: qualityArt ? 'inspect_data_quality' : 'profile_dataset',
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'num_dup_bad',
            category: 'metric',
            status: 'contradicted',
            description: 'Duplicate row count contradicts evidence',
            expectedValue: expectedDupCount,
            observedValue: observed,
            evidence: `actual duplicateRowCount=${expectedDupCount}, reported="${m[0]}"`,
            explanation: `Final response stated ${observed} duplicate rows, whereas evidence shows ${expectedDupCount}.`,
            toolName: qualityArt ? 'inspect_data_quality' : 'profile_dataset',
          }),
        );
      }
    }
  }

  // 2d. Missing percentage claims
  const expectedMissingPct =
    typeof qualityArt?.outputJson?.missingPercent === 'number'
      ? qualityArt.outputJson.missingPercent
      : typeof profileArt?.outputJson?.missingPercent === 'number'
        ? profileArt.outputJson.missingPercent
        : profile
          ? Number(profile.missingPercent.toFixed(2))
          : undefined;
  const missingPctMatches = Array.from(
    answer.matchAll(/(\d+(?:\.\d+)?)\s*%\s*(?:overall\s+)?missing/gi),
  );
  for (const m of missingPctMatches) {
    const observed = parseNumericToken(m[1]);
    if (observed === null) continue;
    if (expectedMissingPct === undefined) {
      records.push(
        buildRecord({
          prefix: 'num_miss_unv',
          category: 'metric',
          status: 'unverified',
          observedValue: `${observed}%`,
          description: 'Missingness percentage lacks evidence',
          evidence: 'No profiling or missingness output present',
          explanation: `Claimed ${observed}% missing without profiling or quality audit evidence.`,
        }),
      );
    } else {
      const cmp = compareNumericValues(expectedMissingPct, observed, {
        absTolerance: 0.05,
        reportedDecimals: countDecimals(m[1]),
      });
      if (cmp.matches) {
        verifiedNumberValues.add(observed);
        records.push(
          buildRecord({
            prefix: 'num_miss_ok',
            category: 'metric',
            status: 'verified',
            description: `Verified missing rate (${observed}%)`,
            expectedValue: `${expectedMissingPct}%`,
            observedValue: `${observed}%`,
            evidence: `actual missingPercent=${expectedMissingPct}%`,
            explanation: `Reported ${observed}% missing matches actual rate (${expectedMissingPct}%).`,
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'num_miss_bad',
            category: 'metric',
            status: 'contradicted',
            description: 'Reported missing rate contradicts evidence',
            expectedValue: `${expectedMissingPct}%`,
            observedValue: `${observed}%`,
            evidence: `actual missingPercent=${expectedMissingPct}%, reported="${m[0]}"`,
            explanation: `Claimed ${observed}% missing, but actual dataset rate is ${expectedMissingPct}%.`,
          }),
        );
      }
    }
  }

  // 2e. Quality "no issues / clean" conclusion checks
  if (qualityArt?.outputJson && typeof qualityArt.outputJson.totalIssuesFound === 'number') {
    const totalIssues = qualityArt.outputJson.totalIssuesFound;
    const claimsZeroIssues =
      /\b(?:no|zero|0)\s+(?:data[- ]quality\s+)?issues?\b/i.test(answer) ||
      /\bcompletely\s+clean\b/i.test(answer);
    if (claimsZeroIssues && totalIssues > 0) {
      records.push(
        buildRecord({
          prefix: 'qual_clean_bad',
          category: 'conclusion',
          status: 'contradicted',
          description: 'Claim of zero quality issues contradicts audit output',
          expectedValue: totalIssues,
          observedValue: 0,
          evidence: `totalIssuesFound=${totalIssues}`,
          explanation: `Final response claimed no quality issues, but inspect_data_quality flagged ${totalIssues} issue(s).`,
          toolName: 'inspect_data_quality',
        }),
      );
    }
  }

  // 2f. Cleaning proposal representation check (must remain suggestions, not completed edits)
  if (cleaningArt && answer.trim().length > 0) {
    const impliesApplied =
      /\b(?:already\s+cleaned|cleaned\s+(?:the|your)\s+(?:raw\s+)?dataset|applied\s+(?:all|the)\s+cleaning|removed\s+all\s+duplicates\s+from\s+(?:the|your)\s+(?:file|dataset)|modified\s+(?:the|your)\s+raw)\b/i.test(
        answer,
      );
    if (impliesApplied) {
      records.push(
        buildRecord({
          prefix: 'clean_applied_bad',
          category: 'conclusion',
          status: 'contradicted',
          description: 'Response misrepresents cleaning suggestions as applied changes',
          evidence: `rawDatasetModified=${String(cleaningArt.outputJson?.rawDatasetModified ?? false)}`,
          explanation:
            'propose_cleaning only creates read-only SQL previews; the final response incorrectly implied the dataset or raw file was already modified.',
          toolName: 'propose_cleaning',
        }),
      );
    }
  }

  // 2g. ML metric & generalization checks
  const actualMetrics =
    validMlAvailable && mlArt?.outputJson && isPlainObject(mlArt.outputJson.metrics)
      ? (mlArt.outputJson.metrics as Record<string, unknown>)
      : null;

  const mlClaimMatchers: Array<{
    key: 'r2' | 'rmse' | 'mae' | 'accuracy' | 'f1';
    label: string;
    regex: RegExp;
    isPercentCapable?: boolean;
  }> = [
    { key: 'r2', label: 'R²', regex: /\bR(?:\^2|²|2)\s*(?:score\s*)?(?:=|is|of|:)?\s*(-?\d+(?:\.\d+)?)/gi },
    { key: 'rmse', label: 'RMSE', regex: /\bRMSE\s*(?:=|is|of|:)?\s*(\d+(?:\.\d+)?)/gi },
    { key: 'mae', label: 'MAE', regex: /\bMAE\s*(?:=|is|of|:)?\s*(\d+(?:\.\d+)?)/gi },
    {
      key: 'accuracy',
      label: 'Accuracy',
      regex: /\baccuracy\s*(?:=|is|of|:)?\s*(\d+(?:\.\d+)?)\s*(%)?/gi,
      isPercentCapable: true,
    },
    {
      key: 'f1',
      label: 'F1',
      regex: /\bF1(?:\s+score)?\s*(?:=|is|of|:)?\s*(\d+(?:\.\d+)?)/gi,
    },
  ];

  let sawMlPerformanceClaim = false;
  for (const matcher of mlClaimMatchers) {
    const matches = Array.from(answer.matchAll(matcher.regex));
    for (const m of matches) {
      sawMlPerformanceClaim = true;
      const rawNum = m[1];
      const observedRaw = parseNumericToken(rawNum);
      if (observedRaw === null) continue;
      const hasPctUnit = Boolean(m[2] && m[2].includes('%'));

      if (!actualMetrics || typeof actualMetrics[matcher.key] !== 'number') {
        records.push(
          buildRecord({
            prefix: `ml_${matcher.key}_missing`,
            category: 'model',
            status: 'contradicted',
            description: `${matcher.label} performance claim lacks valid ML evaluation metrics`,
            observedValue: hasPctUnit ? `${observedRaw}%` : observedRaw,
            evidence: mlArt
              ? `train_ml_model failed or lacked ${matcher.key}`
              : 'train_ml_model was not executed',
            explanation: `Final response cited ${matcher.label}=${hasPctUnit ? `${observedRaw}%` : observedRaw}, but no valid evaluation metric exists for it.`,
            toolName: 'train_ml_model',
          }),
        );
        continue;
      }

      const rawActual = actualMetrics[matcher.key] as number;
      let expected = rawActual;
      let observed = observedRaw;
      let unitTag = '';

      if (matcher.isPercentCapable) {
        if (hasPctUnit) {
          expected = rawActual * 100;
          unitTag = '%';
        } else if (observed > 1) {
          expected = rawActual * 100;
          unitTag = '% (implied)';
        }
      }

      const cmp = compareNumericValues(expected, observed, {
        absTolerance: hasPctUnit ? 0.15 : 0.005,
        relTolerance: 0.005,
        reportedDecimals: countDecimals(rawNum),
      });

      if (cmp.matches) {
        verifiedNumberValues.add(observedRaw);
        records.push(
          buildRecord({
            prefix: `ml_${matcher.key}_ok`,
            category: 'model',
            status: 'verified',
            description: `Verified ${matcher.label} metric (${observed}${unitTag})`,
            expectedValue: Number(expected.toFixed(4)),
            observedValue: observed,
            evidence: `actual ${matcher.key}=${rawActual.toFixed(4)}`,
            explanation: `Reported ${matcher.label} matches held-out test metric within tolerance (±${cmp.toleranceUsed}).`,
            toolName: 'train_ml_model',
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: `ml_${matcher.key}_bad`,
            category: 'model',
            status: 'contradicted',
            description: `Reported ${matcher.label} contradicts ML evaluation output`,
            expectedValue: Number(expected.toFixed(4)),
            observedValue: observed,
            evidence: `actual ${matcher.key}=${expected.toFixed(4)}, reported="${m[0]}"`,
            explanation: `Final response reported ${matcher.label}=${observed}${unitTag}, whereas model evaluation recorded ${expected.toFixed(4)}.`,
            toolName: 'train_ml_model',
          }),
        );
      }
    }
  }

  // Check training vs unseen real-world generalization distinction when ML claims appear
  if (sawMlPerformanceClaim && validMlAvailable) {
    const overclaimsRealWorld =
      /\b(?:guaranteed|proven)\s+(?:to\s+generalize|on\s+all\s+unseen\s+real[- ]world)\b/i.test(
        answer,
      ) ||
      /\b100%\s+(?:accurate|generalizable)\s+(?:in\s+production|on\s+unseen\s+real[- ]world)\b/i.test(
        answer,
      );
    const notesSplitScope =
      /\b(?:held[- ]out|test\s+split|80\/20|validation\s+split|split\s+on\s+this\s+dataset|unseen\s+real[- ]world|generaliz)/i.test(
        answer,
      );

    if (overclaimsRealWorld) {
      records.push(
        buildRecord({
          prefix: 'ml_gen_bad',
          category: 'conclusion',
          status: 'contradicted',
          description: 'Overstates split evaluation as guaranteed real-world generalization',
          evidence: `trainRows=${String(mlArt?.outputJson?.trainRowCount ?? 'n/a')}, testRows=${String(mlArt?.outputJson?.testRowCount ?? 'n/a')}`,
          explanation:
            'Held-out 80/20 split metrics do not prove guaranteed real-world generalization on future unseen datasets.',
          toolName: 'train_ml_model',
        }),
      );
    } else if (!notesSplitScope) {
      records.push(
        buildRecord({
          prefix: 'ml_gen_caveat',
          category: 'conclusion',
          status: 'partially_verified',
          severity: 'warning',
          description: 'Performance claim omits train/test vs unseen real-world scope',
          evidence: `testRowCount=${String(mlArt?.outputJson?.testRowCount ?? 'n/a')}`,
          explanation:
            'Reported model metrics reflect the dataset train/test split and may differ on unseen real-world data.',
          toolName: 'train_ml_model',
        }),
      );
    }
  }

  // 2h. Chart axis & Pearson correlation (r) claims
  const pearsonMatches = Array.from(
    answer.matchAll(/\b(?:pearson\s+)?r\s*(?:=|is|of|:)?\s*(-?\d+(?:\.\d+)?)/gi),
  );
  for (const m of pearsonMatches) {
    const rawNum = m[1];
    const observed = parseNumericToken(rawNum);
    if (observed === null) continue;

    // Collect candidate r values from chart output or dataset profile correlations
    const candidateRs: number[] = [];
    if (typeof chartArt?.outputJson?.pearsonR === 'number') {
      candidateRs.push(chartArt.outputJson.pearsonR);
    }
    if (Array.isArray(chartArt?.outputJson?.topCorrelations)) {
      for (const pair of chartArt!.outputJson!.topCorrelations) {
        if (isPlainObject(pair) && typeof pair.r === 'number') {
          candidateRs.push(pair.r);
        }
      }
    }
    if (profile?.topCorrelations) {
      for (const pair of profile.topCorrelations) {
        candidateRs.push(pair.r);
      }
    }

    if (candidateRs.length === 0) {
      records.push(
        buildRecord({
          prefix: 'chart_r_unv',
          category: 'chart',
          status: 'unverified',
          observedValue: observed,
          description: 'Correlation r claim lacks chart or correlation evidence',
          evidence: 'No correlation or scatter tool output available',
          explanation: `Reported r=${observed}, which could not be verified from executed chart/correlation outputs.`,
          toolName: 'run_eda_and_chart',
        }),
      );
    } else {
      const matched = candidateRs.find(
        (exp) =>
          compareNumericValues(exp, observed, {
            absTolerance: 0.005,
            reportedDecimals: countDecimals(rawNum),
          }).matches,
      );
      if (matched !== undefined) {
        verifiedNumberValues.add(observed);
        records.push(
          buildRecord({
            prefix: 'chart_r_ok',
            category: 'chart',
            status: 'verified',
            description: `Verified Pearson correlation (r = ${observed})`,
            expectedValue: matched,
            observedValue: observed,
            evidence: `matched r=${matched}`,
            explanation: `Reported correlation r=${observed} matches computed correlation (${matched}).`,
            toolName: 'run_eda_and_chart',
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'chart_r_bad',
            category: 'chart',
            status: 'contradicted',
            description: 'Reported correlation contradicts computed evidence',
            expectedValue: candidateRs[0],
            observedValue: observed,
            evidence: `computed r values=[${candidateRs.slice(0, 4).join(', ')}], reported r=${observed}`,
            explanation: `Final response cited r=${observed}, which conflicts with computed correlations (${candidateRs[0]}).`,
            toolName: 'run_eda_and_chart',
          }),
        );
      }
    }
  }

  // Check if response makes visual chart conclusions when chart is empty or never ran
  const mentionsChartTrend =
    /\b(?:scatter\s+plot|histogram|bar\s+chart)\s+(?:shows|reveals|demonstrates|confirms)\b/i.test(
      answer,
    );
  const disclosesInsufficient =
    /\b(?:empty|insufficient|no\s+paired|zero\s+paired|could\s+not\s+plot|no\s+chart|failed)\b/i.test(
      answer,
    );

  if (mentionsChartTrend && (!validChartAvailable || (chartIsEmpty && !disclosesInsufficient))) {
    records.push(
      buildRecord({
        prefix: 'chart_concl_unv',
        category: 'chart',
        status: chartArt?.failed ? 'contradicted' : 'unverified',
        description: chartIsEmpty
          ? 'Chart conclusion omits empty/insufficient data disclosure'
          : 'Chart conclusion lacks valid executed chart output',
        evidence: chartArt
          ? `chartFailed=${chartArt.failed}, isEmpty=${chartIsEmpty}`
          : 'run_eda_and_chart was not executed',
        explanation: chartIsEmpty
          ? 'Chart returned empty or zero paired data, yet the final response described visual findings without disclosing insufficient data.'
          : 'Final response drew conclusions from a chart that did not succeed.',
        toolName: 'run_eda_and_chart',
      }),
    );
  }

  // Check directional correlation conclusion vs actual scatter pearsonR
  if (
    validChartAvailable &&
    typeof chartArt?.outputJson?.pearsonR === 'number' &&
    chartArt.outputJson.chartType === 'scatter'
  ) {
    const r = chartArt.outputJson.pearsonR;
    const claimsPositive = /\bstrong\s+positive\s+correlation\b/i.test(answer);
    const claimsNegative = /\bstrong\s+negative\s+correlation\b/i.test(answer);
    if ((claimsPositive && r < 0.2) || (claimsNegative && r > -0.2)) {
      records.push(
        buildRecord({
          prefix: 'chart_dir_bad',
          category: 'conclusion',
          status: 'contradicted',
          description: 'Correlation direction contradicts scatter Pearson r',
          expectedValue: r,
          observedValue: claimsPositive ? 'strong positive' : 'strong negative',
          evidence: `actual pearsonR=${r}`,
          explanation: `Final response claimed a ${claimsPositive ? 'strong positive' : 'strong negative'} correlation, but actual r = ${r}.`,
          toolName: 'run_eda_and_chart',
        }),
      );
    }
  }

  // 2i. Column reference checks (explicit column/target/predict/backticked column names)
  if (schemaLookup.exact.size > 0 && answer.trim().length > 0) {
    const candidateCols = new Set<string>();
    const colPhrasePatterns = [
      /\bcolumn\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi,
      /\btarget\s+(?:column\s+)?[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi,
      /\bplot(?:ted|ting)?\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+(?:vs\.?|against)\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi,
    ];
    for (const pattern of colPhrasePatterns) {
      for (const m of answer.matchAll(pattern)) {
        if (m[1]) candidateCols.add(m[1]);
        if (m[2]) candidateCols.add(m[2]);
      }
    }

    const ignoredTokens = new Set([
      'name',
      'names',
      'value',
      'values',
      'type',
      'count',
      'null',
      'missing',
      'unknown',
      'dataset',
      'active_dataset',
      'raw_dataset',
      'is',
      'are',
      'the',
      'that',
      'which',
    ]);

    for (const colRef of candidateCols) {
      const lower = colRef.toLowerCase();
      if (ignoredTokens.has(lower)) continue;
      if (schemaLookup.lowerToCanonical.has(lower)) {
        records.push(
          buildRecord({
            prefix: 'col_ok',
            category: 'dataset',
            status: 'verified',
            description: `Verified column reference "${colRef}"`,
            evidence: `exists in schema (${schemaLookup.exact.size} columns)`,
            explanation: `Referenced column "${colRef}" exists in the dataset schema.`,
          }),
        );
      } else {
        records.push(
          buildRecord({
            prefix: 'col_bad',
            category: 'dataset',
            status: 'contradicted',
            description: `Referenced unknown column "${colRef}"`,
            observedValue: colRef,
            evidence: `schema columns: ${Array.from(schemaLookup.exact).slice(0, 12).join(', ')}`,
            explanation: `Final response referenced column "${colRef}", which does not exist in the dataset schema.`,
          }),
        );
      }
    }
  }

  // 2j. Unsupported numeric percentage/metric claims not matched against any evidence
  const unmatchedPctMatches = Array.from(
    answer.matchAll(/\b(?:is|was|reached|at|of)\s+(\d+(?:\.\d+)?)\s*%/gi),
  );
  for (const m of unmatchedPctMatches) {
    const val = parseNumericToken(m[1]);
    if (val === null) continue;
    // Allow 80/20 split descriptions and already-checked values
    if (val === 80 || val === 20 || verifiedNumberValues.has(val)) continue;
    // Avoid flagging if any record already caught this value
    const alreadyChecked = records.some(
      (r) =>
        r.observedValue === val ||
        r.observedValue === `${val}%` ||
        r.expectedValue === val,
    );
    if (!alreadyChecked) {
      records.push(
        buildRecord({
          prefix: 'num_unmatched',
          category: 'metric',
          status: 'unverified',
          observedValue: `${val}%`,
          description: `Unsupported percentage claim (${val}%)`,
          evidence: 'No matching percentage found in executed tool outputs',
          explanation: `Claimed "${m[0]}" could not be matched to any verified tool output metric.`,
        }),
      );
    }
  }

  // Cap total records for UI/serialization cleanliness while keeping errors/warnings first
  const sortedRecords = [...records].sort((a, b) => {
    const rank = (s: VerificationStatus) =>
      s === 'contradicted' ? 0 : s === 'unverified' ? 1 : s === 'partially_verified' ? 2 : 3;
    return rank(a.status) - rank(b.status);
  });
  const boundedRecords = sortedRecords.slice(0, MAX_VERIFICATION_RECORDS);

  const verifiedCount = boundedRecords.filter((r) => r.status === 'verified').length;
  const partiallyVerifiedCount = boundedRecords.filter(
    (r) => r.status === 'partially_verified',
  ).length;
  const unverifiedCount = boundedRecords.filter((r) => r.status === 'unverified').length;
  const contradictedCount = boundedRecords.filter((r) => r.status === 'contradicted').length;

  const hasFailedArtifact = artifacts.some((a) => a.failed) || Boolean(input.hadToolErrors);

  let overallStatus: VerificationStatus;
  if (contradictedCount > 0) {
    overallStatus = 'contradicted';
  } else if (verifiedCount === 0 && partiallyVerifiedCount === 0) {
    overallStatus = 'unverified';
  } else if (unverifiedCount > 0 || partiallyVerifiedCount > 0 || hasFailedArtifact) {
    overallStatus = 'partially_verified';
  } else {
    overallStatus = 'verified';
  }

  for (const r of boundedRecords) {
    if (r.status === 'contradicted' || r.status === 'unverified') {
      warnings.push(r.explanation);
    }
  }

  return {
    overallStatus,
    verifiedCount,
    partiallyVerifiedCount,
    unverifiedCount,
    contradictedCount,
    records: boundedRecords,
    warnings: Array.from(new Set(warnings)).slice(0, 8),
    limitationNote: VERIFICATION_LIMITATION_NOTE,
    verifiedAt: new Date().toISOString(),
  };
}
