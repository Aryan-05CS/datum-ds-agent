import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_RECOVERY_DECISIONS,
  DEFAULT_MAX_RETRIES_PER_SIGNATURE,
  evaluateToolReflection,
  proposeRecoveryDecision,
  validateRecoveryDecision,
  type RecoveryValidationContext,
} from '../selfReflection.ts';
import { validateAgentPlan } from '../agentPlan.ts';
import {
  buildToolCallSignature,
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
    name: 'refl_orders.csv',
    sizeBytes: rows.length,
    sourceKind: 'sample',
  });
  return { dataset, profile: profileDataset(dataset) };
}

function makePlan(schemaCols: string[]) {
  const res = validateAgentPlan(
    {
      planId: 'refl_plan',
      needsPlan: true,
      objective: 'Audit dataset quality and explore revenue',
      steps: [
        { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect schema' },
        { description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Find issues' },
        { description: 'Plot revenue', toolName: 'run_eda_and_chart', reason: 'Visualize', targetColumns: ['revenue'] },
      ],
    },
    schemaCols,
    'Audit dataset',
  );
  assert.equal(res.valid, true);
  return res.plan!;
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

  // 1. Successful tool result produces a success reflection
  await test('1. Successful tool result produces a success reflection', () => {
    const ref = evaluateToolReflection({
      toolName: 'profile_dataset',
      args: {},
      round: 1,
      outputJson: {
        rowCount: 22,
        columnCount: 6,
        missingPercent: 0.76,
        duplicateRowCount: 1,
        columns: [{ name: 'revenue', type: 'numeric' }],
      },
      executedHistory: [],
    });
    assert.equal(ref.severity, 'info');
    assert.equal(ref.category, 'success');
    assert.equal(ref.recoveryRecommended, false);
    assert.equal(ref.toolName, 'profile_dataset');
    assert.equal(ref.round, 1);
    assert.ok(ref.id.length > 0);
    assert.ok(ref.evidence.includes('rowCount=22'));
    assert.equal(ref.suggestedNextTool, 'inspect_data_quality');
  });

  // 2. Explicit tool failure is identified
  await test('2. Explicit tool failure is identified accurately', () => {
    const ref = evaluateToolReflection({
      toolName: 'train_ml_model',
      args: { target_column: 'revenue' },
      round: 2,
      outputJson: {
        success: false,
        error: 'Dataset has only 5 valid rows (at least 15 valid rows required).',
      },
      executedHistory: [],
    });
    assert.equal(ref.severity, 'error');
    assert.equal(ref.category, 'tool_failure');
    assert.equal(ref.recoveryRecommended, true);
    assert.equal(ref.retryable, false);
    assert.ok(ref.evidence.includes('15 valid rows'));
    assert.equal(ref.suggestedNextTool, 'inspect_data_quality');
  });

  // 3. Malformed output is handled safely
  await test('3. Malformed output is handled safely without throwing', () => {
    const badOutputs: unknown[] = [null, undefined, 'string-output', 42, ['array']];
    for (const bad of badOutputs) {
      const ref = evaluateToolReflection({
        toolName: 'inspect_data_quality',
        args: { severity_filter: 'all' },
        round: 1,
        outputJson: bad,
        executedHistory: [],
      });
      assert.equal(ref.severity, 'error');
      assert.equal(ref.category, 'incomplete');
      assert.equal(ref.recoveryRecommended, true);
      assert.ok(ref.evidence.length > 0);
    }
  });

  // 4. Missing required output is identified correctly
  await test('4. Missing required output fields are flagged as incomplete', () => {
    const refProf = evaluateToolReflection({
      toolName: 'profile_dataset',
      args: {},
      round: 1,
      outputJson: { datasetName: 'orders.csv' },
      executedHistory: [],
    });
    assert.equal(refProf.category, 'incomplete');
    assert.equal(refProf.severity, 'error');
    assert.equal(refProf.recoveryRecommended, true);

    const refClean = evaluateToolReflection({
      toolName: 'propose_cleaning',
      args: {},
      round: 1,
      outputJson: { rawDatasetModified: false },
      executedHistory: [],
    });
    assert.equal(refClean.category, 'incomplete');
    assert.equal(refClean.recoveryRecommended, true);

    const refMl = evaluateToolReflection({
      toolName: 'train_ml_model',
      args: { target_column: 'revenue' },
      round: 1,
      outputJson: { modelLabel: 'Ridge' },
      executedHistory: [],
    });
    assert.equal(refMl.category, 'incomplete');
    assert.equal(refMl.recoveryRecommended, true);
  });

  // 5. Optional missing fields and legitimate empty arrays do NOT automatically cause failure
  await test('5. Optional missing fields and legitimate empty arrays succeed cleanly', () => {
    // Categorical column without optional numeric stats
    const refProf = evaluateToolReflection({
      toolName: 'profile_dataset',
      args: {},
      round: 1,
      outputJson: {
        rowCount: 10,
        columnCount: 1,
        missingPercent: 0,
        duplicateRowCount: 0,
        columns: [{ name: 'region', type: 'categorical', nonNullCount: 10, missingCount: 0 }],
      },
      executedHistory: [],
    });
    assert.equal(refProf.category, 'success');
    assert.equal(refProf.severity, 'info');
    assert.equal(refProf.recoveryRecommended, false);

    // Clean dataset with 0 issues and 0 cleaning proposals
    const refQual = evaluateToolReflection({
      toolName: 'inspect_data_quality',
      args: { severity_filter: 'all' },
      round: 1,
      outputJson: { rowCount: 10, totalIssuesFound: 0, filteredIssues: [] },
      executedHistory: [],
    });
    assert.equal(refQual.category, 'success');
    assert.equal(refQual.recoveryRecommended, false);

    const refClean = evaluateToolReflection({
      toolName: 'propose_cleaning',
      args: {},
      round: 1,
      outputJson: { rawDatasetModified: false, proposals: [] },
      executedHistory: [],
    });
    assert.equal(refClean.category, 'success');
    assert.equal(refClean.recoveryRecommended, false);

    // Scatter chart with optional pearsonR: null
    const refScatter = evaluateToolReflection({
      toolName: 'run_eda_and_chart',
      args: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
      round: 1,
      outputJson: { chartType: 'scatter', pairedRows: 21, pearsonR: null },
      executedHistory: [],
    });
    assert.equal(refScatter.category, 'success');
    assert.equal(refScatter.recoveryRecommended, false);
  });

  // 6. Repeated identical failed calls are detected
  await test('6. Repeated identical failed calls are detected as duplicate_result and not retried', () => {
    const sig = buildToolCallSignature('train_ml_model', { target_column: 'revenue', model_kind: 'auto' });
    const history: ToolExecutionRecord[] = [
      {
        id: 'c1',
        toolName: 'train_ml_model',
        argsSignature: sig,
        argsSummary: 'target=revenue',
        failed: true,
        outcomeSummary: 'Failed: Simulated worker timeout',
        round: 1,
      },
    ];
    const ref = evaluateToolReflection({
      toolName: 'train_ml_model',
      args: { target_column: 'revenue', model_kind: 'auto' },
      argsSignature: sig,
      round: 2,
      outputJson: null,
      executedHistory: history,
      thrownError: 'Simulated worker timeout',
    });
    assert.equal(ref.category, 'duplicate_result');
    assert.equal(ref.severity, 'error');
    assert.equal(ref.retryable, false);
  });

  // 7. Recoverable failure can recommend retry
  await test('7. Transient recoverable failure recommends bounded retry', () => {
    const plan = makePlan(schemaCols);
    const ref = evaluateToolReflection({
      toolName: 'inspect_data_quality',
      args: { severity_filter: 'all' },
      round: 1,
      outputJson: null,
      executedHistory: [],
      thrownError: 'Transient worker timeout while scanning dataset',
    });
    assert.equal(ref.retryable, true);
    assert.equal(ref.recoveryRecommended, true);

    const ctx: RecoveryValidationContext = {
      schemaColumns: schemaCols,
      profile,
      plan,
      executedHistory: [],
      reflectionHistory: [ref],
      retryCounts: new Map(),
      recoveryDecisionsUsed: 0,
      totalCallsExecuted: 1,
      maxTotalToolCalls: 8,
      round: 1,
    };
    const proposed = proposeRecoveryDecision(ref, ctx, { severity_filter: 'all' });
    assert.ok(proposed);
    assert.equal(proposed.action, 'retry');
    assert.equal(proposed.toolName, 'inspect_data_quality');

    const validated = validateRecoveryDecision(proposed, ctx);
    assert.equal(validated.valid, true);
    assert.equal(validated.decision?.action, 'retry');
  });

  // 8. Non-recoverable validation failure does not recommend retry
  await test('8. Non-recoverable validation or data-feasibility error does not recommend retry', () => {
    const plan = makePlan(schemaCols);
    const ref = evaluateToolReflection({
      toolName: 'train_ml_model',
      args: { target_column: 'revenue', model_kind: 'auto' },
      round: 1,
      outputJson: {
        success: false,
        error: 'Cannot train ML model: at least 15 valid rows required.',
      },
      executedHistory: [],
    });
    assert.equal(ref.retryable, false);

    const ctx: RecoveryValidationContext = {
      schemaColumns: schemaCols,
      profile,
      plan,
      executedHistory: [],
      reflectionHistory: [ref],
      retryCounts: new Map(),
      recoveryDecisionsUsed: 0,
      totalCallsExecuted: 1,
      maxTotalToolCalls: 8,
      round: 1,
    };
    const proposed = proposeRecoveryDecision(ref, ctx, { target_column: 'revenue', model_kind: 'auto' });
    assert.ok(proposed);
    assert.notEqual(proposed.action, 'retry');

    const forcedRetry = validateRecoveryDecision(
      {
        action: 'retry',
        toolName: 'train_ml_model',
        arguments: { target_column: 'revenue', model_kind: 'auto' },
        reason: 'Force retry despite non-retryable error',
        sourceReflectionId: ref.id,
      },
      ctx,
    );
    assert.equal(forcedRetry.valid, false);
    assert.ok(forcedRetry.error?.includes('not retryable'));
  });

  // 9. Recovery decision rejects non-allowlisted tools
  await test('9. Recovery decision rejects tools outside ALLOWED_AGENT_TOOLS', () => {
    const plan = makePlan(schemaCols);
    const ref = evaluateToolReflection({
      toolName: 'profile_dataset',
      args: {},
      round: 1,
      outputJson: null,
      executedHistory: [],
      thrownError: 'Temporary worker error',
    });
    const check = validateRecoveryDecision(
      {
        action: 'alternate_tool',
        toolName: 'exec_shell_cmd',
        arguments: {},
        reason: 'Try disallowed tool',
        sourceReflectionId: ref.id,
      },
      {
        schemaColumns: schemaCols,
        profile,
        plan,
        executedHistory: [],
        reflectionHistory: [ref],
        retryCounts: new Map(),
        recoveryDecisionsUsed: 0,
        totalCallsExecuted: 1,
        maxTotalToolCalls: 8,
      },
    );
    assert.equal(check.valid, false);
    assert.ok(check.error?.includes('exec_shell_cmd'));
  });

  // 10. Recovery decision rejects invalid arguments
  await test('10. Recovery decision rejects non-existent schema columns and malformed arguments', () => {
    const plan = makePlan(schemaCols);
    const ref = evaluateToolReflection({
      toolName: 'inspect_data_quality',
      args: { severity_filter: 'all' },
      round: 1,
      outputJson: null,
      executedHistory: [],
      thrownError: 'Temporary error',
    });
    const ctx: RecoveryValidationContext = {
      schemaColumns: schemaCols,
      profile,
      plan,
      executedHistory: [],
      reflectionHistory: [ref],
      retryCounts: new Map(),
      recoveryDecisionsUsed: 0,
      totalCallsExecuted: 1,
      maxTotalToolCalls: 8,
    };

    const badCol = validateRecoveryDecision(
      {
        action: 'alternate_tool',
        toolName: 'run_eda_and_chart',
        arguments: { chart_type: 'histogram', x_column: 'nonexistent_metric' },
        reason: 'Plot missing column',
        sourceReflectionId: ref.id,
      },
      ctx,
    );
    assert.equal(badCol.valid, false);
    assert.ok(badCol.error?.includes('nonexistent_metric'));

    const badAdaptive = validateRecoveryDecision(
      {
        action: 'adapt_plan',
        toolName: 'profile_dataset',
        arguments: {},
        adaptive: 'false',
        reason: 'Invalid adaptive type',
        sourceReflectionId: ref.id,
      },
      ctx,
    );
    assert.equal(badAdaptive.valid, false);
    assert.ok(badAdaptive.error?.includes('boolean'));
  });

  // 11. Retry limit is enforced
  await test('11. Enforces DEFAULT_MAX_RETRIES_PER_SIGNATURE limit strictly', () => {
    const plan = makePlan(schemaCols);
    const sig = buildToolCallSignature('inspect_data_quality', { severity_filter: 'all' });
    const ref = evaluateToolReflection({
      toolName: 'inspect_data_quality',
      args: { severity_filter: 'all' },
      argsSignature: sig,
      round: 1,
      outputJson: null,
      executedHistory: [],
      thrownError: 'Temporary timeout',
    });
    const retryCounts = new Map([[sig, DEFAULT_MAX_RETRIES_PER_SIGNATURE]]);
    const ctx: RecoveryValidationContext = {
      schemaColumns: schemaCols,
      profile,
      plan,
      executedHistory: [],
      reflectionHistory: [ref],
      retryCounts,
      recoveryDecisionsUsed: 1,
      totalCallsExecuted: 2,
      maxTotalToolCalls: 8,
    };

    const blocked = validateRecoveryDecision(
      {
        action: 'retry',
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Attempt second retry',
        sourceReflectionId: ref.id,
      },
      ctx,
    );
    assert.equal(blocked.valid, false);
    assert.ok(blocked.error?.toLowerCase().includes('retry limit'));

    // Also block bypassing retry limit via alternate_tool with identical failed signature
    const bypassed = validateRecoveryDecision(
      {
        action: 'alternate_tool',
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Try bypassing retry cap',
        sourceReflectionId: ref.id,
      },
      {
        ...ctx,
        executedHistory: [
          {
            id: 'f1',
            toolName: 'inspect_data_quality',
            argsSignature: sig,
            argsSummary: 'severity_filter=all',
            failed: true,
            outcomeSummary: 'Failed: timeout',
            round: 1,
          },
        ],
      },
    );
    assert.equal(bypassed.valid, false);
    assert.ok(bypassed.error?.toLowerCase().includes('retry limit'));
  });

  // 12. Recovery decision limit is enforced
  await test('12. Enforces DEFAULT_MAX_RECOVERY_DECISIONS limit strictly', () => {
    const plan = makePlan(schemaCols);
    const ref = evaluateToolReflection({
      toolName: 'profile_dataset',
      args: {},
      round: 3,
      outputJson: null,
      executedHistory: [],
      thrownError: 'Temporary timeout',
    });
    const ctx: RecoveryValidationContext = {
      schemaColumns: schemaCols,
      profile,
      plan,
      executedHistory: [],
      reflectionHistory: [ref],
      retryCounts: new Map(),
      recoveryDecisionsUsed: DEFAULT_MAX_RECOVERY_DECISIONS,
      totalCallsExecuted: 4,
      maxTotalToolCalls: 8,
    };

    const proposed = proposeRecoveryDecision(ref, ctx, {});
    assert.equal(proposed?.action, 'stop');
    assert.ok(proposed?.reason.toLowerCase().includes('recovery decision limit'));

    const rejected = validateRecoveryDecision(
      {
        action: 'alternate_tool',
        toolName: 'inspect_data_quality',
        arguments: { severity_filter: 'all' },
        reason: 'Attempt beyond recovery cap',
        sourceReflectionId: ref.id,
      },
      ctx,
    );
    assert.equal(rejected.valid, false);
    assert.ok(rejected.error?.toLowerCase().includes('recovery decision limit'));
  });

  // 13. Recovery cannot bypass the total tool-call limit
  await test('13. Recovery stops cleanly without exceeding maxTotalToolCalls', async () => {
    let execCount = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'refl_call_cap',
            needsPlan: true,
            objective: 'Inspect quality',
            steps: [{ description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Audit' }],
          },
        };
      },
      async requestDecision() {
        return {
          valid: true,
          decision: {
            action: 'execute',
            toolName: 'inspect_data_quality',
            arguments: { severity_filter: 'all' },
            reason: 'Run audit',
          },
        };
      },
      async requestOrchestrate(payload) {
        assert.equal(payload.forceFinalSummary, true);
        return { status: 'final', answer: 'Stopped at tool-call limit.' };
      },
      executeTool() {
        execCount += 1;
        throw new Error('Transient worker timeout');
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Run a comprehensive quality audit of this dataset',
      dataset,
      profile,
      deps,
      enableRecovery: true,
      maxRounds: 4,
      maxTotalToolCalls: 1,
    });
    assert.equal(execCount, 1);
    assert.equal(res.limitReached, true);
    assert.equal(res.plan?.status, 'limit_reached');
    assert.equal(res.reflections?.[0].recoveryAction, 'stop');
    assert.equal(res.reflections?.[0].recoveryOutcome, 'stopped');
  });

  // 14. Successful earlier results remain available after later failure
  await test('14. Earlier successful tool results and charts survive later failure and stopped recovery', async () => {
    let decStep = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'refl_preserve',
            needsPlan: true,
            objective: 'Plot scatter and train ML model',
            steps: [
              { description: 'Plot quantity vs revenue', toolName: 'run_eda_and_chart', reason: 'Visualize', targetColumns: ['quantity', 'revenue'] },
              { description: 'Train revenue model', toolName: 'train_ml_model', reason: 'Predict', targetColumns: ['revenue'] },
            ],
          },
        };
      },
      async requestDecision() {
        decStep += 1;
        if (decStep === 1) {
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
        return {
          valid: true,
          decision: {
            action: 'execute',
            toolName: 'train_ml_model',
            arguments: { target_column: 'revenue', model_kind: 'auto' },
            reason: 'Train model.',
          },
        };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Chart completed; ML failed and recovery finished safely.' };
      },
      executeTool(params) {
        if (params.call.name === 'train_ml_model') {
          return {
            trace: {
              id: params.call.id,
              toolName: 'train_ml_model',
              argsSummary: 'target=revenue',
              outcomeSummary: 'Training failed: at least 15 valid rows required.',
            },
            outputJson: {
              success: false,
              error: 'Cannot train ML model: at least 15 valid rows required.',
            },
          };
        }
        return {
          trace: {
            id: params.call.id,
            toolName: 'run_eda_and_chart',
            argsSummary: 'scatter quantity vs revenue',
            outcomeSummary: 'Generated scatter: quantity vs revenue',
          },
          outputJson: { chartType: 'scatter', xColumn: 'quantity', yColumn: 'revenue', pairedRows: 21, pearsonR: 0.7 },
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
      question: 'Plot quantity vs revenue and train a model to predict revenue',
      dataset,
      profile,
      deps,
      enableRecovery: true,
      maxRounds: 4,
      maxTotalToolCalls: 4,
    });
    assert.ok(res.inlineChart && res.inlineChart.chartType === 'scatter');
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.equal(res.plan?.steps[1].status, 'failed');
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
  });

  // 15. Plan status and step status remain accurate after recovery stops
  await test('15. Plan and step statuses remain accurate when recovery stops after repeated transient failure', async () => {
    let attempts = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'refl_stop_status',
            needsPlan: true,
            objective: 'Inspect quality and propose cleaning',
            steps: [
              { description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Audit' },
              { description: 'Propose cleaning', toolName: 'propose_cleaning', reason: 'Clean' },
            ],
          },
        };
      },
      async requestDecision() {
        return {
          valid: true,
          decision: {
            action: 'execute',
            toolName: 'inspect_data_quality',
            arguments: { severity_filter: 'all' },
            reason: 'Run quality check',
          },
        };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Recovery stopped after retry failed.' };
      },
      executeTool() {
        attempts += 1;
        throw new Error('Transient worker timeout');
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit data quality and suggest cleaning steps',
      dataset,
      profile,
      deps,
      enableRecovery: true,
      maxRounds: 4,
      maxTotalToolCalls: 6,
      maxRetriesPerSignature: 1,
    });
    assert.equal(attempts, 2); // 1 initial + 1 allowed retry
    assert.equal(res.plan?.status, 'failed'); // zero completed steps
    assert.equal(res.plan?.steps[0].status, 'failed'); // original step preserved
    assert.equal(res.plan?.steps[1].status, 'skipped'); // unexecuted planned step skipped with reason
    assert.ok(res.plan?.steps[1].skipReason && res.plan.steps[1].skipReason.length > 0);
    assert.ok(res.plan?.steps.every((s) => s.status !== 'running' && s.status !== 'pending'));
    assert.equal(res.reflections?.length, 2);
    assert.equal(res.reflections?.[0].recoveryAction, 'retry');
    assert.equal(res.reflections?.[0].recoveryOutcome, 'failed');
    assert.equal(res.reflections?.[1].category, 'duplicate_result');
    assert.equal(res.reflections?.[1].recoveryAction, 'stop');
  });

  // 16. Malformed recovery responses do not leave running steps
  await test('16. Malformed recovery responses are rejected safely with no steps stuck running', async () => {
    let decStep = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'refl_bad_rec',
            needsPlan: true,
            objective: 'Profile dataset',
            steps: [{ description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Inspect' }],
          },
        };
      },
      async requestDecision() {
        decStep += 1;
        if (decStep === 1) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'profile_dataset', arguments: {}, reason: 'Try profiling' },
          };
        }
        return {
          valid: true,
          decision: { action: 'finish', reason: 'Done after malformed recovery.' },
        };
      },
      async requestRecovery() {
        return { valid: true, decision: 'malformed-not-an-object' };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Handled malformed recovery response cleanly.' };
      },
      executeTool() {
        throw new Error('Transient worker timeout');
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Profile this dataset and audit any issues',
      dataset,
      profile,
      deps,
      enableRecovery: true,
      maxRounds: 4,
      maxTotalToolCalls: 4,
    });
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'failed');
    assert.ok(res.plan?.steps.every((s) => s.status !== 'running' && s.status !== 'pending'));
    assert.equal(res.reflections?.[0].recoveryOutcome, 'failed');
    assert.ok(res.plan?.warnings.some((w) => w.toLowerCase().includes('malformed')));
  });

  // 17. Successful recovery is reflected accurately in the final outcome
  await test('17. Successful retry recovery preserves original failure and records recovery success', async () => {
    let qualityAttempts = 0;
    let decCalls = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'refl_recover_ok',
            needsPlan: true,
            objective: 'Inspect data quality reliably',
            steps: [{ description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Check issues' }],
          },
        };
      },
      async requestDecision() {
        decCalls += 1;
        if (decCalls === 1) {
          return {
            valid: true,
            decision: {
              action: 'execute',
              toolName: 'inspect_data_quality',
              arguments: { severity_filter: 'all' },
              reason: 'Run initial quality audit.',
            },
          };
        }
        return {
          valid: true,
          decision: {
            action: 'finish',
            reason: 'Quality audit succeeded on bounded retry.',
          },
        };
      },
      async requestOrchestrate(payload) {
        assert.equal(payload.forceFinalSummary, true);
        return { status: 'final', answer: 'First attempt timed out, bounded retry succeeded with 1 duplicate row.' };
      },
      executeTool(params) {
        qualityAttempts += 1;
        if (qualityAttempts === 1) {
          throw new Error('Transient worker timeout');
        }
        return {
          trace: {
            id: params.call.id,
            toolName: 'inspect_data_quality',
            argsSummary: 'severity: all',
            outcomeSummary: '2 issues flagged (1 duplicate, 0.8% missing)',
          },
          outputJson: {
            rowCount: 22,
            missingCells: 1,
            missingPercent: 0.76,
            duplicateRowCount: 1,
            duplicatePercent: 4.55,
            totalIssuesFound: 2,
            filteredIssues: [{ severity: 'medium', title: 'Duplicate row' }],
          },
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit data quality and report issues clearly',
      dataset,
      profile,
      deps,
      enableRecovery: true,
      maxRounds: 4,
      maxTotalToolCalls: 4,
    });
    assert.equal(qualityAttempts, 2);
    assert.equal(res.recoveryDecisionsUsed, 1);
    assert.equal(res.plan?.steps[0].status, 'failed'); // original failed step preserved
    assert.equal(res.plan?.steps[1].adaptive, true); // bounded retry step
    assert.equal(res.plan?.steps[1].status, 'completed');
    assert.equal(res.plan?.status, 'completed_with_errors'); // honest: earlier failure happened
    assert.equal(res.reflections?.[0].recoveryAction, 'retry');
    assert.equal(res.reflections?.[0].recoveryOutcome, 'succeeded');
    assert.equal(res.reflections?.[1].category, 'success');
    assert.equal(JSON.stringify(dataset.rows), originalRowsSnapshot);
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
