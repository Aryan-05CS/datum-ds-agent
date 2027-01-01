import type {
  AgentToolTrace,
  DatasetProfile,
  InlineChatChart,
  InlineMlSummary,
  RawDataset,
} from '../types';
import type { TrainedMlModel } from '../lib/mlEngine';
import {
  ALLOWED_AGENT_TOOLS,
  DEFAULT_MAX_EXECUTION_ROUNDS,
  DEFAULT_MAX_TOTAL_TOOL_CALLS,
  MAX_ADAPTIVE_STEPS,
  completePlanStep,
  detectToolResultFailure,
  failMatchingPlannedStep,
  finalizePlan,
  isSimpleQuestionCandidate,
  isValidAgentToolName,
  recordPlanDecision,
  recordPlanReflection,
  skipPlanSteps,
  startPlanStep,
  updatePlanReflectionRecovery,
  validateAgentPlan,
  type AgentPlan,
} from './agentPlan';
import {
  buildToolCallSignature,
  validateOrchestrationDecision,
  type ToolExecutionRecord,
} from './dynamicOrchestrator';
import {
  DEFAULT_MAX_RECOVERY_DECISIONS,
  DEFAULT_MAX_RETRIES_PER_SIGNATURE,
  evaluateToolReflection,
  proposeRecoveryDecision,
  validateRecoveryDecision,
  type RecoveryDecision,
  type ReflectionRecord,
} from './selfReflection';
import {
  verifyAgentResult,
  type ExecutedToolArtifact,
  type VerificationSummary,
  type VerifyAgentResultInput,
} from './resultVerification';
import {
  executeLocalAgentTool,
  type AgentToolCall,
  type LocalToolExecutionResult,
} from './localToolExecutor';

export interface SchemaSummaryPayload {
  datasetName: string;
  rowCount: number;
  columnCount: number;
  missingPercent: number;
  duplicateRowCount: number;
  columns: Array<{
    name: string;
    type: string;
    missingPercent: number;
    uniqueCount: number;
  }>;
}

export interface PlanEndpointResponse {
  valid?: boolean;
  needsPlan?: boolean;
  plan?: unknown;
  warnings?: string[];
  error?: string;
}

export interface OrchestrateEndpointResponse {
  status?: 'tool_calls' | 'final';
  calls?: AgentToolCall[];
  steps?: Array<Record<string, unknown>>;
  answer?: string;
  error?: string;
}

export interface DecisionEndpointResponse {
  valid?: boolean;
  decision?: unknown;
  warnings?: string[];
  error?: string;
}

export interface RecoveryEndpointResponse {
  valid?: boolean;
  decision?: unknown;
  warnings?: string[];
  error?: string;
}

export interface AgentRunDependencies {
  requestPlan: (payload: {
    userMessage: string;
    schemaSummary: SchemaSummaryPayload;
  }) => Promise<PlanEndpointResponse>;
  requestDecision?: (payload: {
    userMessage: string;
    schemaSummary: SchemaSummaryPayload;
    plan: AgentPlan;
    executedHistory: ToolExecutionRecord[];
    replaySteps: Array<Record<string, unknown>>;
    round: number;
    remainingCalls: number;
  }) => Promise<DecisionEndpointResponse>;
  requestRecovery?: (payload: {
    userMessage: string;
    schemaSummary: SchemaSummaryPayload;
    plan: AgentPlan;
    reflection: ReflectionRecord;
    reflectionHistory: ReflectionRecord[];
    executedHistory: ToolExecutionRecord[];
    remainingCalls: number;
    recoveryDecisionsUsed: number;
    round: number;
  }) => Promise<RecoveryEndpointResponse>;
  requestOrchestrate: (payload: {
    userMessage: string;
    schemaSummary: SchemaSummaryPayload;
    replaySteps?: Array<Record<string, unknown>>;
    plan?: AgentPlan;
    forceFinalSummary?: boolean;
    limitReached?: boolean;
  }) => Promise<OrchestrateEndpointResponse>;
  executeTool?: (params: {
    call: AgentToolCall;
    dataset: RawDataset;
    profile: DatasetProfile;
  }) => LocalToolExecutionResult;
  verifyResult?: (input: VerifyAgentResultInput) => VerificationSummary;
}

export interface AgentRunResult {
  answer: string;
  plan?: AgentPlan;
  toolTraces: AgentToolTrace[];
  reflections?: ReflectionRecord[];
  recoveryDecisionsUsed?: number;
  verification?: VerificationSummary;
  inlineChart?: InlineChatChart;
  inlineMl?: InlineMlSummary;
  trainedModels: TrainedMlModel[];
  limitReached: boolean;
  hadToolErrors: boolean;
  executionRounds: number;
}

export function buildSchemaSummary(
  dataset: RawDataset,
  profile: DatasetProfile,
): SchemaSummaryPayload {
  return {
    datasetName: dataset.name,
    rowCount: profile.rowCount,
    columnCount: profile.columnCount,
    missingPercent: Number(profile.missingPercent.toFixed(2)),
    duplicateRowCount: profile.duplicateRowCount,
    columns: profile.columns.slice(0, 40).map((c) => ({
      name: c.name,
      type: c.inferredType,
      missingPercent: Number(c.missingPercent.toFixed(1)),
      uniqueCount: c.uniqueCount,
    })),
  };
}

export function createBrowserAgentDependencies(): AgentRunDependencies {
  return {
    async requestPlan(payload) {
      const res = await fetch('/api/agent/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as PlanEndpointResponse;
      if (!res.ok) {
        return {
          valid: false,
          error: data.error || `Planning request failed (${res.status}).`,
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
        };
      }
      return data;
    },
    async requestDecision(payload) {
      const res = await fetch('/api/agent/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as DecisionEndpointResponse;
      if (!res.ok) {
        return {
          valid: false,
          error: data.error || `Decision request failed (${res.status}).`,
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
        };
      }
      return data;
    },
    async requestOrchestrate(payload) {
      const res = await fetch('/api/agent/orchestrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as OrchestrateEndpointResponse;
      if (!res.ok) {
        throw new Error(data.error || `Assistant request failed (${res.status}).`);
      }
      return data;
    },
    executeTool: executeLocalAgentTool,
  };
}

/**
 * Runs the stateless planning + tool-execution + final-summary workflow.
 * Preserves store: false replay semantics and guarantees executeLocalAgentTool()
 * is used without mutating the original RawDataset.
 */
export async function runPlannedAgentTurn(params: {
  question: string;
  dataset: RawDataset;
  profile: DatasetProfile;
  deps: AgentRunDependencies;
  maxRounds?: number;
  maxTotalToolCalls?: number;
  maxAdaptiveSteps?: number;
  maxRetriesPerSignature?: number;
  maxRecoveryDecisions?: number;
  enableRecovery?: boolean;
  onPlanUpdate?: (plan: AgentPlan | null) => void;
  onModelTrained?: (model: TrainedMlModel) => void;
}): Promise<AgentRunResult> {
  const {
    question,
    dataset,
    profile,
    deps,
    maxRounds = DEFAULT_MAX_EXECUTION_ROUNDS,
    maxTotalToolCalls = DEFAULT_MAX_TOTAL_TOOL_CALLS,
    maxAdaptiveSteps = MAX_ADAPTIVE_STEPS,
    maxRetriesPerSignature = DEFAULT_MAX_RETRIES_PER_SIGNATURE,
    maxRecoveryDecisions = DEFAULT_MAX_RECOVERY_DECISIONS,
    enableRecovery = Boolean(deps.requestRecovery),
    onPlanUpdate,
    onModelTrained,
  } = params;

  const toolExecutor = deps.executeTool ?? executeLocalAgentTool;
  const schemaSummary = buildSchemaSummary(dataset, profile);
  const schemaColumns = profile.columns.map((c) => c.name);

  let activePlan: AgentPlan | undefined;

  // Step 1: Decide whether this request benefits from a structured plan
  if (!isSimpleQuestionCandidate(question)) {
    try {
      const planRes = await deps.requestPlan({ userMessage: question, schemaSummary });
      if (planRes.valid !== false && planRes.plan) {
        const validated = validateAgentPlan(planRes.plan, schemaColumns, question);
        if (validated.valid && validated.plan && validated.plan.needsPlan) {
          activePlan = {
            ...validated.plan,
            warnings: Array.from(
              new Set([...(planRes.warnings ?? []), ...validated.warnings]),
            ),
            maxRounds,
          };
          onPlanUpdate?.(activePlan);
        } else {
          activePlan = undefined;
          onPlanUpdate?.(null);
        }
      }
    } catch {
      // Planning failure should not block direct grounded Q&A execution
      activePlan = undefined;
      onPlanUpdate?.(null);
    }
  } else {
    onPlanUpdate?.(null);
  }

  // Step 2: Stateless multi-round function-calling loop (store: false)
  const replaySteps: Array<Record<string, unknown>> = [
    { type: 'user_input', content: [{ type: 'text', text: question }] },
  ];
  const toolTraces: AgentToolTrace[] = [];
  const trainedModels: TrainedMlModel[] = [];
  const executedHistory: ToolExecutionRecord[] = [];
  const executedArtifacts: ExecutedToolArtifact[] = [];
  const reflections: ReflectionRecord[] = [];
  const retryCounts = new Map<string, number>();
  let recoveryDecisionsUsed = 0;
  let inlineChart: InlineChatChart | undefined;
  let inlineMl: InlineMlSummary | undefined;
  let finalAnswer = '';
  let limitReached = false;
  let hadToolErrors = false;
  let fatalError: string | undefined;
  let executionRounds = 0;
  let totalCallsExecuted = 0;
  const effectiveMaxAdaptive = Math.min(maxAdaptiveSteps, maxTotalToolCalls);

  // Step 2A (Phase 2 & 3): Dynamic decision-driven orchestration + bounded self-reflection/recovery
  if (activePlan && deps.requestDecision) {
    let shouldRequestFinalSummary = false;
    let pendingRecovery: { decision: RecoveryDecision; sourceReflectionId: string } | null = null;

    for (let round = 0; round < maxRounds; round++) {
      executionRounds = round + 1;
      const remainingCalls = maxTotalToolCalls - totalCallsExecuted;
      if (remainingCalls <= 0) {
        limitReached = true;
        shouldRequestFinalSummary = true;
        break;
      }

      let decisionToolName: (typeof ALLOWED_AGENT_TOOLS)[number];
      let decisionToolArgs: Record<string, unknown>;
      let decisionTargetStepId: string | undefined;
      let activeRecoverySourceId: string | undefined;

      if (pendingRecovery) {
        const queued = pendingRecovery;
        pendingRecovery = null;
        activeRecoverySourceId = queued.sourceReflectionId;
        decisionToolName = queued.decision.toolName!;
        decisionToolArgs = queued.decision.arguments ?? {};
        decisionTargetStepId = queued.decision.targetStepId;
        activePlan = recordPlanDecision(activePlan, {
          action: 'execute',
          reason: `[Recovery: ${queued.decision.action}] ${queued.decision.reason}`,
          toolName: decisionToolName,
          arguments: decisionToolArgs,
          ...(decisionTargetStepId ? { targetStepId: decisionTargetStepId } : {}),
          adaptive: queued.decision.adaptive ?? queued.decision.action !== 'alternate_tool',
          round: executionRounds,
          createdAt: queued.decision.createdAt,
        });
        onPlanUpdate?.(activePlan);
      } else {
        let decisionRes: DecisionEndpointResponse;
        try {
          decisionRes = await deps.requestDecision({
            userMessage: question,
            schemaSummary,
            plan: activePlan,
            executedHistory,
            replaySteps,
            round: executionRounds,
            remainingCalls,
          });
        } catch (err) {
          hadToolErrors = true;
          fatalError =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : 'Orchestration decision request failed.';
          if (toolTraces.length > 0) {
            finalAnswer = `The assistant stopped early because of an error (${fatalError}). ${toolTraces.length} tool step${toolTraces.length === 1 ? '' : 's'} completed before the interruption and remain available below.`;
          } else {
            finalAnswer = `The assistant could not decide the next step because of an error (${fatalError}).`;
          }
          break;
        }

        // Check server-level rejection or malformed payload
        if (decisionRes.valid === false || !decisionRes.decision) {
          hadToolErrors = true;
          totalCallsExecuted += 1;
          const rejectErr =
            decisionRes.error || 'Orchestrator returned an invalid or malformed decision.';
          activePlan = {
            ...activePlan,
            warnings: Array.from(new Set([...activePlan.warnings, rejectErr])),
          };
          onPlanUpdate?.(activePlan);
          replaySteps.push({
            type: 'function_result',
            call_id: `invalid_dec_${executionRounds}`,
            name: 'orchestrator_decision',
            result: JSON.stringify({ success: false, error: rejectErr }),
          });
          if (round === maxRounds - 1 || totalCallsExecuted >= maxTotalToolCalls) {
            limitReached = true;
            shouldRequestFinalSummary = true;
            break;
          }
          continue;
        }

        const validated = validateOrchestrationDecision(decisionRes.decision, {
          schemaColumns,
          profile,
          plan: activePlan,
          executedHistory,
          maxAdaptiveSteps: effectiveMaxAdaptive,
          round: executionRounds,
        });

        if (!validated.valid || !validated.decision) {
          hadToolErrors = true;
          totalCallsExecuted += 1;
          const rejectErr = validated.error || 'Decision failed safety validation.';
          activePlan = {
            ...activePlan,
            warnings: Array.from(
              new Set([...activePlan.warnings, ...validated.warnings, rejectErr]),
            ),
          };
          onPlanUpdate?.(activePlan);
          replaySteps.push({
            type: 'function_result',
            call_id: `rejected_dec_${executionRounds}`,
            name: 'orchestrator_decision',
            result: JSON.stringify({ success: false, error: rejectErr }),
          });
          if (round === maxRounds - 1 || totalCallsExecuted >= maxTotalToolCalls) {
            limitReached = true;
            shouldRequestFinalSummary = true;
            break;
          }
          continue;
        }

        const decision = validated.decision;
        if (validated.warnings.length > 0) {
          activePlan = {
            ...activePlan,
            warnings: Array.from(new Set([...activePlan.warnings, ...validated.warnings])),
          };
        }

        activePlan = recordPlanDecision(activePlan, decision);
        onPlanUpdate?.(activePlan);

        if (decision.action === 'finish') {
          shouldRequestFinalSummary = true;
          break;
        }

        if (decision.action === 'skip') {
          const skipped = skipPlanSteps(
            activePlan,
            decision.skipStepIds ?? [],
            decision.skipReason ?? decision.reason,
          );
          activePlan = skipped.plan;
          onPlanUpdate?.(activePlan);
          replaySteps.push({
            type: 'function_result',
            call_id: `skip_${executionRounds}`,
            name: 'skip_step',
            result: JSON.stringify({
              skippedStepIds: skipped.skippedIds,
              reason: decision.skipReason ?? decision.reason,
            }),
          });
          if (round === maxRounds - 1) {
            limitReached = true;
            shouldRequestFinalSummary = true;
            break;
          }
          continue;
        }

        decisionToolName = decision.toolName!;
        decisionToolArgs = decision.arguments ?? {};
        decisionTargetStepId = decision.targetStepId;
      }

      // action === 'execute' (shared pathway for planned, dynamic, and recovery executions)
      const toolName = decisionToolName;
      const toolArgs = decisionToolArgs;
      const argsSummary = summarizeCallArgs(toolArgs);
      const argsSignature = buildToolCallSignature(toolName, toolArgs);
      const callId = `dyn_${executionRounds}_${totalCallsExecuted + 1}`;
      totalCallsExecuted += 1;

      const started = startPlanStep(activePlan, toolName, argsSummary, {
        callArgs: toolArgs,
        maxAdaptiveSteps: effectiveMaxAdaptive,
        preferredStepId: decisionTargetStepId,
      });
      activePlan = started.plan;

      if (started.preferredStepInvalid) {
        hadToolErrors = true;
        const prefErr =
          started.error || `Preferred step "${decisionTargetStepId}" is invalid for "${toolName}".`;
        onPlanUpdate?.(activePlan);
        replaySteps.push({
          type: 'function_result',
          call_id: callId,
          name: toolName,
          result: JSON.stringify({ success: false, error: prefErr }),
        });
        if (round === maxRounds - 1 || totalCallsExecuted >= maxTotalToolCalls) {
          limitReached = true;
          shouldRequestFinalSummary = true;
          break;
        }
        continue;
      }

      if (started.adaptiveLimitReached) {
        hadToolErrors = true;
        const adaptiveErr = `Adaptive step limit reached (${effectiveMaxAdaptive}); skipped executing extra "${toolName}" step.`;
        onPlanUpdate?.(activePlan);
        toolTraces.push({
          id: callId,
          toolName,
          argsSummary,
          outcomeSummary: 'Skipped: adaptive step limit reached',
        });
        replaySteps.push({
          type: 'function_result',
          call_id: callId,
          name: toolName,
          result: JSON.stringify({ success: false, error: adaptiveErr }),
        });
        if (round === maxRounds - 1 || totalCallsExecuted >= maxTotalToolCalls) {
          limitReached = true;
          shouldRequestFinalSummary = true;
          break;
        }
        continue;
      }

      const stepId = started.stepId ?? undefined;
      onPlanUpdate?.(activePlan);

      const call: AgentToolCall = { id: callId, name: toolName, arguments: toolArgs };

      let latestReflection: ReflectionRecord | undefined;
      let latestExecFailed = false;

      try {
        const executed = toolExecutor({ call, dataset, profile });
        const failure = detectToolResultFailure(executed.outputJson);
        latestExecFailed = failure.failed;
        if (failure.failed) hadToolErrors = true;

        latestReflection = evaluateToolReflection({
          toolName,
          args: toolArgs,
          argsSignature,
          round: executionRounds,
          outputJson: executed.outputJson,
          executedHistory,
          inlineChartPresent: Boolean(executed.inlineChart),
          inlineMlPresent: Boolean(executed.inlineMl),
          outcomeSummary: executed.trace.outcomeSummary,
        });

        toolTraces.push(executed.trace);
        if (executed.inlineChart) inlineChart = executed.inlineChart;
        if (executed.inlineMl) inlineMl = executed.inlineMl;
        if (executed.trainedModel) {
          trainedModels.push(executed.trainedModel);
          onModelTrained?.(executed.trainedModel);
        }

        executedHistory.push({
          id: callId,
          toolName,
          argsSignature,
          argsSummary,
          failed: failure.failed,
          outcomeSummary: executed.trace.outcomeSummary,
          round: executionRounds,
        });
        executedArtifacts.push({
          id: callId,
          toolName,
          args: { ...toolArgs },
          round: executionRounds,
          failed: failure.failed,
          error: failure.error,
          outputJson: executed.outputJson,
          inlineChart: executed.inlineChart,
          inlineMl: executed.inlineMl,
        });

        if (stepId) {
          activePlan = completePlanStep(activePlan, stepId, {
            failed: failure.failed,
            outcomeSummary: executed.trace.outcomeSummary,
            error: failure.error,
          });
        }

        replaySteps.push({
          type: 'function_call',
          id: callId,
          name: toolName,
          arguments: toolArgs,
        });
        replaySteps.push({
          type: 'function_result',
          call_id: callId,
          name: toolName,
          result: JSON.stringify(executed.outputJson),
        });
      } catch (err) {
        hadToolErrors = true;
        latestExecFailed = true;
        const errMsg = err instanceof Error ? err.message : 'Unexpected tool execution error.';

        latestReflection = evaluateToolReflection({
          toolName,
          args: toolArgs,
          argsSignature,
          round: executionRounds,
          outputJson: null,
          executedHistory,
          thrownError: errMsg,
        });

        toolTraces.push({
          id: callId,
          toolName,
          argsSummary,
          outcomeSummary: `Failed: ${errMsg}`,
        });
        executedHistory.push({
          id: callId,
          toolName,
          argsSignature,
          argsSummary,
          failed: true,
          outcomeSummary: `Failed: ${errMsg}`,
          round: executionRounds,
        });
        executedArtifacts.push({
          id: callId,
          toolName,
          args: { ...toolArgs },
          round: executionRounds,
          failed: true,
          error: errMsg,
          outputJson: null,
        });
        if (stepId) {
          activePlan = completePlanStep(activePlan, stepId, {
            failed: true,
            outcomeSummary: `Failed: ${errMsg}`,
            error: errMsg,
          });
        }
        replaySteps.push({
          type: 'function_result',
          call_id: callId,
          name: toolName,
          result: JSON.stringify({ success: false, error: errMsg }),
        });
      }

      // Record reflection outcome for a recovery action that just finished
      if (activeRecoverySourceId) {
        const outcomeStatus = latestExecFailed ? 'failed' : 'succeeded';
        activePlan = updatePlanReflectionRecovery(activePlan, activeRecoverySourceId, {
          recoveryOutcome: outcomeStatus,
        });
        const srcRef = reflections.find((r) => r.id === activeRecoverySourceId);
        if (srcRef) srcRef.recoveryOutcome = outcomeStatus;
      }

      if (latestReflection) {
        reflections.push(latestReflection);
        activePlan = recordPlanReflection(activePlan, latestReflection);
      }
      onPlanUpdate?.(activePlan);

      // Evaluate bounded recovery when enabled and recommended by reflection
      if (enableRecovery && latestReflection?.recoveryRecommended) {
        const budgetExhausted =
          totalCallsExecuted >= maxTotalToolCalls || round === maxRounds - 1;

        if (budgetExhausted) {
          const stopReason =
            totalCallsExecuted >= maxTotalToolCalls
              ? `Total tool-call budget reached (${maxTotalToolCalls}); cannot execute recovery.`
              : `Maximum execution rounds reached (${maxRounds}); cannot execute recovery.`;
          latestReflection.recoveryAction = 'stop';
          latestReflection.recoveryReason = stopReason;
          latestReflection.recoveryOutcome = 'stopped';
          activePlan = updatePlanReflectionRecovery(activePlan, latestReflection.id, {
            recoveryAction: 'stop',
            recoveryReason: stopReason,
            recoveryOutcome: 'stopped',
          });
          activePlan = {
            ...activePlan,
            warnings: Array.from(new Set([...activePlan.warnings, stopReason])),
          };
          onPlanUpdate?.(activePlan);
          limitReached = true;
          shouldRequestFinalSummary = true;
          break;
        }

        const recoveryCtx = {
          schemaColumns,
          profile,
          plan: activePlan,
          executedHistory,
          reflectionHistory: reflections,
          retryCounts,
          recoveryDecisionsUsed,
          totalCallsExecuted,
          maxTotalToolCalls,
          maxAdaptiveSteps: effectiveMaxAdaptive,
          maxRetriesPerSignature,
          maxRecoveryDecisions,
          round: executionRounds,
        };

        let rawRecoveryCandidate: unknown = null;
        let recoveryRequestError: string | undefined;

        if (deps.requestRecovery) {
          try {
            const recRes = await deps.requestRecovery({
              userMessage: question,
              schemaSummary,
              plan: activePlan,
              reflection: latestReflection,
              reflectionHistory: reflections,
              executedHistory,
              remainingCalls: maxTotalToolCalls - totalCallsExecuted,
              recoveryDecisionsUsed,
              round: executionRounds,
            });
            if (recRes.valid === false || !recRes.decision) {
              recoveryRequestError =
                recRes.error || 'Recovery evaluator returned an invalid or malformed response.';
            } else {
              rawRecoveryCandidate = recRes.decision;
            }
          } catch (err) {
            recoveryRequestError =
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : 'Recovery decision request failed.';
          }
        } else {
          rawRecoveryCandidate = proposeRecoveryDecision(
            latestReflection,
            recoveryCtx,
            toolArgs,
          );
        }

        if (recoveryRequestError) {
          hadToolErrors = true;
          latestReflection.recoveryOutcome = 'failed';
          latestReflection.recoveryReason = recoveryRequestError;
          activePlan = updatePlanReflectionRecovery(activePlan, latestReflection.id, {
            recoveryOutcome: 'failed',
            recoveryReason: recoveryRequestError,
          });
          activePlan = {
            ...activePlan,
            warnings: Array.from(new Set([...activePlan.warnings, recoveryRequestError])),
          };
          onPlanUpdate?.(activePlan);
          replaySteps.push({
            type: 'function_result',
            call_id: `rec_err_${executionRounds}`,
            name: 'recovery_decision',
            result: JSON.stringify({ success: false, error: recoveryRequestError }),
          });
        } else if (rawRecoveryCandidate) {
          const validatedRec = validateRecoveryDecision(rawRecoveryCandidate, recoveryCtx);
          if (!validatedRec.valid || !validatedRec.decision) {
            hadToolErrors = true;
            const invalidRecMsg =
              validatedRec.error || 'Recovery decision failed validation.';
            latestReflection.recoveryOutcome = 'failed';
            latestReflection.recoveryReason = invalidRecMsg;
            activePlan = updatePlanReflectionRecovery(activePlan, latestReflection.id, {
              recoveryOutcome: 'failed',
              recoveryReason: invalidRecMsg,
            });
            activePlan = {
              ...activePlan,
              warnings: Array.from(
                new Set([
                  ...activePlan.warnings,
                  ...validatedRec.warnings,
                  invalidRecMsg,
                ]),
              ),
            };
            onPlanUpdate?.(activePlan);
            replaySteps.push({
              type: 'function_result',
              call_id: `rec_rejected_${executionRounds}`,
              name: 'recovery_decision',
              result: JSON.stringify({ success: false, error: invalidRecMsg }),
            });
          } else {
            const recDec = validatedRec.decision;
            latestReflection.recoveryAction = recDec.action;
            latestReflection.recoveryReason = recDec.reason;
            activePlan = updatePlanReflectionRecovery(activePlan, latestReflection.id, {
              recoveryAction: recDec.action,
              recoveryReason: recDec.reason,
            });

            if (recDec.action === 'stop') {
              latestReflection.recoveryOutcome = 'stopped';
              activePlan = updatePlanReflectionRecovery(activePlan, latestReflection.id, {
                recoveryOutcome: 'stopped',
              });
              activePlan = {
                ...activePlan,
                warnings: Array.from(new Set([...activePlan.warnings, recDec.reason])),
              };
              if (/limit|budget|exhausted/i.test(recDec.reason)) {
                limitReached = true;
              }
              onPlanUpdate?.(activePlan);
              shouldRequestFinalSummary = true;
              break;
            }

            if (recDec.action === 'finish') {
              latestReflection.recoveryOutcome = 'skipped';
              activePlan = updatePlanReflectionRecovery(activePlan, latestReflection.id, {
                recoveryOutcome: 'skipped',
              });
              onPlanUpdate?.(activePlan);
              shouldRequestFinalSummary = true;
              break;
            }

            // Active recovery execution (retry | alternate_tool | adapt_plan) queued for next loop round
            recoveryDecisionsUsed += 1;
            activePlan = {
              ...activePlan,
              recoveryDecisionsUsed,
            };
            if (recDec.action === 'retry' && recDec.toolName) {
              const retrySig = buildToolCallSignature(recDec.toolName, recDec.arguments ?? {});
              retryCounts.set(retrySig, (retryCounts.get(retrySig) ?? 0) + 1);
            }
            onPlanUpdate?.(activePlan);
            pendingRecovery = {
              decision: recDec,
              sourceReflectionId: latestReflection.id,
            };
          }
        }
      }

      if (totalCallsExecuted >= maxTotalToolCalls || round === maxRounds - 1) {
        limitReached = true;
        shouldRequestFinalSummary = true;
        break;
      }
    }

    if (shouldRequestFinalSummary && !finalAnswer) {
      try {
        const summaryRes = await deps.requestOrchestrate({
          userMessage: question,
          schemaSummary,
          replaySteps,
          plan: activePlan,
          forceFinalSummary: true,
          limitReached,
        });
        finalAnswer =
          typeof summaryRes.answer === 'string' && summaryRes.answer.trim()
            ? summaryRes.answer.trim()
            : '';
      } catch (err) {
        hadToolErrors = true;
        const errDetail = err instanceof Error ? err.message : 'unknown error';
        fatalError = errDetail;
        finalAnswer = toolTraces.length > 0
          ? `Completed ${toolTraces.length} step${toolTraces.length === 1 ? '' : 's'}, but failed to generate a final summary (${errDetail}). Review the actual outcomes above.`
          : `Could not generate a final summary (${errDetail}).`;
      }
    }
  } else {
    // Step 2B (Phase 1 / simple questions / fallback): Stateless function-calling loop
    for (let round = 0; round < maxRounds; round++) {
    executionRounds = round + 1;
    let orchestrateRes: OrchestrateEndpointResponse;

    try {
      orchestrateRes = await deps.requestOrchestrate({
        userMessage: question,
        schemaSummary,
        replaySteps: round === 0 ? undefined : replaySteps,
        plan: activePlan,
        forceFinalSummary: false,
        limitReached: false,
      });
    } catch (err) {
      hadToolErrors = true;
      fatalError =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : 'Orchestration request failed unexpectedly.';

      // If nothing has been planned or executed yet, surface the error directly
      if (!activePlan && toolTraces.length === 0) {
        throw new Error(fatalError);
      }

      if (toolTraces.length > 0) {
        finalAnswer = `The assistant stopped early because of an error (${fatalError}). ${toolTraces.length} tool step${toolTraces.length === 1 ? '' : 's'} completed before the interruption and remain available below.`;
      } else {
        finalAnswer = `The assistant could not execute the planned analysis because of an error (${fatalError}).`;
      }
      break;
    }

    if (
      orchestrateRes.status === 'tool_calls' &&
      Array.isArray(orchestrateRes.calls) &&
      orchestrateRes.calls.length > 0
    ) {
      if (Array.isArray(orchestrateRes.steps)) {
        replaySteps.push(...orchestrateRes.steps);
      }

      const remainingBudget = maxTotalToolCalls - totalCallsExecuted;
      const callsToProcess = orchestrateRes.calls.slice(0, Math.max(0, remainingBudget));
      const droppedDueToCallBudget = orchestrateRes.calls.length > callsToProcess.length;

      for (const call of callsToProcess) {
        totalCallsExecuted += 1;

        if (!isValidAgentToolName(call.name)) {
          hadToolErrors = true;
          const errMsg = `Invalid tool "${call.name}". Allowed tools are: ${ALLOWED_AGENT_TOOLS.join(', ')}.`;
          if (activePlan) {
            const failed = failMatchingPlannedStep(activePlan, call.name, errMsg);
            activePlan = failed.plan;
            onPlanUpdate?.(activePlan);
          }
          toolTraces.push({
            id: call.id,
            toolName: 'profile_dataset',
            argsSummary: `blocked invalid tool: ${call.name}`,
            outcomeSummary: 'Rejected: not in AGENT_TOOLS',
          });
          replaySteps.push({
            type: 'function_result',
            call_id: call.id,
            name: call.name,
            result: JSON.stringify({ success: false, error: errMsg }),
          });
          continue;
        }

        const argsSummary = summarizeCallArgs(call.arguments);
        let stepId: string | undefined;
        if (activePlan) {
          const started = startPlanStep(activePlan, call.name, argsSummary, {
            callArgs: call.arguments,
            maxAdaptiveSteps: Math.min(maxAdaptiveSteps, maxTotalToolCalls),
          });
          activePlan = started.plan;
          if (started.adaptiveLimitReached) {
            hadToolErrors = true;
            const adaptiveErr = `Adaptive step limit reached (${Math.min(maxAdaptiveSteps, maxTotalToolCalls)}); skipped executing extra "${call.name}" step.`;
            onPlanUpdate?.(activePlan);
            toolTraces.push({
              id: call.id,
              toolName: call.name,
              argsSummary,
              outcomeSummary: 'Skipped: adaptive step limit reached',
            });
            replaySteps.push({
              type: 'function_result',
              call_id: call.id,
              name: call.name,
              result: JSON.stringify({ success: false, error: adaptiveErr }),
            });
            continue;
          }
          stepId = started.stepId ?? undefined;
          onPlanUpdate?.(activePlan);
        }

        try {
          const executed = toolExecutor({ call, dataset, profile });
          const failure = detectToolResultFailure(executed.outputJson);
          if (failure.failed) {
            hadToolErrors = true;
          }

          const stepReflection = evaluateToolReflection({
            toolName: call.name,
            args: call.arguments,
            round: executionRounds,
            outputJson: executed.outputJson,
            executedHistory,
            inlineChartPresent: Boolean(executed.inlineChart),
            inlineMlPresent: Boolean(executed.inlineMl),
            outcomeSummary: executed.trace.outcomeSummary,
          });
          reflections.push(stepReflection);
          executedHistory.push({
            id: call.id,
            toolName: call.name,
            argsSignature: buildToolCallSignature(call.name, call.arguments),
            argsSummary,
            failed: failure.failed,
            outcomeSummary: executed.trace.outcomeSummary,
            round: executionRounds,
          });
          executedArtifacts.push({
            id: call.id,
            toolName: call.name,
            args: { ...(call.arguments ?? {}) },
            round: executionRounds,
            failed: failure.failed,
            error: failure.error,
            outputJson: executed.outputJson,
            inlineChart: executed.inlineChart,
            inlineMl: executed.inlineMl,
          });

          toolTraces.push(executed.trace);
          if (executed.inlineChart) inlineChart = executed.inlineChart;
          if (executed.inlineMl) inlineMl = executed.inlineMl;
          if (executed.trainedModel) {
            trainedModels.push(executed.trainedModel);
            onModelTrained?.(executed.trainedModel);
          }

          if (activePlan) {
            activePlan = recordPlanReflection(activePlan, stepReflection);
            if (stepId) {
              activePlan = completePlanStep(activePlan, stepId, {
                failed: failure.failed,
                outcomeSummary: executed.trace.outcomeSummary,
                error: failure.error,
              });
            }
            onPlanUpdate?.(activePlan);
          }

          replaySteps.push({
            type: 'function_result',
            call_id: call.id,
            name: call.name,
            result: JSON.stringify(executed.outputJson),
          });
        } catch (err) {
          hadToolErrors = true;
          const errMsg = err instanceof Error ? err.message : 'Unexpected tool execution error.';
          const stepReflection = evaluateToolReflection({
            toolName: call.name,
            args: call.arguments,
            round: executionRounds,
            outputJson: null,
            executedHistory,
            thrownError: errMsg,
          });
          reflections.push(stepReflection);
          executedHistory.push({
            id: call.id,
            toolName: call.name,
            argsSignature: buildToolCallSignature(call.name, call.arguments),
            argsSummary,
            failed: true,
            outcomeSummary: `Failed: ${errMsg}`,
            round: executionRounds,
          });
          executedArtifacts.push({
            id: call.id,
            toolName: call.name,
            args: { ...(call.arguments ?? {}) },
            round: executionRounds,
            failed: true,
            error: errMsg,
            outputJson: null,
          });

          toolTraces.push({
            id: call.id,
            toolName: call.name,
            argsSummary,
            outcomeSummary: `Failed: ${errMsg}`,
          });
          if (activePlan) {
            activePlan = recordPlanReflection(activePlan, stepReflection);
            if (stepId) {
              activePlan = completePlanStep(activePlan, stepId, {
                failed: true,
                outcomeSummary: `Failed: ${errMsg}`,
                error: errMsg,
              });
            }
            onPlanUpdate?.(activePlan);
          }
          replaySteps.push({
            type: 'function_result',
            call_id: call.id,
            name: call.name,
            result: JSON.stringify({ success: false, error: errMsg }),
          });
        }
      }

      if (droppedDueToCallBudget || totalCallsExecuted >= maxTotalToolCalls) {
        limitReached = true;
        break;
      }

      // If this was the final allowed round, break to invoke forced final summary
      if (round === maxRounds - 1) {
        limitReached = true;
        break;
      }
      continue;
    }

    finalAnswer =
      typeof orchestrateRes.answer === 'string' && orchestrateRes.answer.trim()
        ? orchestrateRes.answer.trim()
        : 'Analysis complete.';
    break;
    }
  }

  // Step 3: Guarantee Gemini gets a final summary turn if execution limit was reached
  if (limitReached && !finalAnswer) {
    try {
      const summaryRes = await deps.requestOrchestrate({
        userMessage: question,
        schemaSummary,
        replaySteps,
        plan: activePlan,
        forceFinalSummary: true,
        limitReached: true,
      });
      finalAnswer =
        typeof summaryRes.answer === 'string' && summaryRes.answer.trim()
          ? summaryRes.answer.trim()
          : '';
    } catch (err) {
      hadToolErrors = true;
      const errDetail = err instanceof Error ? err.message : 'unknown error';
      finalAnswer = `Reached the maximum execution limit (${maxRounds} rounds / ${maxTotalToolCalls} tool calls) and could not generate a final summary (${errDetail}). Review the executed step outcomes above.`;
    }

    if (!finalAnswer) {
      finalAnswer = `Reached the maximum execution limit (${maxRounds} rounds / ${maxTotalToolCalls} tool calls). Some planned steps were skipped; review the completed tool outcomes above.`;
    }
  }

  if (!finalAnswer) {
    finalAnswer = hadToolErrors
      ? 'One or more analysis tools encountered errors, and no final summary was returned. Please check the step outcomes above.'
      : 'Analysis finished, but no summary text was returned.';
  }

  // Step 4 (Phase 4): Single read-only Result Verification pass before presenting final answer
  let verification: VerificationSummary | undefined;
  const verifier = deps.verifyResult ?? verifyAgentResult;
  try {
    verification = verifier({
      finalAnswer,
      evidence: {
        artifacts: executedArtifacts,
        executedHistory,
        reflections,
        inlineChart,
        inlineMl,
        profile,
        schemaColumns,
      },
      hadToolErrors,
    });
  } catch (verErr) {
    const verErrMsg =
      verErr instanceof Error && verErr.message.trim()
        ? verErr.message.trim()
        : 'Result verification encountered an unexpected error.';
    verification = {
      overallStatus: 'unverified',
      verifiedCount: 0,
      partiallyVerifiedCount: 0,
      unverifiedCount: 1,
      contradictedCount: 0,
      records: [
        {
          id: `ver_err_${Date.now()}`,
          category: 'evidence',
          status: 'unverified',
          severity: 'warning',
          description: 'Result verification did not complete',
          evidence: verErrMsg,
          explanation: `Verification could not finish (${verErrMsg}); previously completed tool results remain preserved.`,
          createdAt: new Date().toISOString(),
        },
      ],
      warnings: [`Result verification failed safely: ${verErrMsg}`],
      limitationNote:
        'Verification failed before completing checks; tool outputs and charts remain unchanged.',
      verifiedAt: new Date().toISOString(),
    };
  }

  if (activePlan) {
    const failedCount = activePlan.steps.filter((s) => s.status === 'failed').length;
    const completedCount = activePlan.steps.filter((s) => s.status === 'completed').length;
    const skippedPendingCount = activePlan.steps.filter(
      (s) => s.status === 'skipped' || s.status === 'pending' || s.status === 'running',
    ).length;
    let finalOutcome: string;

    if (limitReached) {
      finalOutcome = `Execution limit reached after ${executionRounds} round${executionRounds === 1 ? '' : 's'} (${completedCount} completed, ${failedCount} failed). Remaining steps were skipped.`;
    } else if (fatalError) {
      finalOutcome = `Stopped after error: ${fatalError} (${completedCount} completed, ${failedCount} failed${skippedPendingCount > 0 ? `, ${skippedPendingCount} skipped` : ''}).`;
    } else if (completedCount === 0 && (failedCount > 0 || hadToolErrors)) {
      finalOutcome = `Failed: ${failedCount} step${failedCount === 1 ? '' : 's'} failed and zero steps completed.`;
    } else if (completedCount === 0) {
      finalOutcome = `No planned steps were executed (${skippedPendingCount} skipped).`;
    } else if (failedCount > 0 || hadToolErrors) {
      finalOutcome = `Completed with errors: ${completedCount} completed, ${failedCount} failed${skippedPendingCount > 0 ? `, ${skippedPendingCount} skipped` : ''}.`;
    } else {
      finalOutcome = `Completed ${completedCount} step${completedCount === 1 ? '' : 's'} based on actual dataset results.`;
    }

    activePlan = {
      ...activePlan,
      verification,
      warnings:
        verification && verification.warnings.length > 0
          ? Array.from(new Set([...activePlan.warnings, ...verification.warnings]))
          : activePlan.warnings,
    };

    activePlan = finalizePlan(activePlan, {
      limitReached,
      executionRounds,
      maxRounds,
      finalOutcome,
      hadErrors: hadToolErrors,
      fatalError,
    });
    onPlanUpdate?.(activePlan);
  }

  return {
    answer: finalAnswer,
    plan: activePlan,
    toolTraces,
    reflections: reflections.length > 0 ? reflections : undefined,
    recoveryDecisionsUsed,
    verification,
    inlineChart,
    inlineMl,
    trainedModels,
    limitReached,
    hadToolErrors,
    executionRounds,
  };
}

function summarizeCallArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return 'default';
  const entries = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`);
  return entries.length > 0 ? entries.join(' · ').slice(0, 80) : 'default';
}
