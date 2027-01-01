import assert from 'node:assert/strict';
import {
  ALLOWED_AGENT_TOOLS,
  failMatchingPlannedStep,
  finalizePlan,
  isSimpleQuestionCandidate,
  startPlanStep,
  validateAgentPlan,
  type AgentPlan,
} from '../agentPlan.ts';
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
    '20,5,15,2,73,West', // intentional duplicate
    '21,,15,1,30,North', // intentional missing quantity
  ].join('\n');

  const dataset = parseCsvText(rows, {
    name: 'test_orders.csv',
    sizeBytes: rows.length,
    sourceKind: 'sample',
  });
  const profile = profileDataset(dataset);
  return { dataset, profile };
}

function buildSmallDataset(): { dataset: RawDataset; profile: ReturnType<typeof profileDataset> } {
  const rows = [
    'id,x,y',
    '1,1,2',
    '2,2,4',
    '3,3,6',
    '4,4,8',
    '5,5,10',
  ].join('\n');
  const dataset = parseCsvText(rows, {
    name: 'tiny.csv',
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

  // 1. Simple question without unnecessary planning
  await test('1. Simple question skips unnecessary planning call', async () => {
    assert.equal(isSimpleQuestionCandidate('How many rows?'), true);
    assert.equal(isSimpleQuestionCandidate('List column names'), true);
    assert.equal(isSimpleQuestionCandidate('hello'), true);
    assert.equal(
      isSimpleQuestionCandidate('Audit data quality, plot revenue vs quantity, and train a model'),
      false,
    );

    let planCalled = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        planCalled = true;
        return { valid: true, needsPlan: false, plan: { needsPlan: false, objective: 'unused', steps: [] } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'There are 22 rows and 6 columns.' };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'How many rows?',
      dataset,
      profile,
      deps,
    });
    assert.equal(planCalled, false, 'Planner endpoint must NOT be called for simple questions');
    assert.equal(res.plan, undefined);
    assert.equal(res.answer, 'There are 22 rows and 6 columns.');
  });

  // 2. Multi-step analysis plan generation & validation
  await test('2. Multi-step analysis plan contains ID, objective, ordered steps, valid tools, reasons, and pending status', () => {
    const validated = validateAgentPlan(
      {
        planId: 'plan_eda_001',
        needsPlan: true,
        objective: 'Audit data quality and build a baseline revenue predictor',
        steps: [
          {
            description: 'Inspect missing values, duplicates, and outliers',
            toolName: 'inspect_data_quality',
            reason: 'Check dataset reliability before modeling',
            targetColumns: ['quantity', 'revenue'],
          },
          {
            description: 'Plot quantity against revenue',
            toolName: 'run_eda_and_chart',
            reason: 'Visualize the relationship between inputs and target',
            targetColumns: ['quantity', 'revenue'],
          },
          {
            description: 'Train a regression model predicting revenue',
            toolName: 'train_ml_model',
            reason: 'Evaluate predictive accuracy on an 80/20 split',
            targetColumns: ['revenue'],
          },
        ],
      },
      schemaCols,
      'fallback',
    );

    assert.equal(validated.valid, true);
    assert.ok(validated.plan);
    assert.equal(validated.plan.planId, 'plan_eda_001');
    assert.equal(validated.plan.steps.length, 3);
    assert.deepEqual(
      validated.plan.steps.map((s) => s.order),
      [1, 2, 3],
    );
    assert.ok(validated.plan.steps.every((s) => s.status === 'pending'));
    assert.ok(validated.plan.steps.every((s) => ALLOWED_AGENT_TOOLS.includes(s.toolName)));
    assert.ok(validated.plan.steps.every((s) => s.reason.length > 0 && s.description.length > 0));
    assert.equal(validated.warnings.length, 0);
  });

  // 3. Invalid tool names rejected in plan & recovered in runner
  await test('3. Invalid tool names are rejected during plan validation and blocked during execution with recovery', async () => {
    const allInvalid = validateAgentPlan(
      {
        planId: 'plan_bad_tools',
        needsPlan: true,
        objective: 'Run fake tools',
        steps: [
          { description: 'Delete table', toolName: 'drop_database', reason: 'invalid' },
          { description: 'Scrape web', toolName: 'web_scrape', reason: 'invalid' },
        ],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(allInvalid.valid, false);
    assert.ok(allInvalid.warnings.some((w) => w.includes('drop_database')));
    assert.ok(allInvalid.warnings.some((w) => w.includes('web_scrape')));

    const mixed = validateAgentPlan(
      {
        planId: 'plan_mixed',
        needsPlan: true,
        objective: 'Mix valid and invalid',
        steps: [
          { description: 'Fake tool', toolName: 'delete_csv', reason: 'invalid' },
          { description: 'Check quality', toolName: 'inspect_data_quality', reason: 'valid' },
        ],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(mixed.valid, true);
    assert.equal(mixed.plan?.steps.length, 1);
    assert.equal(mixed.plan?.steps[0].toolName, 'inspect_data_quality');
    assert.ok(mixed.warnings.some((w) => w.includes('delete_csv')));

    // Mid-loop recovery when Gemini emits an invalid tool call
    let callIdx = 0;
    let sawRejectionInReplay = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_recover_tool',
            needsPlan: true,
            objective: 'Inspect dataset safely',
            steps: [
              { description: 'Profile schema', toolName: 'profile_dataset', reason: 'Verify columns' },
            ],
          },
        };
      },
      async requestOrchestrate(payload) {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            status: 'tool_calls',
            calls: [{ id: 'c1', name: 'nonexistent_tool', arguments: {} }],
            steps: [{ type: 'function_call', id: 'c1', name: 'nonexistent_tool', arguments: {} }],
          };
        }
        if (callIdx === 2) {
          const replayJson = JSON.stringify(payload.replaySteps ?? []);
          sawRejectionInReplay = replayJson.includes('Invalid tool');
          return {
            status: 'tool_calls',
            calls: [{ id: 'c2', name: 'profile_dataset', arguments: {} }],
            steps: [{ type: 'function_call', id: 'c2', name: 'profile_dataset', arguments: {} }],
          };
        }
        return {
          status: 'final',
          answer: 'Recovered after invalid tool rejection and profiled 22 rows.',
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Run a full audit of this dataset',
      dataset,
      profile,
      deps,
    });
    assert.equal(sawRejectionInReplay, true);
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
    assert.ok(res.plan?.warnings.some((w) => w.includes('nonexistent_tool')));
  });

  // 4. Missing dataset columns flagged & stripped
  await test('4. Missing dataset columns are stripped and flagged with warnings', () => {
    const validated = validateAgentPlan(
      {
        planId: 'plan_missing_col',
        needsPlan: true,
        objective: 'Predict nonexistent churn column',
        steps: [
          {
            description: 'Train model on imaginary column',
            toolName: 'train_ml_model',
            reason: 'Check churn drivers',
            targetColumns: ['customer_churn_score', 'REVENUE'],
          },
        ],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(validated.valid, true);
    assert.deepEqual(validated.plan?.steps[0].targetColumns, ['revenue']); // canonical case kept
    assert.ok(
      validated.warnings.some((w) => w.includes('customer_churn_score')),
      'Expected warning for missing column customer_churn_score',
    );
  });

  // 5. Successful multi-tool execution using real executeLocalAgentTool
  await test('5. Successful multi-tool execution updates step statuses and preserves raw CSV', async () => {
    const statusSnapshots: AgentPlan[] = [];
    let round = 0;

    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_multi_ok',
            needsPlan: true,
            objective: 'Audit quality, plot relationship, and train model',
            steps: [
              { description: 'Audit quality', toolName: 'inspect_data_quality', reason: 'Find duplicates and nulls' },
              { description: 'Plot quantity vs revenue', toolName: 'run_eda_and_chart', reason: 'Check trend', targetColumns: ['quantity', 'revenue'] },
              { description: 'Predict revenue', toolName: 'train_ml_model', reason: 'Build baseline model', targetColumns: ['revenue'] },
            ],
          },
        };
      },
      async requestOrchestrate(payload) {
        round += 1;
        if (round === 1) {
          return {
            status: 'tool_calls',
            calls: [
              { id: 't1', name: 'inspect_data_quality', arguments: { severity_filter: 'all' } },
              { id: 't2', name: 'run_eda_and_chart', arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' } },
            ],
            steps: [
              { type: 'function_call', id: 't1', name: 'inspect_data_quality', arguments: { severity_filter: 'all' } },
              { type: 'function_call', id: 't2', name: 'run_eda_and_chart', arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' } },
            ],
          };
        }
        if (round === 2) {
          return {
            status: 'tool_calls',
            calls: [{ id: 't3', name: 'train_ml_model', arguments: { target_column: 'revenue', model_kind: 'auto' } }],
            steps: [{ type: 'function_call', id: 't3', name: 'train_ml_model', arguments: { target_column: 'revenue', model_kind: 'auto' } }],
          };
        }
        const replayText = JSON.stringify(payload.replaySteps ?? []);
        assert.ok(replayText.includes('Ridge Linear Regression'), 'Final turn must receive actual ML result');
        return {
          status: 'final',
          answer: 'Completed audit, scatter plot, and Ridge Linear Regression on revenue.',
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit data quality, plot quantity vs revenue, and train a model to predict revenue',
      dataset,
      profile,
      deps,
      onPlanUpdate: (p) => {
        if (p) statusSnapshots.push(p);
      },
    });

    assert.equal(res.hadToolErrors, false);
    assert.equal(res.limitReached, false);
    assert.equal(res.plan?.status, 'completed');
    assert.ok(res.plan?.steps.every((s) => s.status === 'completed'));
    assert.ok(res.inlineChart && res.inlineChart.chartType === 'scatter');
    assert.ok(res.inlineMl && res.inlineMl.targetColumn === 'revenue');
    assert.equal(res.trainedModels.length, 1);
    assert.ok(
      statusSnapshots.some((snap) => snap.steps.some((s) => s.status === 'running')),
      'Expected running status transition during execution',
    );
    assert.equal(JSON.stringify(dataset.rows), originalRowsSnapshot, 'Original dataset rows must never mutate');
  });

  // 6. Tool failure and recovery (never silently reports success)
  await test('6. Tool failure marks step failed, does not report silent success, and recovers gracefully', async () => {
    const small = buildSmallDataset();
    let round = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_fail_recover',
            needsPlan: true,
            objective: 'Predict y and audit dataset quality',
            steps: [
              { description: 'Train ML model for y', toolName: 'train_ml_model', reason: 'Predict y', targetColumns: ['y'] },
              { description: 'Inspect dataset quality', toolName: 'inspect_data_quality', reason: 'Fallback diagnostics' },
            ],
          },
        };
      },
      async requestOrchestrate(payload) {
        round += 1;
        if (round === 1) {
          return {
            status: 'tool_calls',
            calls: [{ id: 'f1', name: 'train_ml_model', arguments: { target_column: 'y', model_kind: 'auto' } }],
            steps: [{ type: 'function_call', id: 'f1', name: 'train_ml_model', arguments: { target_column: 'y', model_kind: 'auto' } }],
          };
        }
        if (round === 2) {
          const replayText = JSON.stringify(payload.replaySteps ?? []);
          assert.ok(replayText.includes('at least 15 valid rows'), 'Failure reason must be replayed to Gemini');
          return {
            status: 'tool_calls',
            calls: [{ id: 'f2', name: 'inspect_data_quality', arguments: { severity_filter: 'all' } }],
            steps: [{ type: 'function_call', id: 'f2', name: 'inspect_data_quality', arguments: { severity_filter: 'all' } }],
          };
        }
        return {
          status: 'final',
          answer: 'Model training failed because only 5 rows are present (need 15+). I audited quality instead.',
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Predict y and inspect data quality',
      dataset: small.dataset,
      profile: small.profile,
      deps,
    });

    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
    assert.equal(res.plan?.steps[0].status, 'failed');
    assert.ok(res.plan?.steps[0].error?.includes('15 valid rows'));
    assert.equal(res.plan?.steps[1].status, 'completed');
    assert.ok(res.plan?.finalOutcome?.toLowerCase().includes('error'));
  });

  // 7. Maximum execution limit triggers forced final summary & marks remaining steps skipped
  await test('7. Execution limit stops infinite loops, skips remaining steps, and forces final summary', async () => {
    let forcedSummaryCalled = false;
    let orchestrateCalls = 0;

    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_limit',
            needsPlan: true,
            objective: 'Run comprehensive multi-step analysis',
            steps: [
              { description: 'Profile dataset', toolName: 'profile_dataset', reason: 'Step 1' },
              { description: 'Audit quality', toolName: 'inspect_data_quality', reason: 'Step 2' },
              { description: 'Propose cleaning', toolName: 'propose_cleaning', reason: 'Step 3' },
            ],
          },
        };
      },
      async requestOrchestrate(payload) {
        orchestrateCalls += 1;
        if (payload.forceFinalSummary) {
          forcedSummaryCalled = true;
          assert.equal(payload.limitReached, true);
          return {
            status: 'final',
            answer: 'Stopped at the execution limit after 2 rounds. Completed profiling; remaining steps were skipped.',
          };
        }
        return {
          status: 'tool_calls',
          calls: [{ id: `loop_${orchestrateCalls}`, name: 'profile_dataset', arguments: {} }],
          steps: [{ type: 'function_call', id: `loop_${orchestrateCalls}`, name: 'profile_dataset', arguments: {} }],
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Run a comprehensive step by step analysis',
      dataset,
      profile,
      deps,
      maxRounds: 2,
      maxTotalToolCalls: 4,
    });

    assert.equal(res.limitReached, true);
    assert.equal(forcedSummaryCalled, true);
    assert.equal(res.executionRounds, 2);
    assert.equal(res.plan?.status, 'limit_reached');
    assert.ok(
      res.plan?.steps.some((s) => s.status === 'skipped'),
      'Unfinished planned steps must be marked skipped at limit',
    );
    assert.ok(res.answer.toLowerCase().includes('limit'));
  });

  // 8. Final response generation reflects actual tool results (not merely the proposed plan)
  await test('8. Final response uses actual executed tool results replayed cleanly', async () => {
    let round = 0;
    let observedActualDuplicateCount = false;

    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_final_grounding',
            needsPlan: true,
            objective: 'Audit data quality and summarize findings',
            steps: [
              { description: 'Inspect data quality', toolName: 'inspect_data_quality', reason: 'Measure real duplicates' },
              { description: 'Propose cleaning', toolName: 'propose_cleaning', reason: 'Optional cleanup' },
            ],
          },
        };
      },
      async requestOrchestrate(payload) {
        round += 1;
        if (round === 1) {
          return {
            status: 'tool_calls',
            calls: [{ id: 'g1', name: 'inspect_data_quality', arguments: { severity_filter: 'all' } }],
            steps: [{ type: 'function_call', id: 'g1', name: 'inspect_data_quality', arguments: { severity_filter: 'all' } }],
          };
        }
        const fnResultStep = (payload.replaySteps ?? []).find(
          (step) => step.type === 'function_result' && step.name === 'inspect_data_quality',
        );
        if (fnResultStep && typeof fnResultStep.result === 'string') {
          const parsedResult = JSON.parse(fnResultStep.result) as { duplicateRowCount?: number };
          observedActualDuplicateCount = parsedResult.duplicateRowCount === 1;
        }
        // Agent skips step 2 dynamically and writes final answer citing actual tool metric
        return {
          status: 'final',
          answer: 'Actual quality check found 1 duplicate row and 1 missing cell in quantity.',
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Audit data quality and suggest cleaning if needed',
      dataset,
      profile,
      deps,
    });

    assert.equal(observedActualDuplicateCount, true);
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.equal(res.plan?.steps[1].status, 'skipped'); // skipped dynamically
    assert.equal(res.plan?.status, 'completed');
    assert.ok(res.answer.includes('1 duplicate row'));
  });

  // 9. Phase 1.1: Two planned steps using the same tool matched accurately by arguments
  await test('9. Two planned steps using the same tool match the right step by arguments', async () => {
    let round = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_same_tool',
            needsPlan: true,
            objective: 'Plot unit_price histogram and quantity vs revenue scatter',
            steps: [
              {
                description: 'Plot histogram of unit_price',
                toolName: 'run_eda_and_chart',
                reason: 'Check price distribution',
                targetColumns: ['unit_price'],
              },
              {
                description: 'Plot scatter of quantity vs revenue',
                toolName: 'run_eda_and_chart',
                reason: 'Check sales trend',
                targetColumns: ['quantity', 'revenue'],
              },
            ],
          },
        };
      },
      async requestOrchestrate() {
        round += 1;
        if (round === 1) {
          // Intentionally execute Step 2 BEFORE Step 1 to verify argument-based matching
          return {
            status: 'tool_calls',
            calls: [
              {
                id: 'st_scatter',
                name: 'run_eda_and_chart',
                arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
              },
            ],
            steps: [
              {
                type: 'function_call',
                id: 'st_scatter',
                name: 'run_eda_and_chart',
                arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
              },
            ],
          };
        }
        return {
          status: 'final',
          answer: 'Plotted quantity vs revenue scatter; histogram step skipped.',
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Plot unit_price distribution and quantity vs revenue relationship',
      dataset,
      profile,
      deps,
    });

    assert.equal(res.plan?.steps[0].status, 'skipped', 'Step 1 (unit_price histogram) must NOT be falsely marked completed');
    assert.equal(res.plan?.steps[1].status, 'completed', 'Step 2 (quantity vs revenue scatter) must be marked completed');
    assert.equal(res.plan?.status, 'completed');
  });

  // 10. Phase 1.1: Invalid tool call updates matching planned step & obeys execution limits
  await test('10. Invalid tool call fails matching planned step and repeated invalid calls obey execution limits', async () => {
    const rawUnvalidatedPlan: AgentPlan = {
      planId: 'plan_invalid_match',
      objective: 'Test matching invalid tool step',
      complexity: 'complex',
      needsPlan: true,
      steps: [
        {
          id: 's1',
          order: 1,
          description: 'Run unsupported tool',
          toolName: 'run_unsafe_sql' as unknown as AgentPlan['steps'][number]['toolName'],
          reason: 'Hypothetical raw step',
          status: 'pending',
        },
      ],
      status: 'running',
      warnings: [],
      createdAt: new Date().toISOString(),
    };
    const failedMatch = failMatchingPlannedStep(
      rawUnvalidatedPlan,
      'run_unsafe_sql',
      'Invalid tool "run_unsafe_sql".',
    );
    assert.equal(failedMatch.matched, true);
    assert.equal(failedMatch.plan.steps[0].status, 'failed');
    assert.ok(failedMatch.plan.warnings.some((w) => w.includes('run_unsafe_sql')));

    // Repeated invalid calls must hit maxTotalToolCalls and stop with limit_reached
    let callNum = 0;
    let forcedSummary = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'plan_invalid_loop',
            needsPlan: true,
            objective: 'Audit dataset quality',
            steps: [{ description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Audit' }],
          },
        };
      },
      async requestOrchestrate(payload) {
        if (payload.forceFinalSummary) {
          forcedSummary = true;
          return { status: 'final', answer: 'Hit limit due to repeated invalid tool calls.' };
        }
        callNum += 1;
        return {
          status: 'tool_calls',
          calls: [{ id: `bad_${callNum}`, name: 'bogus_tool', arguments: {} }],
          steps: [{ type: 'function_call', id: `bad_${callNum}`, name: 'bogus_tool', arguments: {} }],
        };
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Run a comprehensive audit of this dataset',
      dataset,
      profile,
      deps,
      maxRounds: 5,
      maxTotalToolCalls: 2,
    });
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.limitReached, true);
    assert.equal(forcedSummary, true);
    assert.equal(res.plan?.status, 'limit_reached');
    assert.equal(callNum, 2);
  });

  // 11. Phase 1.1: Zero completed steps must never be reported as 'completed'
  await test('11. Plan with zero completed steps is never reported as completed', async () => {
    const basePlan: AgentPlan = {
      planId: 'plan_zero_done',
      objective: 'Check quality and clean',
      complexity: 'complex',
      needsPlan: true,
      steps: [
        { id: 's1', order: 1, description: 'Audit', toolName: 'inspect_data_quality', reason: 'Check', status: 'pending' },
      ],
      status: 'running',
      warnings: [],
      createdAt: new Date().toISOString(),
    };

    const skippedAll = finalizePlan(basePlan, {
      limitReached: false,
      executionRounds: 1,
      maxRounds: 4,
      finalOutcome: 'No tools were executed.',
    });
    assert.notEqual(skippedAll.status, 'completed');
    assert.equal(skippedAll.status, 'completed_with_errors');
    assert.equal(skippedAll.steps[0].status, 'skipped');

    const failedWithErr = finalizePlan(basePlan, {
      limitReached: false,
      executionRounds: 1,
      maxRounds: 4,
      finalOutcome: 'Failed before completing any step.',
      hadErrors: true,
    });
    assert.equal(failedWithErr.status, 'failed');

    // Also verify end-to-end runner when Gemini returns final text without running any planned step
    const res = await runPlannedAgentTurn({
      question: 'Run a comprehensive audit of this dataset',
      dataset,
      profile,
      deps: {
        async requestPlan() {
          return {
            valid: true,
            needsPlan: true,
            plan: {
              planId: 'plan_no_exec',
              needsPlan: true,
              objective: 'Audit data quality',
              steps: [{ description: 'Inspect quality', toolName: 'inspect_data_quality', reason: 'Audit' }],
            },
          };
        },
        async requestOrchestrate() {
          return { status: 'final', answer: 'Answered without calling any tools.' };
        },
      },
    });
    assert.notEqual(res.plan?.status, 'completed');
    assert.equal(res.plan?.steps[0].status, 'skipped');
  });

  // 12. Phase 1.1: Strict validation rejects non-boolean needsPlan and malformed fields
  await test('12. validateAgentPlan rejects string needsPlan values and malformed objective/planId/targetColumns', () => {
    const strFalse = validateAgentPlan(
      { planId: 'p1', needsPlan: 'false', objective: 'Say hi', steps: [] },
      schemaCols,
      'fallback',
    );
    assert.equal(strFalse.valid, false);
    assert.ok(strFalse.error?.includes('boolean'));

    const strTrue = validateAgentPlan(
      {
        planId: 'p2',
        needsPlan: 'true',
        objective: 'Audit',
        steps: [{ description: 'Audit', toolName: 'inspect_data_quality', reason: 'Check' }],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(strTrue.valid, false);

    const badObj = validateAgentPlan(
      {
        planId: 'p3',
        needsPlan: true,
        objective: 12345,
        steps: [{ description: 'Audit', toolName: 'inspect_data_quality', reason: 'Check' }],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(badObj.valid, false);

    const badPlanId = validateAgentPlan(
      {
        planId: { bad: true },
        needsPlan: false,
        objective: 'Simple',
        steps: [],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(badPlanId.valid, false);

    const tooManyCols = validateAgentPlan(
      {
        planId: 'p4',
        needsPlan: true,
        objective: 'Profile dataset',
        steps: [
          {
            description: 'Profile columns',
            toolName: 'profile_dataset',
            reason: 'Check schema',
            targetColumns: Array.from({ length: 16 }, (_, i) => (i === 0 ? 'revenue' : `extra_${i}`)),
          },
        ],
      },
      schemaCols,
      'fallback',
    );
    assert.equal(tooManyCols.valid, true);
    assert.ok(tooManyCols.warnings.some((w) => w.includes('capped to 12')));
    assert.deepEqual(tooManyCols.plan?.steps[0].targetColumns, ['revenue']);
  });

  // 13. Phase 1.1: Adaptive steps cannot grow without bound and remain distinguishable
  await test('13. Adaptive steps respect maxAdaptiveSteps and stay marked adaptive: true', () => {
    let plan: AgentPlan = {
      planId: 'plan_adapt_cap',
      objective: 'Profile once',
      complexity: 'complex',
      needsPlan: true,
      steps: [
        { id: 's1', order: 1, description: 'Profile', toolName: 'profile_dataset', reason: 'Initial', status: 'completed' },
      ],
      status: 'running',
      warnings: [],
      createdAt: new Date().toISOString(),
    };

    const a1 = startPlanStep(plan, 'inspect_data_quality', 'severity=all', { maxAdaptiveSteps: 2 });
    assert.equal(a1.adaptiveLimitReached, undefined);
    assert.ok(a1.stepId);
    plan = a1.plan;
    assert.equal(plan.steps[1].adaptive, true);

    const a2 = startPlanStep(plan, 'propose_cleaning', 'focus=nulls', { maxAdaptiveSteps: 2 });
    assert.equal(a2.adaptiveLimitReached, undefined);
    assert.ok(a2.stepId);
    plan = a2.plan;
    assert.equal(plan.steps[2].adaptive, true);

    const a3 = startPlanStep(plan, 'run_eda_and_chart', 'chart_type=histogram', { maxAdaptiveSteps: 2 });
    assert.equal(a3.adaptiveLimitReached, true);
    assert.equal(a3.stepId, null);
    assert.equal(a3.plan.steps.length, 3);
    assert.ok(a3.plan.warnings.some((w) => w.includes('Adaptive step limit reached')));
  });

  // 14. Phase 1.1: Orchestration endpoint failure handling (no step stuck running)
  await test('14. Orchestration failure finalizes plan cleanly without leaving any step stuck running', async () => {
    // Case A: Simple request with no plan throws meaningful error
    await assert.rejects(
      () =>
        runPlannedAgentTurn({
          question: 'How many rows?',
          dataset,
          profile,
          deps: {
            async requestPlan() {
              return { valid: true, needsPlan: false };
            },
            async requestOrchestrate() {
              throw new Error('Upstream 503 service unavailable');
            },
          },
        }),
      /Upstream 503 service unavailable/,
    );

    // Case B: Complex request with plan returns finalized failed plan & meaningful answer
    const res = await runPlannedAgentTurn({
      question: 'Run a comprehensive audit and cleaning plan',
      dataset,
      profile,
      deps: {
        async requestPlan() {
          return {
            valid: true,
            needsPlan: true,
            plan: {
              planId: 'plan_orch_fail',
              needsPlan: true,
              objective: 'Audit and propose cleaning',
              steps: [
                { description: 'Audit quality', toolName: 'inspect_data_quality', reason: 'Find issues' },
                { description: 'Propose cleaning', toolName: 'propose_cleaning', reason: 'Draft fixes' },
              ],
            },
          };
        },
        async requestOrchestrate() {
          throw new Error('Gemini API timeout');
        },
      },
    });
    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'failed');
    assert.ok(res.plan?.steps.every((s) => s.status !== 'running' && s.status !== 'pending'));
    assert.ok(res.plan?.steps.every((s) => s.status === 'skipped'));
    assert.ok(res.answer.includes('Gemini API timeout'));
  });

  // 15. Phase 1.1: Previously completed results survive a later orchestration failure
  await test('15. Previously completed tool results remain available after a later orchestration failure', async () => {
    let round = 0;
    const res = await runPlannedAgentTurn({
      question: 'Plot quantity vs revenue and then train a model',
      dataset,
      profile,
      deps: {
        async requestPlan() {
          return {
            valid: true,
            needsPlan: true,
            plan: {
              planId: 'plan_preserve_results',
              needsPlan: true,
              objective: 'Plot chart then train ML model',
              steps: [
                {
                  description: 'Plot scatter of quantity vs revenue',
                  toolName: 'run_eda_and_chart',
                  reason: 'Explore relationship',
                  targetColumns: ['quantity', 'revenue'],
                },
                {
                  description: 'Train model predicting revenue',
                  toolName: 'train_ml_model',
                  reason: 'Predict revenue',
                  targetColumns: ['revenue'],
                },
              ],
            },
          };
        },
        async requestOrchestrate() {
          round += 1;
          if (round === 1) {
            return {
              status: 'tool_calls',
              calls: [
                {
                  id: 'c_chart',
                  name: 'run_eda_and_chart',
                  arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
                },
              ],
              steps: [
                {
                  type: 'function_call',
                  id: 'c_chart',
                  name: 'run_eda_and_chart',
                  arguments: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
                },
              ],
            };
          }
          throw new Error('Network dropped on round 2');
        },
      },
    });

    assert.equal(res.hadToolErrors, true);
    assert.equal(res.plan?.status, 'completed_with_errors');
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.equal(res.plan?.steps[1].status, 'skipped');
    assert.equal(res.toolTraces.length, 1);
    assert.ok(res.inlineChart && res.inlineChart.chartType === 'scatter');
    assert.ok(res.answer.includes('Network dropped on round 2'));
    assert.ok(res.answer.includes('1 tool step completed'));
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
