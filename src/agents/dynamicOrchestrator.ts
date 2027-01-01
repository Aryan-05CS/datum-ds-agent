import type { DatasetProfile } from '../types';
import {
  ALLOWED_AGENT_TOOLS,
  MAX_ADAPTIVE_STEPS,
  MAX_SKIP_REASON_LENGTH,
  MAX_STEP_TEXT_LENGTH,
  findMatchingPendingStep,
  isValidAgentToolName,
  validatePreferredStepReference,
  type AgentDecisionRecord,
  type AgentPlan,
  type AgentToolName,
  type OrchestrationAction,
} from './agentPlan';

export type { AgentDecisionRecord, OrchestrationAction };

export interface ToolExecutionRecord {
  id: string;
  toolName: AgentToolName;
  argsSignature: string;
  argsSummary: string;
  failed: boolean;
  outcomeSummary: string;
  round: number;
}

export interface DecisionValidationContext {
  schemaColumns: readonly string[];
  profile?: DatasetProfile;
  plan?: AgentPlan;
  executedHistory: readonly ToolExecutionRecord[];
  maxAdaptiveSteps?: number;
  round?: number;
}

export interface DecisionValidationResult {
  valid: boolean;
  decision?: AgentDecisionRecord;
  error?: string;
  warnings: string[];
}

const VALID_ACTIONS = new Set<string>(['execute', 'skip', 'finish']);
const VALID_SEVERITIES = new Set<string>(['all', 'high', 'medium']);
const VALID_CHART_TYPES = new Set<string>(['histogram', 'scatter', 'bar', 'missingness']);
const VALID_MODEL_KINDS = new Set<string>([
  'auto',
  'ridge_linear_regression',
  'logistic_regression',
  'knn_regressor',
  'knn_classifier',
]);

/**
 * Deterministic normalized signature for duplicate tool-call detection.
 */
export function buildToolCallSignature(
  toolName: string,
  args?: Record<string, unknown>,
): string {
  if (!args || typeof args !== 'object') return `${toolName}:{}`;
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    const val = args[key];
    if (val === undefined || val === null || val === '') continue;
    if (Array.isArray(val)) {
      normalized[key] = val
        .filter((v) => typeof v === 'string')
        .map((v) => v.trim().toLowerCase())
        .sort();
    } else if (typeof val === 'string') {
      normalized[key] = val.trim().toLowerCase();
    } else {
      normalized[key] = val;
    }
  }
  return `${toolName}:${JSON.stringify(normalized)}`;
}

/**
 * Validates a structured dynamic orchestration decision before execution.
 * Rejects invalid actions, unknown tool names, non-existent schema columns,
 * infeasible ML requests, redundant identical successful tool calls, and
 * adaptive-step-limit violations.
 */
export function validateOrchestrationDecision(
  raw: unknown,
  ctx: DecisionValidationContext,
): DecisionValidationResult {
  const warnings: string[] = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      error: 'Orchestrator returned a malformed decision (expected a JSON object).',
      warnings,
    };
  }

  const candidate = raw as Record<string, unknown>;
  const rawAction = typeof candidate.action === 'string' ? candidate.action.trim() : '';

  if (!VALID_ACTIONS.has(rawAction)) {
    return {
      valid: false,
      error: `Invalid orchestration action "${rawAction || '(empty)'}". Expected "execute", "skip", or "finish".`,
      warnings,
    };
  }
  const action = rawAction as OrchestrationAction;

  if (typeof candidate.reason !== 'string' || candidate.reason.trim().length === 0) {
    return {
      valid: false,
      error: `Orchestration decision "${action}" requires a non-empty reason string.`,
      warnings,
    };
  }
  const reason = candidate.reason.trim().slice(0, MAX_STEP_TEXT_LENGTH);

  const evidenceSummary =
    typeof candidate.evidenceSummary === 'string' && candidate.evidenceSummary.trim().length > 0
      ? candidate.evidenceSummary.trim().slice(0, 320)
      : undefined;

  const createdAt = new Date().toISOString();

  // ---------------- FINISH ----------------
  if (action === 'finish') {
    return {
      valid: true,
      warnings,
      decision: {
        action: 'finish',
        reason,
        ...(evidenceSummary ? { evidenceSummary } : {}),
        round: ctx.round,
        createdAt,
      },
    };
  }

  // ---------------- SKIP ----------------
  if (action === 'skip') {
    const rawIds: string[] = [];
    if (Array.isArray(candidate.skipStepIds)) {
      for (const item of candidate.skipStepIds) {
        if (typeof item === 'string' && item.trim()) rawIds.push(item.trim());
      }
    }
    if (typeof candidate.targetStepId === 'string' && candidate.targetStepId.trim()) {
      rawIds.push(candidate.targetStepId.trim());
    }
    const uniqueIds = Array.from(new Set(rawIds));

    if (!ctx.plan || ctx.plan.steps.length === 0) {
      return {
        valid: false,
        error: 'Cannot skip a planned step because no active plan exists.',
        warnings,
      };
    }

    if (uniqueIds.length === 0) {
      return {
        valid: false,
        error: 'Skip decision must reference at least one pending step ID.',
        warnings,
      };
    }

    const pendingIds = new Set(
      ctx.plan.steps.filter((s) => s.status === 'pending').map((s) => s.id),
    );
    const validIds = uniqueIds.filter((id) => pendingIds.has(id));
    const invalidIds = uniqueIds.filter((id) => !pendingIds.has(id));

    if (invalidIds.length > 0) {
      warnings.push(
        `Ignored non-pending or unknown skipStepId(s): ${invalidIds.join(', ')}.`,
      );
    }

    if (validIds.length === 0) {
      return {
        valid: false,
        error: `Skip decision referenced no valid pending steps (received: ${uniqueIds.join(', ')}).`,
        warnings,
      };
    }

    const skipReason =
      typeof candidate.skipReason === 'string' && candidate.skipReason.trim().length > 0
        ? candidate.skipReason.trim().slice(0, MAX_SKIP_REASON_LENGTH)
        : reason.slice(0, MAX_SKIP_REASON_LENGTH);

    return {
      valid: true,
      warnings,
      decision: {
        action: 'skip',
        reason,
        skipStepIds: validIds,
        skipReason,
        ...(evidenceSummary ? { evidenceSummary } : {}),
        round: ctx.round,
        createdAt,
      },
    };
  }

  // ---------------- EXECUTE ----------------
  const rawTool = typeof candidate.toolName === 'string' ? candidate.toolName.trim() : '';
  if (!isValidAgentToolName(rawTool)) {
    return {
      valid: false,
      error: `Invalid tool "${rawTool || '(empty)'}". Allowed tools are: ${ALLOWED_AGENT_TOOLS.join(', ')}.`,
      warnings,
    };
  }

  if (
    candidate.arguments !== undefined &&
    (typeof candidate.arguments !== 'object' ||
      candidate.arguments === null ||
      Array.isArray(candidate.arguments))
  ) {
    return {
      valid: false,
      error: `Invalid arguments for tool "${rawTool}" (expected JSON object).`,
      warnings,
    };
  }

  const rawArgs = (candidate.arguments ?? {}) as Record<string, unknown>;
  const sanitizedArgs: Record<string, unknown> = {};

  // Build schema lookup maps for strict grounding
  const exactCols = new Set(ctx.schemaColumns);
  const lowerToCanonical = new Map<string, string>();
  for (const col of ctx.schemaColumns) {
    lowerToCanonical.set(col.toLowerCase(), col);
  }

  const resolveColumn = (value: unknown, fieldName: string): { ok: true; col: string } | { ok: false; error: string } => {
    if (typeof value !== 'string' || !value.trim()) {
      return { ok: false, error: `Argument "${fieldName}" must be a non-empty string.` };
    }
    const trimmed = value.trim();
    if (exactCols.has(trimmed)) return { ok: true, col: trimmed };
    const canonical = lowerToCanonical.get(trimmed.toLowerCase());
    if (canonical) return { ok: true, col: canonical };
    return {
      ok: false,
      error: `Argument "${fieldName}" referenced column "${trimmed}" which does not exist in the dataset schema.`,
    };
  };

  // Tool-specific argument validation
  if (rawTool === 'profile_dataset') {
    if (rawArgs.focus_columns !== undefined) {
      if (!Array.isArray(rawArgs.focus_columns)) {
        return { valid: false, error: 'focus_columns must be an array of column names.', warnings };
      }
      const kept: string[] = [];
      for (const item of rawArgs.focus_columns.slice(0, 12)) {
        const resolved = resolveColumn(item, 'focus_columns');
        if (!resolved.ok) return { valid: false, error: resolved.error, warnings };
        kept.push(resolved.col);
      }
      if (kept.length > 0) sanitizedArgs.focus_columns = Array.from(new Set(kept));
    }
  } else if (rawTool === 'inspect_data_quality') {
    if (rawArgs.severity_filter !== undefined) {
      if (typeof rawArgs.severity_filter !== 'string' || !VALID_SEVERITIES.has(rawArgs.severity_filter)) {
        return {
          valid: false,
          error: `Invalid severity_filter "${String(rawArgs.severity_filter)}". Expected all, high, or medium.`,
          warnings,
        };
      }
      sanitizedArgs.severity_filter = rawArgs.severity_filter;
    }
  } else if (rawTool === 'propose_cleaning') {
    if (rawArgs.issue_focus !== undefined) {
      if (typeof rawArgs.issue_focus !== 'string') {
        return { valid: false, error: 'issue_focus must be a string.', warnings };
      }
      if (rawArgs.issue_focus.trim()) {
        sanitizedArgs.issue_focus = rawArgs.issue_focus.trim().slice(0, 120);
      }
    }
  } else if (rawTool === 'run_eda_and_chart') {
    if (typeof rawArgs.chart_type !== 'string' || !VALID_CHART_TYPES.has(rawArgs.chart_type)) {
      return {
        valid: false,
        error: `run_eda_and_chart requires valid chart_type (histogram, scatter, bar, or missingness).`,
        warnings,
      };
    }
    sanitizedArgs.chart_type = rawArgs.chart_type;
    if (rawArgs.x_column !== undefined && rawArgs.x_column !== '') {
      const resolved = resolveColumn(rawArgs.x_column, 'x_column');
      if (!resolved.ok) return { valid: false, error: resolved.error, warnings };
      sanitizedArgs.x_column = resolved.col;
    }
    if (rawArgs.y_column !== undefined && rawArgs.y_column !== '') {
      const resolved = resolveColumn(rawArgs.y_column, 'y_column');
      if (!resolved.ok) return { valid: false, error: resolved.error, warnings };
      sanitizedArgs.y_column = resolved.col;
    }
  } else if (rawTool === 'train_ml_model') {
    const resolved = resolveColumn(rawArgs.target_column, 'target_column');
    if (!resolved.ok) return { valid: false, error: resolved.error, warnings };
    sanitizedArgs.target_column = resolved.col;

    if (rawArgs.model_kind !== undefined) {
      if (typeof rawArgs.model_kind !== 'string' || !VALID_MODEL_KINDS.has(rawArgs.model_kind)) {
        return {
          valid: false,
          error: `Invalid model_kind "${String(rawArgs.model_kind)}".`,
          warnings,
        };
      }
      sanitizedArgs.model_kind = rawArgs.model_kind;
    } else {
      sanitizedArgs.model_kind = 'auto';
    }

    // Feasibility check against actual dataset profile
    if (ctx.profile) {
      const otherNumeric = ctx.profile.numericColumns.filter((c) => c !== resolved.col);
      if (ctx.profile.rowCount < 15) {
        return {
          valid: false,
          error: `Cannot train ML model: dataset has only ${ctx.profile.rowCount} rows (minimum 15 required).`,
          warnings,
        };
      }
      if (otherNumeric.length === 0) {
        return {
          valid: false,
          error: `Cannot train ML model for "${resolved.col}": no separate numeric feature columns exist in this dataset.`,
          warnings,
        };
      }
    }
  }

  // Strictly validate adaptive field (no loose coercion of strings, numbers, or objects)
  let isAdaptiveRequested = false;
  if (candidate.adaptive !== undefined) {
    if (typeof candidate.adaptive !== 'boolean') {
      return {
        valid: false,
        error: `Invalid adaptive value for tool "${rawTool}" (expected boolean, received ${typeof candidate.adaptive}).`,
        warnings,
      };
    }
    isAdaptiveRequested = candidate.adaptive;
  }

  // Strictly validate referenced planned step ID if provided
  let targetStepId: string | undefined;
  if (candidate.targetStepId !== undefined) {
    if (typeof candidate.targetStepId !== 'string') {
      return {
        valid: false,
        error: `Invalid targetStepId for tool "${rawTool}" (expected string, received ${typeof candidate.targetStepId}).`,
        warnings,
      };
    }
    const tid = candidate.targetStepId.trim();
    if (tid.length > 0) {
      const refCheck = validatePreferredStepReference(ctx.plan, tid, rawTool);
      if (!refCheck.ok) {
        return {
          valid: false,
          error: refCheck.error,
          warnings,
        };
      }
      targetStepId = tid;
    }
  }

  // Duplicate successful tool call protection
  const sig = buildToolCallSignature(rawTool, sanitizedArgs);
  const alreadySucceeded = ctx.executedHistory.find(
    (rec) => rec.argsSignature === sig && !rec.failed,
  );
  if (alreadySucceeded) {
    return {
      valid: false,
      error: `Redundant tool call blocked: "${rawTool}" already succeeded with identical arguments in round ${alreadySucceeded.round}.`,
      warnings,
    };
  }

  // Consistent argument-aware adaptive-step detection shared with startPlanStep()
  const matchedPendingStep = findMatchingPendingStep(
    ctx.plan,
    rawTool,
    sanitizedArgs,
    targetStepId,
  );
  const hasMatchingPendingStep = Boolean(matchedPendingStep);
  const maxAdaptive = ctx.maxAdaptiveSteps ?? MAX_ADAPTIVE_STEPS;
  const currentAdaptiveCount = ctx.plan?.steps.filter((s) => s.adaptive).length ?? 0;

  if ((isAdaptiveRequested || !hasMatchingPendingStep) && ctx.plan && currentAdaptiveCount >= maxAdaptive) {
    return {
      valid: false,
      error: `Adaptive step limit reached (${maxAdaptive}); cannot add another adaptive "${rawTool}" step.`,
      warnings,
    };
  }

  return {
    valid: true,
    warnings,
    decision: {
      action: 'execute',
      reason,
      toolName: rawTool,
      arguments: sanitizedArgs,
      ...(targetStepId ? { targetStepId } : {}),
      adaptive: isAdaptiveRequested || (ctx.plan ? !hasMatchingPendingStep : false),
      ...(evidenceSummary ? { evidenceSummary } : {}),
      round: ctx.round,
      createdAt,
    },
  };
}

export function summarizeExecutedEvidence(
  history: readonly ToolExecutionRecord[],
): string {
  if (history.length === 0) return 'No tools have executed yet.';
  return history
    .map(
      (h, idx) =>
        `${idx + 1}. [round ${h.round}] ${h.toolName} (${h.argsSummary}) -> ${
          h.failed ? 'FAILED' : 'OK'
        }: ${h.outcomeSummary}`,
    )
    .join('\n');
}
