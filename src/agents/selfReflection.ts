import type { DatasetProfile } from '../types';
import {
  ALLOWED_AGENT_TOOLS,
  MAX_ADAPTIVE_STEPS,
  MAX_STEP_TEXT_LENGTH,
  detectToolResultFailure,
  findMatchingPendingStep,
  isValidAgentToolName,
  type AgentPlan,
  type AgentToolName,
} from './agentPlan';
import {
  buildToolCallSignature,
  validateOrchestrationDecision,
  type ToolExecutionRecord,
} from './dynamicOrchestrator';

export type ReflectionSeverity = 'info' | 'warning' | 'error';

export type ReflectionCategory =
  | 'success'
  | 'incomplete'
  | 'tool_failure'
  | 'insufficient_evidence'
  | 'duplicate_result'
  | 'recovery_needed';

export type RecoveryAction =
  | 'retry'
  | 'alternate_tool'
  | 'adapt_plan'
  | 'finish'
  | 'stop';

export interface ReflectionRecord {
  id: string;
  toolName: AgentToolName | 'unknown';
  argsSignature: string;
  round: number;
  severity: ReflectionSeverity;
  category: ReflectionCategory;
  explanation: string;
  evidence: string;
  recoveryRecommended: boolean;
  recoverable: boolean;
  retryable: boolean;
  suggestedNextTool?: AgentToolName;
  suggestedArguments?: Record<string, unknown>;
  recoveryAction?: RecoveryAction;
  recoveryReason?: string;
  recoveryOutcome?: 'succeeded' | 'failed' | 'stopped' | 'skipped';
  createdAt: string;
}

export interface RecoveryDecision {
  action: RecoveryAction;
  reason: string;
  toolName?: AgentToolName;
  arguments?: Record<string, unknown>;
  targetStepId?: string;
  adaptive?: boolean;
  sourceReflectionId: string;
  createdAt: string;
}

export interface ReflectionEvaluationInput {
  toolName: string;
  args?: Record<string, unknown>;
  argsSignature?: string;
  round: number;
  outputJson: unknown;
  executedHistory: readonly ToolExecutionRecord[];
  thrownError?: string;
  inlineChartPresent?: boolean;
  inlineMlPresent?: boolean;
  outcomeSummary?: string;
}

export interface RecoveryValidationContext {
  schemaColumns: readonly string[];
  profile?: DatasetProfile;
  plan?: AgentPlan;
  executedHistory: readonly ToolExecutionRecord[];
  reflectionHistory: readonly ReflectionRecord[];
  retryCounts: ReadonlyMap<string, number> | Record<string, number>;
  recoveryDecisionsUsed: number;
  totalCallsExecuted: number;
  maxTotalToolCalls: number;
  maxAdaptiveSteps?: number;
  maxRetriesPerSignature?: number;
  maxRecoveryDecisions?: number;
  round?: number;
}

export interface RecoveryValidationResult {
  valid: boolean;
  decision?: RecoveryDecision;
  error?: string;
  warnings: string[];
}

export const DEFAULT_MAX_RETRIES_PER_SIGNATURE = 1;
export const DEFAULT_MAX_RECOVERY_DECISIONS = 4;
export const MAX_REFLECTION_HISTORY = 16;
export const MAX_REFLECTION_TEXT_LENGTH = 260;
export const MAX_REFLECTION_EVIDENCE_LENGTH = 260;

const VALID_RECOVERY_ACTIONS = new Set<string>([
  'retry',
  'alternate_tool',
  'adapt_plan',
  'finish',
  'stop',
]);

const NON_RETRYABLE_ERROR_PATTERNS = [
  /does not exist/i,
  /invalid tool/i,
  /not in agent_tools/i,
  /invalid argument/i,
  /invalid model_kind/i,
  /invalid chart_type/i,
  /invalid severity_filter/i,
  /must be a/i,
  /expected boolean/i,
  /at least \d+ (valid )?rows/i,
  /minimum \d+ required/i,
  /no separate numeric feature/i,
  /no numeric feature/i,
  /only one unique/i,
  /single class/i,
  /constant column/i,
  /unknown tool/i,
  /cannot train/i,
  /redundant tool call/i,
  /preferred step/i,
  /adaptive step limit/i,
  /missing required/i,
  /empty target/i,
];

const TRANSIENT_ERROR_PATTERNS = [
  /timeout/i,
  /timed out/i,
  /temporary/i,
  /transient/i,
  /network/i,
  /worker/i,
  /econnreset/i,
  /503/,
  /502/,
  /504/,
  /429/,
  /rate limit/i,
  /unavailable/i,
  /aborted/i,
  /interrupted/i,
  /unexpected/i,
  /retry/i,
];

let reflectionCounter = 0;

function generateReflectionId(round: number, toolName: string): string {
  reflectionCounter += 1;
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 24) || 'tool';
  return `refl_r${round}_${safeTool}_${reflectionCounter}`;
}

function truncate(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getRetryCount(
  retryCounts: ReadonlyMap<string, number> | Record<string, number>,
  signature: string,
): number {
  if (retryCounts instanceof Map) {
    return retryCounts.get(signature) ?? 0;
  }
  const val = (retryCounts as Record<string, number>)[signature];
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
}

/**
 * Classifies whether a failure message represents a potentially transient/recoverable
 * error versus a deterministic validation or data-feasibility error.
 */
export function isRetryableFailure(errorMessage: string): boolean {
  const msg = errorMessage.trim();
  if (!msg) return false;
  if (NON_RETRYABLE_ERROR_PATTERNS.some((re) => re.test(msg))) {
    return false;
  }
  return TRANSIENT_ERROR_PATTERNS.some((re) => re.test(msg));
}

function formatArgsEvidence(args?: Record<string, unknown>): string {
  if (!args || !isPlainObject(args)) return 'default';
  const parts = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`);
  return truncate(parts.length > 0 ? parts.join(', ') : 'default', 120);
}

function countPriorFailedCalls(
  history: readonly ToolExecutionRecord[],
  signature: string,
): number {
  return history.filter((rec) => rec.argsSignature === signature && rec.failed).length;
}

function findPriorSuccessfulCall(
  history: readonly ToolExecutionRecord[],
  signature: string,
): ToolExecutionRecord | undefined {
  return history.find((rec) => rec.argsSignature === signature && !rec.failed);
}

function pickAlternateDiagnosticTool(
  failedTool: AgentToolName,
  executedHistory: readonly ToolExecutionRecord[],
): { toolName: AgentToolName; arguments: Record<string, unknown>; reason: string } | null {
  const succeededTools = new Set(
    executedHistory.filter((h) => !h.failed).map((h) => h.toolName),
  );

  if (failedTool === 'train_ml_model') {
    if (!succeededTools.has('inspect_data_quality')) {
      return {
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Inspect data quality to diagnose why model training could not proceed.',
      };
    }
    if (!succeededTools.has('run_eda_and_chart')) {
      return {
        toolName: 'run_eda_and_chart',
        arguments: { chart_type: 'missingness' },
        reason: 'Plot missingness to surface data gaps preventing modeling.',
      };
    }
    return null;
  }

  if (failedTool === 'run_eda_and_chart') {
    if (!succeededTools.has('inspect_data_quality')) {
      return {
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Audit data quality when chart generation lacked usable paired data.',
      };
    }
    if (!succeededTools.has('profile_dataset')) {
      return {
        toolName: 'profile_dataset',
        arguments: {},
        reason: 'Re-check dataset schema and column types.',
      };
    }
    return null;
  }

  if (failedTool === 'propose_cleaning') {
    if (!succeededTools.has('inspect_data_quality')) {
      return {
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Run a quality audit before proposing cleaning steps.',
      };
    }
    return null;
  }

  if (failedTool === 'inspect_data_quality' && !succeededTools.has('profile_dataset')) {
    return {
      toolName: 'profile_dataset',
      arguments: {},
      reason: 'Fall back to dataset profiling to inspect schema and missingness.',
    };
  }

  return null;
}

/**
 * Deterministic self-reflection evaluator grounded strictly in actual tool execution
 * records and returned tool outputs.
 */
export function evaluateToolReflection(
  input: ReflectionEvaluationInput,
): ReflectionRecord {
  const createdAt = new Date().toISOString();
  const rawTool = typeof input.toolName === 'string' ? input.toolName.trim() : '';
  const validTool = isValidAgentToolName(rawTool);
  const toolName: AgentToolName | 'unknown' = validTool ? rawTool : 'unknown';
  const argsSignature =
    input.argsSignature ?? buildToolCallSignature(rawTool || 'unknown', input.args);
  const priorFailedCount = countPriorFailedCalls(input.executedHistory, argsSignature);
  const priorSuccess = findPriorSuccessfulCall(input.executedHistory, argsSignature);

  const base = {
    id: generateReflectionId(input.round, rawTool || 'unknown'),
    toolName,
    argsSignature,
    round: input.round,
    createdAt,
  };

  // 1. Non-allowlisted / unknown tool
  if (!validTool) {
    return {
      ...base,
      severity: 'error',
      category: 'tool_failure',
      explanation: truncate(
        `Rejected unknown tool "${rawTool || '(empty)'}" because it is outside the allowlist.`,
        MAX_REFLECTION_TEXT_LENGTH,
      ),
      evidence: truncate(
        `Allowed tools: ${ALLOWED_AGENT_TOOLS.join(', ')}.`,
        MAX_REFLECTION_EVIDENCE_LENGTH,
      ),
      recoveryRecommended: true,
      recoverable: true,
      retryable: false,
    };
  }

  // 2. Thrown execution exception
  if (typeof input.thrownError === 'string' && input.thrownError.trim().length > 0) {
    const errText = input.thrownError.trim();
    const retryable = isRetryableFailure(errText) && priorFailedCount === 0;
    const isRepeatedFailure = priorFailedCount > 0;
    const alt = !retryable ? pickAlternateDiagnosticTool(rawTool, input.executedHistory) : null;

    return {
      ...base,
      severity: 'error',
      category: isRepeatedFailure ? 'duplicate_result' : 'tool_failure',
      explanation: truncate(
        isRepeatedFailure
          ? `${toolName} failed again with the same arguments (${formatArgsEvidence(input.args)}); stopping repeated attempts.`
          : `${toolName} threw an error during execution: ${errText}`,
        MAX_REFLECTION_TEXT_LENGTH,
      ),
      evidence: truncate(errText, MAX_REFLECTION_EVIDENCE_LENGTH),
      recoveryRecommended: true,
      recoverable: retryable || Boolean(alt),
      retryable,
      ...(alt ? { suggestedNextTool: alt.toolName, suggestedArguments: alt.arguments } : {}),
    };
  }

  // 3. Malformed / missing tool output object
  if (!isPlainObject(input.outputJson)) {
    return {
      ...base,
      severity: 'error',
      category: 'incomplete',
      explanation: truncate(
        `${toolName} returned a malformed or missing output object (expected JSON object).`,
        MAX_REFLECTION_TEXT_LENGTH,
      ),
      evidence: truncate(
        `Received output type: ${input.outputJson === null ? 'null' : Array.isArray(input.outputJson) ? 'array' : typeof input.outputJson}.`,
        MAX_REFLECTION_EVIDENCE_LENGTH,
      ),
      recoveryRecommended: true,
      recoverable: priorFailedCount === 0,
      retryable: priorFailedCount === 0,
    };
  }

  const out = input.outputJson;

  // 4. Explicit tool failure reported in output JSON
  const failure = detectToolResultFailure(out);
  if (failure.failed) {
    const errText = failure.error ?? 'Tool reported failure.';
    const isRepeatedFailure = priorFailedCount > 0;
    const retryable = isRetryableFailure(errText) && !isRepeatedFailure;
    const alt = !retryable ? pickAlternateDiagnosticTool(rawTool, input.executedHistory) : null;

    return {
      ...base,
      severity: 'error',
      category: isRepeatedFailure ? 'duplicate_result' : 'tool_failure',
      explanation: truncate(
        isRepeatedFailure
          ? `${toolName} repeated an identical failed call (${formatArgsEvidence(input.args)}).`
          : retryable
            ? `${toolName} reported a potentially recoverable failure: ${errText}`
            : `${toolName} failed with a non-retryable issue: ${errText}`,
        MAX_REFLECTION_TEXT_LENGTH,
      ),
      evidence: truncate(errText, MAX_REFLECTION_EVIDENCE_LENGTH),
      recoveryRecommended: true,
      recoverable: retryable || Boolean(alt),
      retryable,
      ...(alt ? { suggestedNextTool: alt.toolName, suggestedArguments: alt.arguments } : {}),
    };
  }

  // 5. Duplicate identical successful call already present in execution history
  if (priorSuccess) {
    return {
      ...base,
      severity: 'warning',
      category: 'duplicate_result',
      explanation: truncate(
        `${toolName} already succeeded in round ${priorSuccess.round} with identical arguments (${formatArgsEvidence(input.args)}).`,
        MAX_REFLECTION_TEXT_LENGTH,
      ),
      evidence: truncate(
        input.outcomeSummary ?? priorSuccess.outcomeSummary,
        MAX_REFLECTION_EVIDENCE_LENGTH,
      ),
      recoveryRecommended: false,
      recoverable: false,
      retryable: false,
    };
  }

  // 6. Tool-specific structural checks (optional fields and legitimate empty arrays do NOT fail)
  if (toolName === 'profile_dataset') {
    const rowCount = out.rowCount;
    const columnCount = out.columnCount;
    const columns = out.columns;

    if (
      typeof rowCount !== 'number' ||
      typeof columnCount !== 'number' ||
      !Array.isArray(columns)
    ) {
      return {
        ...base,
        severity: 'error',
        category: 'incomplete',
        explanation: 'profile_dataset output is missing required schema fields (rowCount, columnCount, or columns).',
        evidence: truncate(`Keys present: ${Object.keys(out).join(', ') || '(none)'}.`, MAX_REFLECTION_EVIDENCE_LENGTH),
        recoveryRecommended: true,
        recoverable: priorFailedCount === 0,
        retryable: priorFailedCount === 0,
      };
    }

    if (rowCount === 0 || columns.length === 0) {
      return {
        ...base,
        severity: 'warning',
        category: 'incomplete',
        explanation: `profile_dataset found an empty dataset view (${rowCount} rows, ${columns.length} columns).`,
        evidence: `rowCount=${rowCount}, columnCount=${columnCount}, columns=${columns.length}.`,
        recoveryRecommended: true,
        recoverable: false,
        retryable: false,
      };
    }

    const missingPct = typeof out.missingPercent === 'number' ? out.missingPercent : 0;
    const dupCount = typeof out.duplicateRowCount === 'number' ? out.duplicateRowCount : 0;
    const hasQualityCues = missingPct > 0 || dupCount > 0;

    return {
      ...base,
      severity: 'info',
      category: 'success',
      explanation: hasQualityCues
        ? `profile_dataset succeeded and observed data-quality signals (${missingPct.toFixed(1)}% missing, ${dupCount} duplicate${dupCount === 1 ? '' : 's'}); inspecting data quality next is useful.`
        : 'profile_dataset succeeded with complete schema metrics.',
      evidence: truncate(
        `rowCount=${rowCount}, columnCount=${columnCount}, missingPercent=${missingPct.toFixed(2)}%, duplicateRowCount=${dupCount}.`,
        MAX_REFLECTION_EVIDENCE_LENGTH,
      ),
      recoveryRecommended: false,
      recoverable: false,
      retryable: false,
      ...(hasQualityCues
        ? {
            suggestedNextTool: 'inspect_data_quality' as const,
            suggestedArguments: { severity_filter: 'all' },
          }
        : {}),
    };
  }

  if (toolName === 'inspect_data_quality') {
    const totalIssues = out.totalIssuesFound;
    const filteredIssues = out.filteredIssues;
    const rowCount = out.rowCount;

    if (
      typeof rowCount !== 'number' ||
      typeof totalIssues !== 'number' ||
      !Array.isArray(filteredIssues)
    ) {
      return {
        ...base,
        severity: 'error',
        category: 'incomplete',
        explanation: 'inspect_data_quality output is missing required fields (rowCount, totalIssuesFound, or filteredIssues).',
        evidence: truncate(`Keys present: ${Object.keys(out).join(', ') || '(none)'}.`, MAX_REFLECTION_EVIDENCE_LENGTH),
        recoveryRecommended: true,
        recoverable: priorFailedCount === 0,
        retryable: priorFailedCount === 0,
      };
    }

    if (totalIssues > 0 && filteredIssues.length === 0) {
      return {
        ...base,
        severity: 'warning',
        category: 'insufficient_evidence',
        explanation: `inspect_data_quality found ${totalIssues} issue(s) overall, but 0 matched the current severity filter.`,
        evidence: `totalIssuesFound=${totalIssues}, filteredIssues=0, filter=${String(input.args?.severity_filter ?? 'all')}.`,
        recoveryRecommended: true,
        recoverable: true,
        retryable: false,
        suggestedNextTool: 'inspect_data_quality',
        suggestedArguments: { severity_filter: 'all' },
      };
    }

    return {
      ...base,
      severity: 'info',
      category: 'success',
      explanation:
        totalIssues > 0
          ? `inspect_data_quality succeeded and flagged ${filteredIssues.length} of ${totalIssues} issue(s); cleaning proposals may be helpful.`
          : 'inspect_data_quality succeeded with zero data-quality issues detected.',
      evidence: truncate(
        `rowCount=${rowCount}, totalIssuesFound=${totalIssues}, filteredIssues=${filteredIssues.length}, duplicates=${String(out.duplicateRowCount ?? 0)}.`,
        MAX_REFLECTION_EVIDENCE_LENGTH,
      ),
      recoveryRecommended: false,
      recoverable: false,
      retryable: false,
      ...(totalIssues > 0
        ? {
            suggestedNextTool: 'propose_cleaning' as const,
            suggestedArguments: { issue_focus: 'flagged quality issues' },
          }
        : {}),
    };
  }

  if (toolName === 'propose_cleaning') {
    const proposals = out.proposals;
    if (!Array.isArray(proposals)) {
      return {
        ...base,
        severity: 'error',
        category: 'incomplete',
        explanation: 'propose_cleaning output is missing the required proposals array.',
        evidence: truncate(`Keys present: ${Object.keys(out).join(', ') || '(none)'}.`, MAX_REFLECTION_EVIDENCE_LENGTH),
        recoveryRecommended: true,
        recoverable: priorFailedCount === 0,
        retryable: priorFailedCount === 0,
      };
    }

    return {
      ...base,
      severity: 'info',
      category: 'success',
      explanation:
        proposals.length > 0
          ? `propose_cleaning succeeded with ${proposals.length} read-only SQL cleaning proposal(s).`
          : 'propose_cleaning succeeded; no cleaning changes were needed.',
      evidence: `proposals=${proposals.length}, rawDatasetModified=${String(out.rawDatasetModified ?? false)}.`,
      recoveryRecommended: false,
      recoverable: false,
      retryable: false,
    };
  }

  if (toolName === 'run_eda_and_chart') {
    const chartType = out.chartType;
    if (typeof chartType !== 'string' || !chartType.trim()) {
      return {
        ...base,
        severity: 'error',
        category: 'incomplete',
        explanation: 'run_eda_and_chart output is missing the required chartType field.',
        evidence: truncate(`Keys present: ${Object.keys(out).join(', ') || '(none)'}.`, MAX_REFLECTION_EVIDENCE_LENGTH),
        recoveryRecommended: true,
        recoverable: priorFailedCount === 0,
        retryable: priorFailedCount === 0,
      };
    }

    if (chartType === 'scatter' && typeof out.pairedRows === 'number' && out.pairedRows === 0) {
      return {
        ...base,
        severity: 'warning',
        category: 'insufficient_evidence',
        explanation: 'run_eda_and_chart produced a scatter summary with 0 paired numeric rows.',
        evidence: `chartType=scatter, xColumn=${String(out.xColumn ?? '')}, yColumn=${String(out.yColumn ?? '')}, pairedRows=0.`,
        recoveryRecommended: true,
        recoverable: true,
        retryable: false,
        suggestedNextTool: 'inspect_data_quality',
        suggestedArguments: { severity_filter: 'all' },
      };
    }

    const chartNote =
      input.inlineChartPresent === false
        ? ' Chart summary was returned without an inline chart payload.'
        : '';
    const detail =
      chartType === 'scatter'
        ? `pairedRows=${String(out.pairedRows ?? 'n/a')}, pearsonR=${out.pearsonR === null ? 'null' : String(out.pearsonR ?? 'n/a')}`
        : `chartType=${chartType}${typeof out.column === 'string' ? `, column=${out.column}` : ''}`;

    return {
      ...base,
      severity: 'info',
      category: 'success',
      explanation: truncate(
        `run_eda_and_chart succeeded (${chartType}).${chartNote}`,
        MAX_REFLECTION_TEXT_LENGTH,
      ),
      evidence: truncate(detail, MAX_REFLECTION_EVIDENCE_LENGTH),
      recoveryRecommended: false,
      recoverable: false,
      retryable: false,
    };
  }

  // train_ml_model
  const modelLabel = out.modelLabel;
  const task = out.task;
  const targetColumn = out.targetColumn;
  const metrics = out.metrics;

  if (
    typeof modelLabel !== 'string' ||
    typeof task !== 'string' ||
    typeof targetColumn !== 'string' ||
    !isPlainObject(metrics)
  ) {
    return {
      ...base,
      severity: 'error',
      category: 'incomplete',
      explanation: 'train_ml_model output is missing required fields (modelLabel, task, targetColumn, or metrics).',
      evidence: truncate(`Keys present: ${Object.keys(out).join(', ') || '(none)'}.`, MAX_REFLECTION_EVIDENCE_LENGTH),
      recoveryRecommended: true,
      recoverable: priorFailedCount === 0,
      retryable: priorFailedCount === 0,
    };
  }

  const r2 = typeof metrics.r2 === 'number' ? metrics.r2 : undefined;
  const accuracy = typeof metrics.accuracy === 'number' ? metrics.accuracy : undefined;
  const weakFit =
    (r2 !== undefined && r2 < 0) || (accuracy !== undefined && accuracy < 0.55);
  const metricText =
    r2 !== undefined
      ? `R²=${r2.toFixed(3)}`
      : accuracy !== undefined
        ? `accuracy=${(accuracy * 100).toFixed(1)}%`
        : 'metrics recorded';

  return {
    ...base,
    severity: weakFit ? 'warning' : 'info',
    category: 'success',
    explanation: weakFit
      ? `train_ml_model succeeded (${modelLabel}), though test fit is weak (${metricText}). Consider auditing data quality or feature distributions.`
      : `train_ml_model succeeded (${modelLabel} on ${targetColumn}, ${metricText}).`,
    evidence: truncate(
      `modelLabel=${modelLabel}, targetColumn=${targetColumn}, task=${task}, ${metricText}.`,
      MAX_REFLECTION_EVIDENCE_LENGTH,
    ),
    recoveryRecommended: false,
    recoverable: false,
    retryable: false,
    ...(weakFit
      ? {
          suggestedNextTool: 'inspect_data_quality' as const,
          suggestedArguments: { severity_filter: 'all' },
        }
      : {}),
  };
}

/**
 * Deterministic bounded recovery proposer grounded in the reflection record,
 * execution history, retry limits, and remaining tool-call budget.
 * Never executes tools directly.
 */
export function proposeRecoveryDecision(
  reflection: ReflectionRecord,
  ctx: RecoveryValidationContext,
  originalArgs?: Record<string, unknown>,
): RecoveryDecision | null {
  if (!reflection.recoveryRecommended) {
    return null;
  }

  const maxRetries = Math.max(0, ctx.maxRetriesPerSignature ?? DEFAULT_MAX_RETRIES_PER_SIGNATURE);
  const maxRecovery = Math.max(0, ctx.maxRecoveryDecisions ?? DEFAULT_MAX_RECOVERY_DECISIONS);
  const createdAt = new Date().toISOString();
  const hasSuccessfulTool = ctx.executedHistory.some((rec) => !rec.failed);

  // Respect global recovery decision budget
  if (ctx.recoveryDecisionsUsed >= maxRecovery) {
    return {
      action: 'stop',
      reason: `Recovery decision limit reached (${maxRecovery}); stopping further recovery attempts.`,
      sourceReflectionId: reflection.id,
      createdAt,
    };
  }

  // Respect total tool-call budget
  if (ctx.totalCallsExecuted >= ctx.maxTotalToolCalls) {
    return {
      action: 'stop',
      reason: `Total tool-call budget exhausted (${ctx.maxTotalToolCalls}); cannot perform recovery execution.`,
      sourceReflectionId: reflection.id,
      createdAt,
    };
  }

  // Repeated identical failure must stop rather than retry indefinitely
  if (reflection.category === 'duplicate_result') {
    return {
      action: hasSuccessfulTool ? 'finish' : 'stop',
      reason: `Stopped repeating failed ${reflection.toolName} call with identical arguments; preserving prior evidence.`,
      sourceReflectionId: reflection.id,
      createdAt,
    };
  }

  // Strategy 1: Bounded retry for recoverable/transient failures
  const retriesUsed = getRetryCount(ctx.retryCounts, reflection.argsSignature);
  if (
    reflection.retryable &&
    reflection.toolName !== 'unknown' &&
    retriesUsed < maxRetries
  ) {
    const candidateArgs = originalArgs && isPlainObject(originalArgs) ? originalArgs : {};
    const validation = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: reflection.toolName,
        arguments: candidateArgs,
        reason: `Retrying recoverable failure in ${reflection.toolName}.`,
      },
      {
        schemaColumns: ctx.schemaColumns,
        profile: ctx.profile,
        plan: ctx.plan,
        executedHistory: ctx.executedHistory,
        maxAdaptiveSteps: ctx.maxAdaptiveSteps,
        round: ctx.round,
      },
    );
    if (validation.valid) {
      return {
        action: 'retry',
        reason: truncate(
          `Transient/recoverable failure detected in ${reflection.toolName}; attempting bounded retry (${retriesUsed + 1}/${maxRetries}).`,
          MAX_STEP_TEXT_LENGTH,
        ),
        toolName: reflection.toolName,
        arguments: validation.decision?.arguments ?? {},
        adaptive: true,
        sourceReflectionId: reflection.id,
        createdAt,
      };
    }
  }

  // Strategy 2: Alternate allowlisted tool or bounded plan adaptation
  if (reflection.suggestedNextTool) {
    const altArgs = reflection.suggestedArguments ?? {};
    const altSig = buildToolCallSignature(reflection.suggestedNextTool, altArgs);
    const alreadySucceeded = Boolean(findPriorSuccessfulCall(ctx.executedHistory, altSig));
    const alreadyFailed = countPriorFailedCalls(ctx.executedHistory, altSig) > 0;

    if (!alreadySucceeded && !alreadyFailed) {
      const matchedPending = findMatchingPendingStep(
        ctx.plan,
        reflection.suggestedNextTool,
        altArgs,
      );
      const action: RecoveryAction = matchedPending ? 'alternate_tool' : 'adapt_plan';
      const check = validateOrchestrationDecision(
        {
          action: 'execute',
          toolName: reflection.suggestedNextTool,
          arguments: altArgs,
          targetStepId: matchedPending?.id,
          adaptive: !matchedPending,
          reason: `Switching to ${reflection.suggestedNextTool} to recover from ${reflection.toolName} (${reflection.category}).`,
        },
        {
          schemaColumns: ctx.schemaColumns,
          profile: ctx.profile,
          plan: ctx.plan,
          executedHistory: ctx.executedHistory,
          maxAdaptiveSteps: ctx.maxAdaptiveSteps,
          round: ctx.round,
        },
      );

      if (check.valid && check.decision) {
        return {
          action,
          reason: truncate(
            matchedPending
              ? `Using planned ${reflection.suggestedNextTool} step after ${reflection.toolName} could not complete reliably.`
              : `Adding bounded adaptive ${reflection.suggestedNextTool} step to gather evidence after ${reflection.toolName}.`,
            MAX_STEP_TEXT_LENGTH,
          ),
          toolName: reflection.suggestedNextTool,
          arguments: check.decision.arguments ?? {},
          ...(check.decision.targetStepId ? { targetStepId: check.decision.targetStepId } : {}),
          adaptive: !matchedPending,
          sourceReflectionId: reflection.id,
          createdAt,
        };
      }
    }
  }

  // Strategy 3: Finish cleanly with existing evidence or stop honestly
  if (hasSuccessfulTool) {
    return {
      action: 'finish',
      reason: truncate(
        `No further safe recovery for ${reflection.toolName}; finishing with previously completed results and warnings.`,
        MAX_STEP_TEXT_LENGTH,
      ),
      sourceReflectionId: reflection.id,
      createdAt,
    };
  }

  return {
    action: 'stop',
    reason: truncate(
      retriesUsed >= maxRetries && reflection.retryable
        ? `Retry limit reached (${maxRetries}) for ${reflection.toolName}; stopping recovery.`
        : `No valid recovery action available for ${reflection.toolName}; stopping execution.`,
      MAX_STEP_TEXT_LENGTH,
    ),
    sourceReflectionId: reflection.id,
    createdAt,
  };
}

/**
 * Validates any proposed recovery decision (deterministic or model-supplied)
 * by reusing validateOrchestrationDecision() plus strict retry and recovery budgets.
 * Never executes tools directly.
 */
export function validateRecoveryDecision(
  raw: unknown,
  ctx: RecoveryValidationContext,
): RecoveryValidationResult {
  const warnings: string[] = [];

  if (!isPlainObject(raw)) {
    return {
      valid: false,
      error: 'Recovery evaluator returned a malformed decision (expected a JSON object).',
      warnings,
    };
  }

  const rawAction = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!VALID_RECOVERY_ACTIONS.has(rawAction)) {
    return {
      valid: false,
      error: `Invalid recovery action "${rawAction || '(empty)'}". Expected retry, alternate_tool, adapt_plan, finish, or stop.`,
      warnings,
    };
  }
  const action = rawAction as RecoveryAction;

  if (typeof raw.reason !== 'string' || raw.reason.trim().length === 0) {
    return {
      valid: false,
      error: `Recovery decision "${action}" requires a non-empty reason string.`,
      warnings,
    };
  }
  const reason = raw.reason.trim().slice(0, MAX_STEP_TEXT_LENGTH);

  const sourceReflectionId =
    typeof raw.sourceReflectionId === 'string' && raw.sourceReflectionId.trim().length > 0
      ? raw.sourceReflectionId.trim()
      : '';
  if (!sourceReflectionId) {
    return {
      valid: false,
      error: 'Recovery decision requires a non-empty sourceReflectionId.',
      warnings,
    };
  }

  const sourceReflection = ctx.reflectionHistory.find((r) => r.id === sourceReflectionId);
  const createdAt = new Date().toISOString();

  // Bounded termination actions are always safe
  if (action === 'finish' || action === 'stop') {
    return {
      valid: true,
      warnings,
      decision: {
        action,
        reason,
        sourceReflectionId,
        createdAt,
      },
    };
  }

  const maxRetries = Math.max(0, ctx.maxRetriesPerSignature ?? DEFAULT_MAX_RETRIES_PER_SIGNATURE);
  const maxRecovery = Math.max(0, ctx.maxRecoveryDecisions ?? DEFAULT_MAX_RECOVERY_DECISIONS);

  // Enforce recovery decision limit
  if (ctx.recoveryDecisionsUsed >= maxRecovery) {
    return {
      valid: false,
      error: `Recovery decision limit reached (${maxRecovery}); cannot execute recovery action "${action}".`,
      warnings,
    };
  }

  // Enforce total tool-call budget
  if (ctx.totalCallsExecuted >= ctx.maxTotalToolCalls) {
    return {
      valid: false,
      error: `Total tool-call limit reached (${ctx.maxTotalToolCalls}); cannot execute recovery action "${action}".`,
      warnings,
    };
  }

  // Validate tool name against ALLOWED_AGENT_TOOLS
  const rawTool = typeof raw.toolName === 'string' ? raw.toolName.trim() : '';
  if (!isValidAgentToolName(rawTool)) {
    return {
      valid: false,
      error: `Invalid recovery tool "${rawTool || '(empty)'}". Allowed tools are: ${ALLOWED_AGENT_TOOLS.join(', ')}.`,
      warnings,
    };
  }

  // Strictly validate adaptive flag if supplied
  let requestedAdaptive: boolean | undefined;
  if (raw.adaptive !== undefined) {
    if (typeof raw.adaptive !== 'boolean') {
      return {
        valid: false,
        error: `Invalid adaptive value in recovery decision (expected boolean, received ${typeof raw.adaptive}).`,
        warnings,
      };
    }
    requestedAdaptive = raw.adaptive;
  }

  const rawArgs = raw.arguments === undefined ? {} : raw.arguments;
  if (!isPlainObject(rawArgs)) {
    return {
      valid: false,
      error: `Invalid arguments for recovery tool "${rawTool}" (expected JSON object).`,
      warnings,
    };
  }

  // Reuse existing orchestration validator for allowlist, schema columns, ML feasibility,
  // duplicate-success protection, preferred step validation, and adaptive limits.
  const orchCheck = validateOrchestrationDecision(
    {
      action: 'execute',
      toolName: rawTool,
      arguments: rawArgs,
      ...(raw.targetStepId !== undefined ? { targetStepId: raw.targetStepId } : {}),
      adaptive: action === 'adapt_plan' ? true : (requestedAdaptive ?? action === 'retry'),
      reason,
    },
    {
      schemaColumns: ctx.schemaColumns,
      profile: ctx.profile,
      plan: ctx.plan,
      executedHistory: ctx.executedHistory,
      maxAdaptiveSteps: ctx.maxAdaptiveSteps ?? MAX_ADAPTIVE_STEPS,
      round: ctx.round,
    },
  );

  if (!orchCheck.valid || !orchCheck.decision) {
    return {
      valid: false,
      error: orchCheck.error ?? `Recovery action "${action}" failed validation.`,
      warnings: [...warnings, ...orchCheck.warnings],
    };
  }

  const sanitizedArgs = orchCheck.decision.arguments ?? {};
  const sig = buildToolCallSignature(rawTool, sanitizedArgs);
  const retriesUsed = getRetryCount(ctx.retryCounts, sig);
  const priorFailedCount = countPriorFailedCalls(ctx.executedHistory, sig);

  if (action === 'retry') {
    if (sourceReflection && !sourceReflection.retryable) {
      return {
        valid: false,
        error: `Retry blocked: reflection "${sourceReflection.id}" indicates the failure in "${rawTool}" is not retryable.`,
        warnings,
      };
    }
    if (retriesUsed >= maxRetries) {
      return {
        valid: false,
        error: `Retry limit reached (${maxRetries}) for "${rawTool}" with identical arguments.`,
        warnings,
      };
    }
    if (sourceReflection && sourceReflection.toolName !== 'unknown' && sourceReflection.toolName !== rawTool) {
      return {
        valid: false,
        error: `Retry must target the same tool "${sourceReflection.toolName}", not "${rawTool}". Use alternate_tool instead.`,
        warnings,
      };
    }
  } else {
    // alternate_tool / adapt_plan must NOT bypass retry/duplicate-call protection for identical failed signatures
    if (priorFailedCount > 0 && retriesUsed >= maxRetries) {
      return {
        valid: false,
        error: `Recovery "${action}" blocked: "${rawTool}" already failed with identical arguments and retry limit (${maxRetries}) is reached.`,
        warnings,
      };
    }
    if (priorFailedCount > 0) {
      return {
        valid: false,
        error: `Recovery "${action}" blocked: cannot repeat failed identical call for "${rawTool}". Use retry if recoverable.`,
        warnings,
      };
    }
  }

  return {
    valid: true,
    warnings: [...warnings, ...orchCheck.warnings],
    decision: {
      action,
      reason,
      toolName: rawTool,
      arguments: sanitizedArgs,
      ...(orchCheck.decision.targetStepId ? { targetStepId: orchCheck.decision.targetStepId } : {}),
      adaptive: action === 'adapt_plan' ? true : orchCheck.decision.adaptive,
      sourceReflectionId,
      createdAt,
    },
  };
}
