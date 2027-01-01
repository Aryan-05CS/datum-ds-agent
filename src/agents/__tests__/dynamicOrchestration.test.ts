import assert from 'node:assert/strict';
import {
  MAX_DECISION_HISTORY,
  MAX_SKIP_REASON_LENGTH,
  finalizePlan,
  findMatchingPendingStep,
  recordPlanDecision,
  skipPlanSteps,
  startPlanStep,
  validateAgentPlan,
} from '../agentPlan.ts';
import {
  buildToolCallSignature,
  validateOrchestrationDecision,
  type ToolExecutionRecord,
} from '../dynamicOrchestrator.ts';
import { runPlannedAgentTurn, type AgentRunDependencies } from '../agentRunner.ts';
import { parseCsvText, profileDataset } from '../../lib/analytics.ts';
import type { RawDataset } from '../../types.ts';

function buildFixtureDataset(): { dataset: RawDataset; profile: ReturnType<typeof profileDataset> } {
  const rows = [
    'order_id,quantity,unit_price,discount,revenue,region',
    '1,2,10,0,20,North',
    '2,5,12,2,58,South',
    '3,1,20,0,20,East',
    '4,4,15,3,57,West',
    '5,3,18,1,53,North',
    '6,6,11,4,62,South',
    '7,2,25,2,48,East',
    '8,5,14,1,69,West',
    '9,3,22,0,66,North',
    '10,4,16,2,62,South',
    '11,2,19,1,37,East',
    '12,7,10,3,67,West',
    '13,1,30,0,30,North',
    '14,3,17,2,49,South',
    '15,5,13,1,64,East',
    '16,4,21,3,81,West',
    '17,6,12,2,70,North',
    '18,2,24,1,47,South',
    '19,3,16,0,48,East',
    '20,5,15,2,73,West',
    '20,5,15,2,73,West', // duplicate
    '21,,15,1,30,North', // missing quantity
  ].join('\n');

  const dataset = parseCsvText(rows, {
    name: 'dyn_orders.csv',
    sizeBytes: rows.length,
    sourceKind: 'sample',
  });
  return { dataset, profile: profileDataset(dataset) };
}

const results: Array<{ name: string; status: 'PASS' | 'FAIL'; error?: string }> = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
    console.log(`PASS  ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, status: 'FAIL', error: message });
    console.error(`FAIL  ${name}\n      ${message}`);
  }
}

async function main() {
  const { dataset, profile } = buildFixtureDataset();
  const originalRowsSnapshot = JSON.stringify(dataset.rows);
  const schemaCols = profile.columns.map((c) => c.name);

  // 1. Selects next tool based on actual profiling results
  await test('1. Selects next tool based on actual profiling results', async () => {
    let sawMissingnessInDecision = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_p1',
            needsPlan: true,
            objective: 'Understand dataset and check quality issues',
            steps: [
              { description: 'Profile dataset schema', toolName: 'profile_dataset', reason: 'Inspect structure' },
              { description: 'Audit data quality', toolName: 'inspect_data_quality', reason: 'Check nulls/duplicates' },
            ],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'profile_dataset',
              arguments: {},
              reason: 'Need real schema and missing counts before deciding further steps.',
            },
          };
        }
        const profResult = payload.replaySteps.find(
          (s) => s.type === 'function_result' && s.name === 'profile_dataset',
        );
        if (profResult && typeof profResult.result === 'string') {
          const parsed = JSON.parse(profResult.result) as { duplicateRowCount?: number };
          sawMissingnessInDecision = parsed.duplicateRowCount === 1;
        }
        if (payload.executedHistory.length === 1) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'inspect_data_quality',
              arguments: { severity_filter: 'all' },
              reason: 'Profile revealed 1 duplicate row and missing quantity; audit quality now.',
            },
          };
        }
        return {
          valid: true,
          decision: {
            action: 'finish',
            reason: 'Both profiling and quality audit completed with sufficient evidence.',
          },
        };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Found 1 duplicate row and 1 missing quantity value.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Inspect this dataset and audit any data quality issues',
      dataset,
      profile,
      deps,
    });
    assert.equal(sawMissingnessInDecision, true);
    assert.equal(res.plan?.status, 'completed');
    assert.equal(res.plan?.decisionHistory?.length, 3);
    assert.equal(res.toolTraces.length, 2);
  });

  // 2. Skips unnecessary planned step with explicit reason
  await test('2. Skips unnecessary planned step with explicit reason', async () => {
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_skip',
            needsPlan: true,
            objective: 'Profile dataset and optionally propose cleaning',
            steps: [
              { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect structure' },
              { description: 'Propose cleaning SQL', toolName: 'propose_cleaning', reason: 'Optional fixes' },
            ],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'profile_dataset',
              arguments: {},
              reason: 'Start by profiling the schema.',
            },
          };
        }
        const pendingClean = payload.plan.steps.find(
          (s) => s.toolName === 'propose_cleaning' && s.status === 'pending',
        );
        if (pendingClean) {
          return {
            valid: true,
            decision: {
              action: 'skip',
              skipStepIds: [pendingClean.id],
              reason: 'User only asked for inspection, not cleaning changes.',
              skipReason: 'Cleaning not requested after inspecting dataset.',
            },
          };
        }
        return {
          valid: true,
          decision: { action: 'finish', reason: 'All needed evidence gathered.' },
        };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Dataset profiled; cleaning step skipped.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Inspect and summarize this dataset without changing it',
      dataset,
      profile,
      deps,
    });
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.equal(res.plan?.steps[1].status, 'skipped');
    assert.ok(res.plan?.steps[1].skipReason?.includes('Cleaning not requested'));
    assert.equal(res.plan?.status, 'completed');
  });

  // 3. Changes execution order when intermediate results justify it
  await test('3. Changes execution order based on dynamic decisions', async () => {
    const orderExecuted: string[] = [];
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_reorder',
            needsPlan: true,
            objective: 'Plot chart and audit quality',
            steps: [
              { description: 'Plot revenue histogram', toolName: 'run_eda_and_chart', reason: 'Explore', targetColumns: ['revenue'] },
              { description: 'Audit quality', toolName: 'inspect_data_quality', reason: 'Check anomalies' },
            ],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          orderExecuted.push('inspect_data_quality');
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'inspect_data_quality',
              arguments: { severity_filter: 'all' },
              targetStepId: 'dyn_reorder_step_2',
              reason: 'Check data quality before plotting to avoid misleading charts.',
            },
          };
        }
        if (payload.executedHistory.length === 1) {
          orderExecuted.push('run_eda_and_chart');
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'run_eda_and_chart',
              arguments: { chart_type: 'histogram', x_column: 'revenue' },
              targetStepId: 'dyn_reorder_step_1',
              reason: 'Now plot revenue distribution after verifying data quality.',
            },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Both steps complete.' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Audited quality first, then plotted revenue histogram.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Plot revenue and audit data quality',
      dataset,
      profile,
      deps,
    });
    assert.deepEqual(orderExecuted, ['inspect_data_quality', 'run_eda_and_chart']);
    assert.ok(res.plan?.steps.every((s) => s.status === 'completed'));
    assert.ok(res.inlineChart && res.inlineChart.chartType === 'histogram');
  });

  // 4. Adds a bounded adaptive step after discovering an issue
  await test('4. Adds a bounded adaptive step after discovering a relevant issue', async () => {
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_adapt',
            needsPlan: true,
            objective: 'Audit data quality',
            steps: [
              { description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Find issues' },
            ],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'inspect_data_quality',
              arguments: { severity_filter: 'all' },
              reason: 'Run quality audit first.',
            },
          };
        }
        if (payload.executedHistory.length === 1) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'propose_cleaning',
              arguments: { issue_focus: 'duplicates and missing quantity' },
              adaptive: true,
              reason: 'Quality audit found 1 duplicate and 1 missing value; propose safe SQL fixes.',
            },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Audit and adaptive proposals done.' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Added safe cleaning proposals after quality audit found issues.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit data quality and respond appropriately',
      dataset,
      profile,
      deps,
    });
    assert.equal(res.plan?.steps.length, 2);
    assert.equal(res.plan?.steps[1].adaptive, true);
    assert.equal(res.plan?.steps[1].toolName, 'propose_cleaning');
    assert.equal(res.plan?.steps[1].status, 'completed');
    assert.equal(res.plan?.status, 'completed');
  });

  // 5. Finishes when sufficient evidence exists
  await test('5. Finishes cleanly when sufficient evidence exists', async () => {
    let summaryCalled = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_finish',
            needsPlan: true,
            objective: 'Inspect quality and summarize',
            steps: [
              { description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Gather metrics' },
            ],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'inspect_data_quality', arguments: {}, reason: 'Check quality.' },
          };
        }
        return {
          valid: true,
          decision: {
            action: 'finish',
            reason: 'Quality audit returned all metrics needed.',
            evidenceSummary: '1 duplicate row, 1 missing cell.',
          },
        };
      },
      async requestOrchestrate(payload) {
        summaryCalled = Boolean(payload.forceFinalSummary);
        return { status: 'final', answer: 'Finished with 1 duplicate row and 1 missing cell.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit data quality and summarize results',
      dataset,
      profile,
      deps,
    });
    assert.equal(summaryCalled, true);
    assert.equal(res.plan?.currentDecision?.action, 'finish');
    assert.equal(res.plan?.status, 'completed');
  });

  // 6. Rejects invalid tool name in decision
  await test('6. Rejects invalid tool name, records warning, counts toward limit, and recovers', async () => {
    let decRound = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_bad_tool',
            needsPlan: true,
            objective: 'Inspect dataset safely',
            steps: [{ description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Check schema' }],
          },
        };
      },
      async requestDecision() {
        decRound += 1;
        if (decRound === 1) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'drop_table', arguments: {}, reason: 'Invalid tool' },
          };
        }
        if (decRound === 2) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'profile_dataset', arguments: {}, reason: 'Recover with valid tool' },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Recovered cleanly.' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Recovered after invalid tool rejection.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit dataset safely',
      dataset,
      profile,
      deps,
    });
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
    assert.ok(res.plan?.warnings.some((w) => w.includes('drop_table')));
    assert.equal(res.toolTraces.length, 1);
  });

  // 7. Rejects invalid dataset columns in decision arguments
  await test('7. Rejects non-existent dataset columns in decision arguments', () => {
    const badCol = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'train_ml_model',
        arguments: { target_column: 'imaginary_churn_col' },
        reason: 'Train model',
      },
      { schemaColumns: schemaCols, profile, executedHistory: [] },
    );
    assert.equal(badCol.valid, false);
    assert.ok(badCol.error?.includes('imaginary_churn_col'));

    const badChartCol = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'run_eda_and_chart',
        arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'ghost_metric' },
        reason: 'Plot relationship',
      },
      { schemaColumns: schemaCols, profile, executedHistory: [] },
    );
    assert.equal(badChartCol.valid, false);
    assert.ok(badChartCol.error?.includes('ghost_metric'));
  });

  // 8. Avoids redundant repeated identical tool calls
  await test('8. Blocks redundant repeated identical successful tool calls', () => {
    const history: ToolExecutionRecord[] = [
      {
        id: 't1',
        toolName: 'inspect_data_quality',
        argsSignature: buildToolCallSignature('inspect_data_quality', { severity_filter: 'all' }),
        argsSummary: 'severity_filter=all',
        failed: false,
        outcomeSummary: '2 issues found',
        round: 1,
      },
    ];
    const dup = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Run it again',
      },
      { schemaColumns: schemaCols, profile, executedHistory: history },
    );
    assert.equal(dup.valid, false);
    assert.ok(dup.error?.toLowerCase().includes('redundant'));
  });

  // 9. Adaptive decisions respect execution limits
  await test('9. Adaptive decisions respect maxAdaptiveSteps and maxRounds/maxTotalToolCalls', async () => {
    let decRound = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_limits',
            needsPlan: true,
            objective: 'Profile dataset',
            steps: [{ description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Start' }],
          },
        };
      },
      async requestDecision() {
        decRound += 1;
        return {
          valid: true,
          decision: {
            action: 'execute',
            toolName: 'run_eda_and_chart',
            arguments: {
              chart_type: 'histogram',
              x_column: decRound % 2 === 0 ? 'unit_price' : 'revenue',
            },
            adaptive: true,
            reason: `Adaptive chart attempt ${decRound}`,
          },
        };
      },
      async requestOrchestrate(payload) {
        assert.equal(payload.forceFinalSummary, true);
        return { status: 'final', answer: 'Stopped at execution limit.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Run a comprehensive step by step exploration',
      dataset,
      profile,
      deps,
      maxRounds: 3,
      maxTotalToolCalls: 3,
      maxAdaptiveSteps: 1,
    });
    assert.equal(res.limitReached, true);
    assert.equal(res.plan?.status, 'limit_reached');
    const adaptiveCount = res.plan?.steps.filter((s) => s.adaptive).length ?? 0;
    assert.equal(adaptiveCount, 1);
    assert.ok(res.plan?.warnings.some((w) => w.toLowerCase().includes('adaptive step limit')));
  });

  // 10. Tool failures preserve previously completed results
  await test('10. Tool failure preserves previously completed tool results and chart', async () => {
    let step = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_preserve',
            needsPlan: true,
            objective: 'Plot chart then try failing ML tool',
            steps: [
              { description: 'Plot quantity vs revenue', toolName: 'run_eda_and_chart', reason: 'Plot', targetColumns: ['quantity', 'revenue'] },
              { description: 'Train model', toolName: 'train_ml_model', reason: 'Model', targetColumns: ['revenue'] },
            ],
          },
        };
      },
      async requestDecision() {
        step += 1;
        if (step === 1) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'run_eda_and_chart',
              arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
              reason: 'Plot scatter first.',
            },
          };
        }
        if (step === 2) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'train_ml_model',
              arguments: { target_column: 'revenue', model_kind: 'auto' },
              reason: 'Try training model.',
            },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Summarize chart and ML failure.' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Chart completed; ML step failed and was reported honestly.' };
      },
      executeTool(params) {
        if (params.call.name === 'train_ml_model') {
          throw new Error('Simulated worker error');
        }
        // Use real execution result for scatter chart
        return {
          trace: {
            id: params.call.id,
            toolName: 'run_eda_and_chart',
            argsSummary: 'scatter quantity vs revenue',
            outcomeSummary: 'Generated scatter: quantity vs revenue',
          },
          outputJson: { chartType: 'scatter', pairedRows: 21 },
          inlineChart: {
            title: 'quantity vs revenue',
            chartType: 'scatter',
            xLabel: 'quantity',
            yLabel: 'revenue',
            data: [{ x: 2, y: 20 }],
            caption: '21 paired rows',
          },
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Plot quantity vs revenue and train a model',
      dataset,
      profile,
      deps,
    });
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.equal(res.plan?.steps[1].status, 'failed');
    assert.ok(res.inlineChart && res.inlineChart.chartType === 'scatter');
    assert.equal(res.toolTraces.length, 2);
  });

  // 11. Invalid orchestration responses recover safely without leaving steps running
  await test('11. Invalid orchestration decision responses recover safely', async () => {
    let step = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_malformed',
            needsPlan: true,
            objective: 'Profile dataset',
            steps: [{ description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect' }],
          },
        };
      },
      async requestDecision() {
        step += 1;
        if (step === 1) {
          return { valid: true, decision: 'not-an-object' };
        }
        if (step === 2) {
          return { valid: true, decision: { action: 'execute', toolName: 'profile_dataset', reason: 'Recovered' } };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Done after recovery.' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Recovered from malformed decision and profiled dataset.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Inspect and profile this dataset',
      dataset,
      profile,
      deps,
    });
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
    assert.ok(res.plan?.steps.every((s) => s.status !== 'running' && s.status !== 'pending'));
    assert.equal(res.plan?.steps[0].status, 'completed');
  });

  // 12. Final summary reflects actual executed tool results and preserves raw CSV
  await test('12. Final summary receives actual tool results and leaves raw CSV untouched', async () => {
    let sawRealRows = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'dyn_final',
            needsPlan: true,
            objective: 'Inspect dataset metrics',
            steps: [{ description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Count duplicates' }],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'inspect_data_quality', arguments: {}, reason: 'Check real metrics.' },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Metrics obtained.' } };
      },
      async requestOrchestrate(payload) {
        const resStep = (payload.replaySteps ?? []).find(
          (s) => s.type === 'function_result' && s.name === 'inspect_data_quality',
        );
        if (resStep && typeof resStep.result === 'string') {
          const parsed = JSON.parse(resStep.result) as { duplicateRowCount?: number };
          sawRealRows = parsed.duplicateRowCount === 1;
        }
        return { status: 'final', answer: 'Actual quality audit found 1 duplicate row.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit dataset quality and report actual metrics',
      dataset,
      profile,
      deps,
    });
    assert.equal(sawRealRows, true);
    assert.equal(res.plan?.status, 'completed');
    assert.equal(JSON.stringify(dataset.rows), originalRowsSnapshot);
  });

  // 13. Preferred step ID belonging to a different tool is rejected cleanly
  await test('13. Rejects preferredStepId belonging to a different tool without fallback', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_mismatch',
        needsPlan: true,
        objective: 'Profile and plot revenue',
        steps: [
          { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect schema' },
          { description: 'Plot revenue histogram', toolName: 'run_eda_and_chart', reason: 'Visualize', targetColumns: ['revenue'] },
        ],
      },
      schemaCols,
      'Profile and plot revenue',
    );
    assert.equal(validated.valid, true);
    const plan = validated.plan!;
    const otherStepId = plan.steps[0].id; // belongs to profile_dataset

    const started = startPlanStep(plan, 'run_eda_and_chart', 'chart_type=histogram, x_column=revenue', {
      callArgs: { chart_type: 'histogram', x_column: 'revenue' },
      preferredStepId: otherStepId,
    });
    assert.equal(started.preferredStepInvalid, true);
    assert.equal(started.stepId, null);
    assert.ok(started.error?.includes('profile_dataset'));
    assert.equal(started.plan.steps[0].status, 'pending');
    assert.equal(started.plan.steps[1].status, 'pending');
    assert.equal(started.plan.steps.length, 2);
    assert.ok(started.plan.warnings.some((w) => w.includes(otherStepId)));

    const decCheck = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'run_eda_and_chart',
        arguments: { chart_type: 'histogram', x_column: 'revenue' },
        targetStepId: otherStepId,
        reason: 'Attempt mismatched step binding',
      },
      { schemaColumns: schemaCols, profile, plan, executedHistory: [] },
    );
    assert.equal(decCheck.valid, false);
    assert.ok(decCheck.error?.includes('profile_dataset'));
  });

  // 14. Preferred step ID that does not exist is rejected cleanly
  await test('14. Rejects non-existent preferredStepId without silent fallback', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_missing_id',
        needsPlan: true,
        objective: 'Profile dataset',
        steps: [
          { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect schema' },
        ],
      },
      schemaCols,
      'Profile dataset',
    );
    const plan = validated.plan!;

    const started = startPlanStep(plan, 'profile_dataset', '{}', {
      preferredStepId: 'does_not_exist_step_99',
    });
    assert.equal(started.preferredStepInvalid, true);
    assert.equal(started.stepId, null);
    assert.ok(started.error?.includes('does not exist'));
    assert.equal(started.plan.steps[0].status, 'pending');
    assert.equal(started.plan.steps.length, 1);

    const decCheck = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'profile_dataset',
        arguments: {},
        targetStepId: 'does_not_exist_step_99',
        reason: 'Attempt missing step binding',
      },
      { schemaColumns: schemaCols, profile, plan, executedHistory: [] },
    );
    assert.equal(decCheck.valid, false);
    assert.ok(decCheck.error?.includes('does not exist'));
  });

  // 15. Correct argument-aware matching between planned and executed steps
  await test('15. Matches repeated same-tool planned steps using arguments and cues', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_argmatch',
        needsPlan: true,
        objective: 'Plot quantity histogram and scatter quantity vs revenue',
        steps: [
          {
            description: 'Plot unit_price histogram',
            toolName: 'run_eda_and_chart',
            reason: 'Check price distribution',
            targetColumns: ['unit_price'],
          },
          {
            description: 'Plot scatter of quantity vs revenue',
            toolName: 'run_eda_and_chart',
            reason: 'Inspect correlation',
            targetColumns: ['quantity', 'revenue'],
          },
        ],
      },
      schemaCols,
      'Explore charts',
    );
    const plan = validated.plan!;
    const callArgs = { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' };

    const matched = findMatchingPendingStep(plan, 'run_eda_and_chart', callArgs);
    assert.equal(matched?.id, plan.steps[1].id);

    const started = startPlanStep(plan, 'run_eda_and_chart', 'scatter quantity vs revenue', {
      callArgs,
    });
    assert.equal(started.stepId, plan.steps[1].id);
    assert.equal(started.plan.steps[0].status, 'pending');
    assert.equal(started.plan.steps[1].status, 'running');
    assert.equal(started.plan.steps.length, 2);

    const decCheck = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'run_eda_and_chart',
        arguments: callArgs,
        reason: 'Matches second planned step',
      },
      { schemaColumns: schemaCols, profile, plan, executedHistory: [] },
    );
    assert.equal(decCheck.valid, true);
    assert.equal(decCheck.decision?.adaptive, false);
  });

  // 16. Same tool with conflicting target columns is classified as adaptive consistently
  await test('16. Classifies same-tool call with conflicting targetColumns as adaptive in both modules', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_conflict',
        needsPlan: true,
        objective: 'Plot revenue histogram',
        steps: [
          {
            description: 'Plot revenue histogram',
            toolName: 'run_eda_and_chart',
            reason: 'Visualize revenue',
            targetColumns: ['revenue'],
          },
        ],
      },
      schemaCols,
      'Plot revenue histogram',
    );
    const plan = validated.plan!;
    const conflictingArgs = { chart_type: 'histogram', x_column: 'unit_price' };

    assert.equal(findMatchingPendingStep(plan, 'run_eda_and_chart', conflictingArgs), undefined);

    const decCheck = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'run_eda_and_chart',
        arguments: conflictingArgs,
        reason: 'Explore unit_price distribution discovered during analysis',
      },
      { schemaColumns: schemaCols, profile, plan, executedHistory: [] },
    );
    assert.equal(decCheck.valid, true);
    assert.equal(decCheck.decision?.adaptive, true);

    const started = startPlanStep(plan, 'run_eda_and_chart', 'histogram unit_price', {
      callArgs: conflictingArgs,
    });
    assert.ok(started.stepId?.includes('_adaptive_'));
    assert.equal(started.plan.steps.length, 2);
    assert.equal(started.plan.steps[0].status, 'pending'); // did not steal revenue step
    assert.equal(started.plan.steps[1].adaptive, true);
    assert.equal(started.plan.steps[1].status, 'running');
  });

  // 17. Strict boolean validation for adaptive field
  await test('17. Strictly validates adaptive field as boolean (rejects strings, numbers, objects)', () => {
    const invalidValues: unknown[] = ['false', 'true', 1, 0, {}, ['true'], null];
    for (const badVal of invalidValues) {
      const check = validateOrchestrationDecision(
        {
          action: 'execute',
          toolName: 'profile_dataset',
          arguments: {},
          adaptive: badVal,
          reason: 'Test strict boolean check',
        },
        { schemaColumns: schemaCols, profile, executedHistory: [] },
      );
      assert.equal(check.valid, false, `Expected adaptive=${JSON.stringify(badVal)} to be rejected`);
      assert.ok(check.error?.includes('expected boolean'));
    }

    const okFalse = validateOrchestrationDecision(
      { action: 'execute', toolName: 'profile_dataset', arguments: {}, adaptive: false, reason: 'Ok false' },
      { schemaColumns: schemaCols, profile, executedHistory: [] },
    );
    assert.equal(okFalse.valid, true);
    assert.equal(okFalse.decision?.adaptive, false);

    const okTrue = validateOrchestrationDecision(
      { action: 'execute', toolName: 'profile_dataset', arguments: {}, adaptive: true, reason: 'Ok true' },
      { schemaColumns: schemaCols, profile, executedHistory: [] },
    );
    assert.equal(okTrue.valid, true);
    assert.equal(okTrue.decision?.adaptive, true);
  });

  // 18. Adaptive-step limits stay enforced for conflicting-column calls
  await test('18. Enforces adaptive step limit for conflicting-column same-tool calls', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_adapt_limit',
        needsPlan: true,
        objective: 'Plot revenue histogram',
        steps: [
          {
            description: 'Plot revenue histogram',
            toolName: 'run_eda_and_chart',
            reason: 'Inspect revenue',
            targetColumns: ['revenue'],
          },
        ],
      },
      schemaCols,
      'Plot revenue histogram',
    );
    let plan = validated.plan!;

    const first = startPlanStep(plan, 'run_eda_and_chart', 'histogram unit_price', {
      callArgs: { chart_type: 'histogram', x_column: 'unit_price' },
      maxAdaptiveSteps: 1,
    });
    assert.ok(first.stepId?.includes('_adaptive_'));
    plan = first.plan;

    const blockedDec = validateOrchestrationDecision(
      {
        action: 'execute',
        toolName: 'run_eda_and_chart',
        arguments: { chart_type: 'histogram', x_column: 'discount' },
        reason: 'Second conflicting adaptive chart',
      },
      { schemaColumns: schemaCols, profile, plan, executedHistory: [], maxAdaptiveSteps: 1 },
    );
    assert.equal(blockedDec.valid, false);
    assert.ok(blockedDec.error?.toLowerCase().includes('adaptive step limit'));

    const blockedStart = startPlanStep(plan, 'run_eda_and_chart', 'histogram discount', {
      callArgs: { chart_type: 'histogram', x_column: 'discount' },
      maxAdaptiveSteps: 1,
    });
    assert.equal(blockedStart.adaptiveLimitReached, true);
    assert.equal(blockedStart.stepId, null);
    assert.equal(blockedStart.plan.steps.filter((s) => s.adaptive).length, 1);
  });

  // 19. Decision history remains bounded, keeps most recent, and stays immutable
  await test('19. Bounds decisionHistory to maxHistory, keeps most recent, and preserves immutability', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_history',
        needsPlan: true,
        objective: 'Profile dataset',
        steps: [{ description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect' }],
      },
      schemaCols,
      'Profile dataset',
    );
    const originalPlan = validated.plan!;
    let plan = originalPlan;
    const totalDecisions = MAX_DECISION_HISTORY + 5;

    for (let i = 1; i <= totalDecisions; i++) {
      const prevLen = plan.decisionHistory?.length ?? 0;
      const next = recordPlanDecision(plan, {
        action: 'execute',
        toolName: 'profile_dataset',
        reason: `Decision ${i}`,
        round: i,
        createdAt: new Date(1000 + i).toISOString(),
      });
      // Immutability check on previous plan snapshot
      assert.equal(plan.decisionHistory?.length ?? 0, prevLen);
      plan = next;
    }

    assert.equal(originalPlan.decisionHistory, undefined);
    assert.equal(plan.decisionHistory?.length, MAX_DECISION_HISTORY);
    assert.equal(plan.decisionHistory?.[0].reason, 'Decision 6');
    assert.equal(plan.decisionHistory?.[MAX_DECISION_HISTORY - 1].reason, `Decision ${totalDecisions}`);
    assert.equal(plan.currentDecision?.reason, `Decision ${totalDecisions}`);
  });

  // 20. Skip reasons are trimmed and capped
  await test('20. Trims and caps skipReason in both skipPlanSteps and validateOrchestrationDecision', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_skip_cap',
        needsPlan: true,
        objective: 'Profile and clean',
        steps: [
          { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect' },
          { description: 'Propose cleaning', toolName: 'propose_cleaning', reason: 'Fix issues' },
        ],
      },
      schemaCols,
      'Profile and clean',
    );
    const plan = validated.plan!;
    const rawLongReason = `   ${'x'.repeat(MAX_SKIP_REASON_LENGTH + 80)}   `;

    const skipped = skipPlanSteps(plan, [plan.steps[1].id], rawLongReason);
    assert.equal(skipped.skippedIds.length, 1);
    assert.equal(skipped.plan.steps[1].skipReason?.length, MAX_SKIP_REASON_LENGTH);
    assert.equal(skipped.plan.steps[1].skipReason, 'x'.repeat(MAX_SKIP_REASON_LENGTH));
    assert.ok(skipped.plan.steps[1].outcomeSummary?.startsWith('Skipped: '));

    const decCheck = validateOrchestrationDecision(
      {
        action: 'skip',
        skipStepIds: [plan.steps[1].id],
        reason: 'Not needed',
        skipReason: rawLongReason,
      },
      { schemaColumns: schemaCols, profile, plan, executedHistory: [] },
    );
    assert.equal(decCheck.valid, true);
    assert.equal(decCheck.decision?.skipReason?.length, MAX_SKIP_REASON_LENGTH);
    assert.equal(decCheck.decision?.skipReason, 'x'.repeat(MAX_SKIP_REASON_LENGTH));
  });

  // 21. Finalized pending/running steps receive accurate bounded skipReason
  await test('21. Populates bounded skipReason when finalizePlan converts pending/running steps to skipped', () => {
    const validated = validateAgentPlan(
      {
        planId: 'p21_finalize',
        needsPlan: true,
        objective: 'Audit dataset',
        steps: [
          { description: 'Profile', toolName: 'profile_dataset', reason: 'Schema' },
          { description: 'Quality audit', toolName: 'inspect_data_quality', reason: 'Nulls' },
          { description: 'Chart', toolName: 'run_eda_and_chart', reason: 'Plot', targetColumns: ['revenue'] },
        ],
      },
      schemaCols,
      'Audit dataset',
    );
    const plan = validated.plan!;
    plan.steps[0].status = 'completed';
    plan.steps[0].outcomeSummary = 'Profiled 22 rows and 6 columns.';
    plan.steps[1].status = 'running';
    // step 2 stays pending

    const longFatal = `fatal_${'e'.repeat(MAX_SKIP_REASON_LENGTH + 60)}`;
    const finalized = finalizePlan(plan, {
      limitReached: false,
      executionRounds: 2,
      maxRounds: 4,
      finalOutcome: 'Stopped early due to error.',
      fatalError: longFatal,
    });

    assert.equal(finalized.steps[0].status, 'completed');
    assert.equal(finalized.steps[0].outcomeSummary, 'Profiled 22 rows and 6 columns.');
    assert.equal(finalized.steps[0].skipReason, undefined);

    assert.equal(finalized.steps[1].status, 'skipped');
    assert.ok(finalized.steps[1].skipReason && finalized.steps[1].skipReason.length <= MAX_SKIP_REASON_LENGTH);
    assert.ok(finalized.steps[1].skipReason?.includes('fatal_'));
    assert.equal(finalized.steps[1].outcomeSummary, finalized.steps[1].skipReason);

    assert.equal(finalized.steps[2].status, 'skipped');
    assert.equal(finalized.steps[2].skipReason, finalized.steps[1].skipReason);
    assert.equal(finalized.status, 'completed_with_errors');
  });

  // 22. Early finish preserves accurate plan status, reason, evidence, and never marks unfinished steps completed
  await test('22. Early finish retains reason/evidence, skips unfinished steps, and never reports 0-step finish as completed', async () => {
    // Case A: Early finish after 1 executed step with 2 planned steps remaining
    let stepCall = 0;
    const depsWithEvidence: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'p21_early_finish',
            needsPlan: true,
            objective: 'Profile, audit quality, and optionally plot revenue',
            steps: [
              { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect schema' },
              { description: 'Audit quality', toolName: 'inspect_data_quality', reason: 'Check nulls' },
              { description: 'Plot revenue', toolName: 'run_eda_and_chart', reason: 'Optional chart', targetColumns: ['revenue'] },
            ],
          },
        };
      },
      async requestDecision() {
        stepCall += 1;
        if (stepCall === 1) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'profile_dataset', arguments: {}, reason: 'Check schema first.' },
          };
        }
        return {
          valid: true,
          decision: {
            action: 'finish',
            reason: 'Schema profile already answered the core question.',
            evidenceSummary: '22 rows, 6 columns, 1 duplicate row, 1 missing value in quantity.',
          },
        };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Finished early based on profile evidence.' };
      },
    };

    const resA = await runPlannedAgentTurn({
      question: 'Profile this dataset and audit anything needed',
      dataset,
      profile,
      deps: depsWithEvidence,
    });
    assert.equal(resA.plan?.status, 'completed');
    assert.equal(resA.plan?.steps[0].status, 'completed');
    assert.equal(resA.plan?.steps[1].status, 'skipped');
    assert.equal(resA.plan?.steps[2].status, 'skipped');
    assert.ok(resA.plan?.steps[1].skipReason && resA.plan.steps[1].skipReason.length > 0);
    assert.equal(resA.plan?.currentDecision?.action, 'finish');
    assert.equal(resA.plan?.currentDecision?.reason, 'Schema profile already answered the core question.');
    assert.equal(
      resA.plan?.currentDecision?.evidenceSummary,
      '22 rows, 6 columns, 1 duplicate row, 1 missing value in quantity.',
    );

    // Case B: Immediate finish with 0 executed steps must NOT be marked 'completed'
    const depsZeroExec: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'p21_zero_finish',
            needsPlan: true,
            objective: 'Profile dataset',
            steps: [{ description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect' }],
          },
        };
      },
      async requestDecision() {
        return {
          valid: true,
          decision: { action: 'finish', reason: 'Stopping before running tools.' },
        };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'No tools were run.' };
      },
    };

    const resB = await runPlannedAgentTurn({
      question: 'Profile this dataset and audit data quality issues step by step',
      dataset,
      profile,
      deps: depsZeroExec,
    });
    assert.equal(resB.plan?.status, 'completed_with_errors');
    assert.equal(resB.plan?.steps[0].status, 'skipped');
    assert.ok(resB.plan?.steps[0].skipReason && resB.plan.steps[0].skipReason.length > 0);
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
