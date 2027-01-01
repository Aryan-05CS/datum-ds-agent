import type { ReflectionRecord } from './selfReflection';
import type { VerificationSummary } from './resultVerification';

export const ALLOWED_AGENT_TOOLS = [
  'profile_dataset',
  'inspect_data_quality',
  'propose_cleaning',
  'run_eda_and_chart',
  'train_ml_model',
] as const;

export type AgentToolName = (typeof ALLOWED_AGENT_TOOLS)[number];

export type PlanStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export type AgentPlanStatus =
  | 'planned'
  | 'running'
  | 'completed'
  | 'completed_with_errors'
  | 'limit_reached'
  | 'failed';

export type OrchestrationAction = 'execute' | 'skip' | 'finish';

export interface AgentDecisionRecord {
  action: OrchestrationAction;
  reason: string;
  toolName?: AgentToolName;
  arguments?: Record<string, unknown>;
  targetStepId?: string;
  skipStepIds?: string[];
  skipReason?: string;
  adaptive?: boolean;
  evidenceSummary?: string;
  round?: number;
  createdAt: string;
}

export interface AgentPlanStep {
  id: string;
  order: number;
  description: string;
  toolName: AgentToolName;
  reason: string;
  targetColumns?: string[];
  status: PlanStepStatus;
  outcomeSummary?: string;
  skipReason?: string;
  error?: string;
  adaptive?: boolean;
}

export interface AgentPlan {
  planId: string;
  objective: string;
  complexity: 'simple' | 'complex';
  needsPlan: boolean;
  steps: AgentPlanStep[];
  status: AgentPlanStatus;
  warnings: string[];
  currentDecision?: AgentDecisionRecord;
  decisionHistory?: AgentDecisionRecord[];
  reflections?: ReflectionRecord[];
  recoveryDecisionsUsed?: number;
  verification?: VerificationSummary;
  finalOutcome?: string;
  executionRounds?: number;
  maxRounds?: number;
  createdAt: string;
}

export interface RawPlanStepCandidate {
  description?: unknown;
  toolName?: unknown;
  reason?: unknown;
  targetColumns?: unknown;
}

export interface RawPlanCandidate {
  planId?: unknown;
  objective?: unknown;
  needsPlan?: unknown;
  complexity?: unknown;
  steps?: unknown;
}

export interface PlanValidationResult {
  valid: boolean;
  plan?: AgentPlan;
  error?: string;
  warnings: string[];
}

export const MAX_PLAN_STEPS = 6;
export const MAX_ADAPTIVE_STEPS = 4;
export const MAX_DECISION_HISTORY = 12;
export const MAX_SKIP_REASON_LENGTH = 220;
export const MAX_TARGET_COLUMNS = 12;
export const MAX_OBJECTIVE_LENGTH = 240;
export const MAX_STEP_TEXT_LENGTH = 220;
export const MAX_PLAN_ID_LENGTH = 64;
export const DEFAULT_MAX_EXECUTION_ROUNDS = 4;
export const DEFAULT_MAX_TOTAL_TOOL_CALLS = 8;

const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_AGENT_TOOLS);

export function isValidAgentToolName(name: string): name is AgentToolName {
  return ALLOWED_TOOL_SET.has(name);
}

export function generatePlanId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `plan_${Date.now()}_${rand}`;
}

/**
 * Lightweight heuristic to skip an extra planning LLM call for simple greetings
 * or basic dataset metadata lookups.
 */
export function isSimpleQuestionCandidate(userMessage: string): boolean {
  const text = userMessage.trim().toLowerCase();
  if (!text) return true;

  // Multi-intent cues strongly suggest planning is helpful
  const complexCue =
    /\b(and then|after that|full analysis|end[- ]to[- ]end|step by step|comprehensive|compare|predict|train|model|clean|cleaning|outlier|correlat|relationship|plot|chart|histogram|scatter|diagnos|audit|investigate|recommend)\b/i;
  if (complexCue.test(text)) {
    // Allow very short single-fact column checks unless they ask for analysis
    if (
      text.length < 40 &&
      /^(what|which)\s+(is|are)\s+(the\s+)?(columns?|rows?|name)\b/i.test(text)
    ) {
      return true;
    }
    return false;
  }

  // Pure greetings / thanks / simple metadata lookups
  const simplePatterns = [
    /^(hi|hello|hey|thanks|thank you|ok|okay|help|what can you do)\b[!.?]*$/i,
    /^(how many|what is the number of)\s+(rows?|columns?|records?|fields?)\b/i,
    /^(what|which|list|show)\s+(are\s+)?(the\s+)?(column names?|columns?|fields?|headers?|dataset name|file name|size)\b/i,
    /^what (is|are) this dataset( called| named)?\??$/i,
    /^summarize (this|the) schema\??$/i,
  ];
  if (simplePatterns.some((re) => re.test(text))) {
    return true;
  }

  // Very short single-clause question without analytical conjunctions
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return wordCount <= 5 && !/\b(and|also|then|,|;)\b/.test(text);
}

/**
 * Normalizes and strictly validates a raw plan object from Gemini against
 * ALLOWED_AGENT_TOOLS and the actual dataset schema columns.
 */
export function validateAgentPlan(
  raw: unknown,
  schemaColumns: readonly string[],
  fallbackObjective: string,
): PlanValidationResult {
  const warnings: string[] = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      error: 'Planner returned a malformed response (expected a JSON object).',
      warnings,
    };
  }

  const candidate = raw as RawPlanCandidate;

  // Strictly require needsPlan to be an actual boolean (reject strings like "false", numbers, null, etc.)
  if (typeof candidate.needsPlan !== 'boolean') {
    return {
      valid: false,
      error: `Planner returned an invalid needsPlan value (expected boolean, received ${typeof candidate.needsPlan}).`,
      warnings,
    };
  }

  // Validate planId if provided
  let planId: string;
  if (candidate.planId === undefined) {
    planId = generatePlanId();
  } else if (typeof candidate.planId !== 'string') {
    return {
      valid: false,
      error: `Planner returned an invalid planId value (expected string, received ${typeof candidate.planId}).`,
      warnings,
    };
  } else {
    const trimmedId = candidate.planId.trim();
    planId =
      trimmedId.length > 0
        ? trimmedId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_PLAN_ID_LENGTH)
        : generatePlanId();
    if (trimmedId.length > MAX_PLAN_ID_LENGTH) {
      warnings.push(`planId exceeded ${MAX_PLAN_ID_LENGTH} characters and was truncated.`);
    }
  }

  // Validate objective field strictly (do not silently coerce non-strings)
  let objective: string;
  if (candidate.objective === undefined) {
    if (candidate.needsPlan) {
      return {
        valid: false,
        error: 'Planner marked request as complex but omitted objective.',
        warnings,
      };
    }
    objective = fallbackObjective.trim().slice(0, MAX_OBJECTIVE_LENGTH);
  } else if (typeof candidate.objective !== 'string') {
    return {
      valid: false,
      error: `Planner returned an invalid objective value (expected string, received ${typeof candidate.objective}).`,
      warnings,
    };
  } else {
    const trimmedObj = candidate.objective.trim();
    if (candidate.needsPlan && trimmedObj.length === 0) {
      return {
        valid: false,
        error: 'Planner returned an empty objective for a complex plan.',
        warnings,
      };
    }
    if (trimmedObj.length > MAX_OBJECTIVE_LENGTH) {
      warnings.push(`Objective exceeded ${MAX_OBJECTIVE_LENGTH} characters and was truncated.`);
    }
    objective = (trimmedObj || fallbackObjective.trim()).slice(0, MAX_OBJECTIVE_LENGTH);
  }

  const createdAt = new Date().toISOString();
  const needsPlan = candidate.needsPlan;

  if (!needsPlan) {
    if (candidate.steps !== undefined && !Array.isArray(candidate.steps)) {
      return {
        valid: false,
        error: 'Planner returned an invalid steps value (expected array).',
        warnings,
      };
    }
    if (Array.isArray(candidate.steps) && candidate.steps.length > 0) {
      warnings.push(
        `Ignored ${candidate.steps.length} step(s) because needsPlan was false.`,
      );
    }
    return {
      valid: true,
      warnings,
      plan: {
        planId,
        objective,
        complexity: 'simple',
        needsPlan: false,
        steps: [],
        status: 'planned',
        warnings,
        createdAt,
      },
    };
  }

  if (!Array.isArray(candidate.steps) || candidate.steps.length === 0) {
    return {
      valid: false,
      error: 'Planner marked request as complex but returned no executable steps.',
      warnings,
    };
  }

  const exactColSet = new Set(schemaColumns);
  const lowerToCanonical = new Map<string, string>();
  for (const col of schemaColumns) {
    lowerToCanonical.set(col.toLowerCase(), col);
  }

  const validatedSteps: AgentPlanStep[] = [];
  const rawSteps = candidate.steps.slice(0, MAX_PLAN_STEPS);

  if (candidate.steps.length > MAX_PLAN_STEPS) {
    warnings.push(
      `Plan proposed ${candidate.steps.length} steps; capped to ${MAX_PLAN_STEPS} steps.`,
    );
  }

  rawSteps.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(`Dropped malformed step at index ${idx + 1}.`);
      return;
    }

    const s = entry as RawPlanStepCandidate;
    if (typeof s.toolName !== 'string' || !s.toolName.trim()) {
      warnings.push(`Removed step ${idx + 1}: missing or non-string toolName.`);
      return;
    }
    const rawTool = s.toolName.trim();

    if (!isValidAgentToolName(rawTool)) {
      warnings.push(
        `Removed step ${idx + 1}: unknown tool "${rawTool}" is not in AGENT_TOOLS.`,
      );
      return;
    }

    if (s.description !== undefined && typeof s.description !== 'string') {
      warnings.push(`Dropped step ${idx + 1} (${rawTool}): description must be a string.`);
      return;
    }
    if (s.reason !== undefined && typeof s.reason !== 'string') {
      warnings.push(`Dropped step ${idx + 1} (${rawTool}): reason must be a string.`);
      return;
    }

    const rawDesc = typeof s.description === 'string' ? s.description.trim() : '';
    const rawReason = typeof s.reason === 'string' ? s.reason.trim() : '';

    if (rawDesc.length > MAX_STEP_TEXT_LENGTH) {
      warnings.push(`Step ${idx + 1} description exceeded ${MAX_STEP_TEXT_LENGTH} characters and was truncated.`);
    }
    if (rawReason.length > MAX_STEP_TEXT_LENGTH) {
      warnings.push(`Step ${idx + 1} reason exceeded ${MAX_STEP_TEXT_LENGTH} characters and was truncated.`);
    }

    const description = (rawDesc || `Execute ${rawTool}.`).slice(0, MAX_STEP_TEXT_LENGTH);
    const reason = (rawReason || `Supports objective using ${rawTool}.`).slice(
      0,
      MAX_STEP_TEXT_LENGTH,
    );

    let verifiedColumns: string[] | undefined;
    if (s.targetColumns !== undefined) {
      if (!Array.isArray(s.targetColumns)) {
        warnings.push(
          `Step ${idx + 1} (${rawTool}) had non-array targetColumns; ignored.`,
        );
      } else if (s.targetColumns.length > 0) {
        if (s.targetColumns.length > MAX_TARGET_COLUMNS) {
          warnings.push(
            `Step ${idx + 1} (${rawTool}) listed ${s.targetColumns.length} targetColumns; capped to ${MAX_TARGET_COLUMNS}.`,
          );
        }
        const kept: string[] = [];
        const missing: string[] = [];
        for (const item of s.targetColumns.slice(0, MAX_TARGET_COLUMNS)) {
          if (typeof item !== 'string') {
            warnings.push(
              `Step ${idx + 1} (${rawTool}) contained a non-string targetColumn entry; ignored.`,
            );
            continue;
          }
          const trimmed = item.trim();
          if (!trimmed) continue;
          if (exactColSet.has(trimmed)) {
            kept.push(trimmed);
          } else {
            const canonical = lowerToCanonical.get(trimmed.toLowerCase());
            if (canonical) {
              kept.push(canonical);
            } else {
              missing.push(trimmed.slice(0, 80));
            }
          }
        }
        if (missing.length > 0) {
          warnings.push(
            `Step ${idx + 1} (${rawTool}) referenced column(s) not found in dataset schema: ${missing.join(', ')}.`,
          );
        }
        if (kept.length > 0) {
          verifiedColumns = Array.from(new Set(kept));
        }
      }
    }

    validatedSteps.push({
      id: `${planId}_step_${validatedSteps.length + 1}`,
      order: validatedSteps.length + 1,
      description,
      toolName: rawTool,
      reason,
      ...(verifiedColumns ? { targetColumns: verifiedColumns } : {}),
      status: 'pending',
    });
  });

  if (validatedSteps.length === 0) {
    return {
      valid: false,
      error: 'Plan contained no valid tools from AGENT_TOOLS after validation.',
      warnings,
    };
  }

  return {
    valid: true,
    warnings,
    plan: {
      planId,
      objective,
      complexity: 'complex',
      needsPlan: true,
      steps: validatedSteps,
      status: 'planned',
      warnings,
      createdAt,
    },
  };
}

export function clonePlan(plan: AgentPlan): AgentPlan {
  return {
    ...plan,
    warnings: [...plan.warnings],
    ...(plan.decisionHistory
      ? { decisionHistory: plan.decisionHistory.map((d) => ({ ...d })) }
      : {}),
    ...(plan.reflections
      ? { reflections: plan.reflections.map((r) => ({ ...r })) }
      : {}),
    ...(plan.verification
      ? {
          verification: {
            ...plan.verification,
            warnings: [...plan.verification.warnings],
            records: plan.verification.records.map((rec) => ({ ...rec })),
          },
        }
      : {}),
    ...(plan.currentDecision ? { currentDecision: { ...plan.currentDecision } } : {}),
    steps: plan.steps.map((s) => ({
      ...s,
      ...(s.targetColumns ? { targetColumns: [...s.targetColumns] } : {}),
    })),
  };
}

export function recordPlanReflection(
  plan: AgentPlan,
  reflection: ReflectionRecord,
  maxHistory = 16,
): AgentPlan {
  const next = clonePlan(plan);
  const limit = Math.max(1, maxHistory);
  const copy: ReflectionRecord = { ...reflection };
  const combined = [...(next.reflections ?? []), copy];
  next.reflections = combined.length > limit ? combined.slice(-limit) : combined;
  return next;
}

export function updatePlanReflectionRecovery(
  plan: AgentPlan,
  reflectionId: string,
  patch: Partial<
    Pick<ReflectionRecord, 'recoveryAction' | 'recoveryReason' | 'recoveryOutcome'>
  >,
): AgentPlan {
  const next = clonePlan(plan);
  if (!next.reflections) return next;
  const target = next.reflections.find((r) => r.id === reflectionId);
  if (target) {
    if (patch.recoveryAction !== undefined) target.recoveryAction = patch.recoveryAction;
    if (patch.recoveryReason !== undefined) target.recoveryReason = patch.recoveryReason;
    if (patch.recoveryOutcome !== undefined) target.recoveryOutcome = patch.recoveryOutcome;
  }
  return next;
}

export function normalizeSkipReason(
  reason: string | undefined,
  fallback = 'Deemed unnecessary based on intermediate results.',
): string {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  return (trimmed || fallback).slice(0, MAX_SKIP_REASON_LENGTH);
}

export function recordPlanDecision(
  plan: AgentPlan,
  decision: AgentDecisionRecord,
  maxHistory = MAX_DECISION_HISTORY,
): AgentPlan {
  const next = clonePlan(plan);
  const limit = Math.max(1, maxHistory);
  const decisionCopy: AgentDecisionRecord = { ...decision };
  next.currentDecision = decisionCopy;
  const combined = [...(next.decisionHistory ?? []), decisionCopy];
  next.decisionHistory = combined.length > limit ? combined.slice(-limit) : combined;
  return next;
}

export function skipPlanSteps(
  plan: AgentPlan,
  stepIds: readonly string[],
  reason: string,
): { plan: AgentPlan; skippedIds: string[] } {
  const next = clonePlan(plan);
  const idSet = new Set(stepIds);
  const skippedIds: string[] = [];
  const normalizedReason = normalizeSkipReason(reason);

  for (const step of next.steps) {
    if (idSet.has(step.id) && step.status === 'pending') {
      step.status = 'skipped';
      step.skipReason = normalizedReason;
      step.outcomeSummary = `Skipped: ${normalizedReason}`;
      skippedIds.push(step.id);
    }
  }

  return { plan: next, skippedIds };
}

function extractCallColumns(args?: Record<string, unknown>): string[] {
  if (!args) return [];
  const cols: string[] = [];
  for (const key of ['target_column', 'x_column', 'y_column']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      cols.push(val.trim().toLowerCase());
    }
  }
  if (Array.isArray(args.focus_columns)) {
    for (const item of args.focus_columns) {
      if (typeof item === 'string' && item.trim()) {
        cols.push(item.trim().toLowerCase());
      }
    }
  }
  return Array.from(new Set(cols));
}

function extractCallCues(args?: Record<string, unknown>): string[] {
  if (!args) return [];
  const cues: string[] = [];
  for (const key of ['chart_type', 'issue_focus', 'model_kind', 'severity_filter']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim() && val.trim().toLowerCase() !== 'auto') {
      cues.push(val.trim().toLowerCase().replace(/_/g, ' '));
    }
  }
  return Array.from(new Set(cues));
}

function scorePendingStepMatch(
  step: AgentPlanStep,
  callColumns: string[],
  callCues: string[],
): number {
  let score = 0;
  const stepText = `${step.description} ${step.reason}`.toLowerCase();
  const stepCols = (step.targetColumns ?? []).map((c) => c.toLowerCase());

  if (callColumns.length > 0 && stepCols.length > 0) {
    let overlap = 0;
    for (const col of callColumns) {
      if (stepCols.includes(col)) overlap += 1;
    }
    if (overlap > 0) {
      score += overlap * 10;
      // Bonus when the step targets the exact same set of columns
      if (overlap === callColumns.length && overlap === stepCols.length) {
        score += 5;
      }
    } else {
      // Explicit column mismatch: avoid stealing a pending step meant for different columns
      score -= 10;
    }
  } else if (callColumns.length > 0) {
    for (const col of callColumns) {
      if (stepText.includes(col)) score += 4;
    }
  }

  for (const cue of callCues) {
    if (stepText.includes(cue)) {
      score += 3;
    } else {
      const words = cue.split(/\s+/).filter((w) => w.length >= 3);
      for (const word of words) {
        if (stepText.includes(word)) score += 1;
      }
    }
  }

  return score;
}

export function validatePreferredStepReference(
  plan: AgentPlan | undefined,
  preferredStepId: string,
  toolName: AgentToolName,
): { ok: true; step: AgentPlanStep } | { ok: false; error: string } {
  if (!plan) {
    return {
      ok: false,
      error: `Preferred step "${preferredStepId}" cannot be resolved because no active plan exists.`,
    };
  }
  const found = plan.steps.find((s) => s.id === preferredStepId);
  if (!found) {
    return {
      ok: false,
      error: `Preferred step "${preferredStepId}" does not exist in plan "${plan.planId}".`,
    };
  }
  if (found.status !== 'pending') {
    return {
      ok: false,
      error: `Preferred step "${preferredStepId}" is not pending (current status: ${found.status}).`,
    };
  }
  if (found.toolName !== toolName) {
    return {
      ok: false,
      error: `Preferred step "${preferredStepId}" belongs to tool "${found.toolName}", not "${toolName}".`,
    };
  }
  return { ok: true, step: found };
}

/**
 * Shared argument-aware pending step matcher used by both validateOrchestrationDecision()
 * and startPlanStep() so adaptive-step classification stays strictly consistent.
 */
export function findMatchingPendingStep(
  plan: AgentPlan | undefined,
  toolName: AgentToolName,
  callArgs?: Record<string, unknown>,
  preferredStepId?: string,
): AgentPlanStep | undefined {
  if (!plan) return undefined;

  if (preferredStepId) {
    const validated = validatePreferredStepReference(plan, preferredStepId, toolName);
    return validated.ok ? validated.step : undefined;
  }

  const pendingMatches = plan.steps.filter(
    (s) => s.toolName === toolName && s.status === 'pending',
  );
  if (pendingMatches.length === 0) return undefined;

  const callColumns = extractCallColumns(callArgs);
  const callCues = extractCallCues(callArgs);

  if (callColumns.length > 0 || callCues.length > 0) {
    const scored = pendingMatches
      .map((step) => ({
        step,
        score: scorePendingStepMatch(step, callColumns, callCues),
      }))
      .sort((a, b) => b.score - a.score || a.step.order - b.step.order);

    // Do not bind when explicit targetColumns conflict with the call arguments
    return scored[0].score >= 0 ? scored[0].step : undefined;
  }

  return pendingMatches[0];
}

export function startPlanStep(
  plan: AgentPlan,
  toolName: AgentToolName,
  argsSummary: string,
  options?: {
    callArgs?: Record<string, unknown>;
    maxAdaptiveSteps?: number;
    preferredStepId?: string;
  },
): {
  plan: AgentPlan;
  stepId: string | null;
  adaptiveLimitReached?: boolean;
  preferredStepInvalid?: boolean;
  error?: string;
} {
  const next = clonePlan(plan);
  next.status = 'running';

  let target: AgentPlanStep | undefined;

  if (options?.preferredStepId !== undefined) {
    const trimmedPreferred = options.preferredStepId.trim();
    const check = validatePreferredStepReference(next, trimmedPreferred, toolName);
    if (!check.ok) {
      if (!next.warnings.includes(check.error)) {
        next.warnings.push(check.error);
      }
      return {
        plan: next,
        stepId: null,
        preferredStepInvalid: true,
        error: check.error,
      };
    }
    target = check.step;
  } else {
    target = findMatchingPendingStep(next, toolName, options?.callArgs);
  }

  if (!target) {
    const maxAdaptive = Math.max(0, options?.maxAdaptiveSteps ?? MAX_ADAPTIVE_STEPS);
    const adaptiveCount = next.steps.filter((s) => s.adaptive).length;

    if (adaptiveCount >= maxAdaptive) {
      const limitMsg = `Adaptive step limit reached (${maxAdaptive}); skipped adding extra ${toolName} step.`;
      if (!next.warnings.includes(limitMsg)) {
        next.warnings.push(limitMsg);
      }
      return { plan: next, stepId: null, adaptiveLimitReached: true };
    }

    // Allow dynamic adaptation: append a clearly labeled adaptive step
    const newId = `${next.planId}_adaptive_${next.steps.length + 1}`;
    target = {
      id: newId,
      order: next.steps.length + 1,
      description: `Adaptive step: ${toolName} (${argsSummary})`,
      toolName,
      reason: 'Added dynamically by the agent based on earlier tool results.',
      status: 'running',
      adaptive: true,
    };
    next.steps.push(target);
  } else {
    target.status = 'running';
  }

  return { plan: next, stepId: target.id };
}

export function completePlanStep(
  plan: AgentPlan,
  stepId: string,
  outcome: { failed: boolean; outcomeSummary: string; error?: string },
): AgentPlan {
  const next = clonePlan(plan);
  const step = next.steps.find((s) => s.id === stepId);
  if (step) {
    step.status = outcome.failed ? 'failed' : 'completed';
    step.outcomeSummary = outcome.outcomeSummary;
    if (outcome.error) {
      step.error = outcome.error;
    }
  }
  return next;
}

/**
 * Records an invalid tool rejection on the plan: appends an informative warning
 * and marks any matching pending/running planned step as failed.
 */
export function failMatchingPlannedStep(
  plan: AgentPlan,
  invalidToolName: string,
  errorMessage: string,
): { plan: AgentPlan; matched: boolean } {
  const next = clonePlan(plan);
  if (!next.warnings.includes(errorMessage)) {
    next.warnings.push(errorMessage);
  }

  const matchingStep = next.steps.find(
    (s) =>
      (s.status === 'pending' || s.status === 'running') &&
      String(s.toolName) === invalidToolName,
  );

  if (matchingStep) {
    matchingStep.status = 'failed';
    matchingStep.error = errorMessage;
    matchingStep.outcomeSummary = `Failed: ${errorMessage}`;
    return { plan: next, matched: true };
  }

  return { plan: next, matched: false };
}

export function finalizePlan(
  plan: AgentPlan,
  opts: {
    limitReached: boolean;
    executionRounds: number;
    maxRounds: number;
    finalOutcome: string;
    hadErrors?: boolean;
    fatalError?: string;
  },
): AgentPlan {
  const next = clonePlan(plan);
  const rawSkipReason = opts.limitReached
    ? 'Skipped after reaching the maximum execution limit.'
    : opts.fatalError
      ? `Skipped because execution stopped after error: ${opts.fatalError}`
      : 'Skipped because no further execution was performed before finishing.';
  const normalizedSkipReason = normalizeSkipReason(
    rawSkipReason,
    'Skipped because no further execution was performed before finishing.',
  );

  for (const step of next.steps) {
    if (step.status === 'pending' || step.status === 'running') {
      step.status = 'skipped';
      step.skipReason = normalizedSkipReason;
      step.outcomeSummary = normalizedSkipReason;
    }
  }

  const failedCount = next.steps.filter((s) => s.status === 'failed').length;
  const completedCount = next.steps.filter((s) => s.status === 'completed').length;
  const hasAnyError = failedCount > 0 || Boolean(opts.hadErrors) || Boolean(opts.fatalError);

  // Never report 'completed' when zero steps were successfully executed
  if (opts.limitReached) {
    next.status = 'limit_reached';
  } else if (completedCount === 0 && hasAnyError) {
    next.status = 'failed';
  } else if (completedCount === 0) {
    next.status = 'completed_with_errors';
  } else if (hasAnyError) {
    next.status = 'completed_with_errors';
  } else {
    next.status = 'completed';
  }

  next.executionRounds = opts.executionRounds;
  next.maxRounds = opts.maxRounds;
  next.finalOutcome = opts.finalOutcome;
  return next;
}

export function detectToolResultFailure(
  outputJson: Record<string, unknown>,
): { failed: boolean; error?: string } {
  if (outputJson.success === false) {
    return {
      failed: true,
      error: typeof outputJson.error === 'string' ? outputJson.error : 'Tool reported failure.',
    };
  }
  if (typeof outputJson.error === 'string' && outputJson.error.trim().length > 0) {
    return {
      failed: true,
      error: outputJson.error.trim(),
    };
  }
  return { failed: false };
}
