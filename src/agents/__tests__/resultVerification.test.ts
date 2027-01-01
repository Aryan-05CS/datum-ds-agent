import assert from 'node:assert/strict';
import {
  compareNumericValues,
  verifyAgentResult,
  type ExecutedToolArtifact,
} from '../resultVerification.ts';
import type { ToolExecutionRecord } from '../dynamicOrchestrator.ts';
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
    name: 'ver_orders.csv',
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
  const schemaCols = profile.columns.map((c) => c.name);

  // 1. Correct dataset row count is verified
  await test('1. Verifies accurate dataset row count against profile_dataset output', () => {
    const artifacts: ExecutedToolArtifact[] = [
      {
        id: 'a1',
        toolName: 'profile_dataset',
        args: {},
        round: 1,
        failed: false,
        outputJson: {
          rowCount: 22,
          columnCount: 6,
          missingPercent: 0.76,
          duplicateRowCount: 1,
          columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
        },
      },
    ];
    const summary = verifyAgentResult({
      finalAnswer: 'The dataset has 22 rows and 6 columns with 1 duplicate row.',
      evidence: { artifacts, executedHistory: [], profile, schemaColumns: schemaCols },
    });
    assert.equal(summary.overallStatus, 'verified');
    assert.equal(summary.contradictedCount, 0);
    assert.ok(summary.records.some((r) => r.category === 'dataset' && r.status === 'verified' && r.observedValue === 22));
  });

  // 2. Incorrect dataset row count is contradicted
  await test('2. Contradicts inaccurate dataset row count claim', () => {
    const artifacts: ExecutedToolArtifact[] = [
      {
        id: 'a1',
        toolName: 'profile_dataset',
        args: {},
        round: 1,
        failed: false,
        outputJson: {
          rowCount: 22,
          columnCount: 6,
          columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
        },
      },
    ];
    const summary = verifyAgentResult({
      finalAnswer: 'The dataset contains 500 rows across 6 columns.',
      evidence: { artifacts, executedHistory: [], profile, schemaColumns: schemaCols },
    });
    assert.equal(summary.overallStatus, 'contradicted');
    assert.ok(summary.contradictedCount >= 1);
    assert.ok(summary.records.some((r) => r.status === 'contradicted' && r.expectedValue === 22 && r.observedValue === 500));
  });

  // 3. Correct column references are verified
  await test('3. Verifies valid schema column references in final answer', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'We examined column `revenue` and plotted quantity vs revenue.',
      evidence: {
        artifacts: [
          {
            id: 'a1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              columnCount: 6,
              columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'verified');
    assert.ok(summary.records.some((r) => r.description.includes('revenue') && r.status === 'verified'));
    assert.ok(summary.records.some((r) => r.description.includes('quantity') && r.status === 'verified'));
  });

  // 4. Unknown column references are contradicted
  await test('4. Flags unknown schema column references as contradicted', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'We trained on target column imaginary_churn_rate.',
      evidence: {
        artifacts: [
          {
            id: 'a1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              columnCount: 6,
              columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'contradicted');
    assert.ok(
      summary.records.some(
        (r) => r.status === 'contradicted' && r.observedValue === 'imaginary_churn_rate',
      ),
    );
  });

  // 5. Missing required tool output is identified
  await test('5. Identifies missing required tool output fields safely', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'Dataset profiling completed.',
      evidence: {
        artifacts: [
          {
            id: 'a1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: { datasetName: 'ver_orders.csv' }, // missing rowCount, columnCount, columns
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'unverified');
    assert.ok(summary.unverifiedCount >= 1);
    assert.ok(summary.records.some((r) => r.toolName === 'profile_dataset' && r.status === 'unverified'));
  });

  // 6. Legitimate empty quality results are not treated as failure
  await test('6. Treats legitimate zero-issue quality audit as verified rather than failure', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'Quality audit found 0 data quality issues.',
      evidence: {
        artifacts: [
          {
            id: 'q1',
            toolName: 'inspect_data_quality',
            args: { severity_filter: 'all' },
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              missingCells: 0,
              missingPercent: 0,
              duplicateRowCount: 0,
              totalIssuesFound: 0,
              filteredIssues: [],
            },
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'verified');
    assert.equal(summary.contradictedCount, 0);
    assert.equal(summary.unverifiedCount, 0);
  });

  // 7. Cleaning proposals are not misrepresented as completed cleaning
  await test('7. Contradicts final response claiming cleaning proposals already modified raw dataset', () => {
    const cleaningArtifact: ExecutedToolArtifact = {
      id: 'c1',
      toolName: 'propose_cleaning',
      args: { issue_focus: 'duplicates' },
      round: 1,
      failed: false,
      outputJson: {
        rawDatasetModified: false,
        proposals: [
          {
            title: 'Remove exact duplicate rows',
            column: 'Dataset',
            sqlProposal: 'SELECT DISTINCT * FROM active_dataset',
          },
        ],
      },
    };

    const badSummary = verifyAgentResult({
      finalAnswer: 'I already cleaned the dataset and removed all duplicates from your file.',
      evidence: { artifacts: [cleaningArtifact], executedHistory: [], schemaColumns: schemaCols },
    });
    assert.equal(badSummary.overallStatus, 'contradicted');
    assert.ok(badSummary.records.some((r) => r.status === 'contradicted' && r.toolName === 'propose_cleaning'));

    const goodSummary = verifyAgentResult({
      finalAnswer: 'Prepared 1 read-only cleaning SQL suggestion; your raw dataset remains unchanged.',
      evidence: { artifacts: [cleaningArtifact], executedHistory: [], schemaColumns: schemaCols },
    });
    assert.equal(goodSummary.overallStatus, 'verified');
  });

  // 8. Chart data is structurally validated
  await test('8. Validates inlineChart structural completeness', () => {
    const badChartSummary = verifyAgentResult({
      finalAnswer: 'Chart is ready.',
      evidence: {
        artifacts: [
          {
            id: 'ch1',
            toolName: 'run_eda_and_chart',
            args: { chart_type: 'histogram', x_column: 'revenue' },
            round: 1,
            failed: false,
            outputJson: { chartType: 'histogram', column: 'revenue' },
            inlineChart: undefined,
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(badChartSummary.overallStatus, 'unverified');
    assert.ok(badChartSummary.records.some((r) => r.category === 'chart' && r.status === 'unverified'));

    const goodChartSummary = verifyAgentResult({
      finalAnswer: 'Histogram of revenue is plotted.',
      evidence: {
        artifacts: [
          {
            id: 'ch2',
            toolName: 'run_eda_and_chart',
            args: { chart_type: 'histogram', x_column: 'revenue' },
            round: 1,
            failed: false,
            outputJson: { chartType: 'histogram', column: 'revenue' },
            inlineChart: {
              title: 'Distribution of revenue',
              chartType: 'histogram',
              xLabel: 'revenue',
              yLabel: 'Count',
              data: [{ label: '20-40', count: 5 }],
              caption: 'Mean 52',
            },
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(goodChartSummary.overallStatus, 'verified');
  });

  // 9. Chart axis references are checked against actual results
  await test('9. Detects when chart axis differs from requested x_column or y_column', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'Rendered chart.',
      evidence: {
        artifacts: [
          {
            id: 'ch_axis',
            toolName: 'run_eda_and_chart',
            args: { chart_type: 'scatter', x_column: 'quantity', y_column: 'discount' },
            round: 1,
            failed: false,
            outputJson: {
              chartType: 'scatter',
              xColumn: 'quantity',
              yColumn: 'revenue', // fell back to revenue instead of discount
              pairedRows: 21,
              pearsonR: 0.72,
            },
            inlineChart: {
              title: 'quantity vs revenue',
              chartType: 'scatter',
              xLabel: 'quantity',
              yLabel: 'revenue',
              data: [{ x: 2, y: 20 }],
              caption: '21 paired rows',
            },
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'partially_verified');
    assert.ok(summary.records.some((r) => r.category === 'chart' && r.observedValue === 'revenue'));
  });

  // 10. Unsupported chart conclusions are not verified
  await test('10. Flags unsupported chart conclusions when chart is empty or unexecuted', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'The scatter plot reveals a clear upward relationship across rows.',
      evidence: {
        artifacts: [
          {
            id: 'ch_empty',
            toolName: 'run_eda_and_chart',
            args: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
            round: 1,
            failed: false,
            outputJson: { chartType: 'scatter', xColumn: 'quantity', yColumn: 'revenue', pairedRows: 0 },
            inlineChart: {
              title: 'quantity vs revenue',
              chartType: 'scatter',
              xLabel: 'quantity',
              yLabel: 'revenue',
              data: [],
              caption: '0 paired rows',
            },
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.notEqual(summary.overallStatus, 'verified');
    assert.ok(summary.records.some((r) => r.category === 'chart' && r.status === 'unverified'));
  });

  // 11. Correct ML metrics are verified
  await test('11. Verifies accurate ML metrics including split scope distinction', () => {
    const summary = verifyAgentResult({
      finalAnswer:
        'Trained Ridge Linear Regression predicting revenue on the 80/20 held-out test split (does not guarantee unseen real-world data): R² = 0.842, RMSE = 4.12.',
      evidence: {
        artifacts: [
          {
            id: 'ml1',
            toolName: 'train_ml_model',
            args: { target_column: 'revenue', model_kind: 'auto' },
            round: 1,
            failed: false,
            outputJson: {
              success: true,
              modelLabel: 'Ridge Linear Regression',
              task: 'regression',
              targetColumn: 'revenue',
              trainRowCount: 17,
              testRowCount: 5,
              metrics: { r2: 0.8423, rmse: 4.119, mae: 3.1 },
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'verified');
    assert.equal(summary.contradictedCount, 0);
    assert.ok(summary.records.some((r) => r.description.includes('R²') && r.status === 'verified'));
    assert.ok(summary.records.some((r) => r.description.includes('RMSE') && r.status === 'verified'));
  });

  // 12. Incorrect ML metrics are contradicted
  await test('12. Contradicts fabricated or mismatched ML metrics', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'The regression model achieved R² = 0.99 on the held-out test split.',
      evidence: {
        artifacts: [
          {
            id: 'ml2',
            toolName: 'train_ml_model',
            args: { target_column: 'revenue', model_kind: 'auto' },
            round: 1,
            failed: false,
            outputJson: {
              success: true,
              modelLabel: 'Ridge Linear Regression',
              task: 'regression',
              targetColumn: 'revenue',
              trainRowCount: 17,
              testRowCount: 5,
              metrics: { r2: 0.42, rmse: 9.5 },
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'contradicted');
    assert.ok(summary.records.some((r) => r.status === 'contradicted' && r.observedValue === 0.99));
  });

  // 13. Missing model evaluation metrics prevent performance claims from being verified
  await test('13. Contradicts ML performance claims when model failed or metrics are absent', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'The model reached Accuracy = 92.5% predicting region.',
      evidence: {
        artifacts: [
          {
            id: 'ml_fail',
            toolName: 'train_ml_model',
            args: { target_column: 'region', model_kind: 'auto' },
            round: 1,
            failed: true,
            error: 'At least 15 valid rows required.',
            outputJson: { success: false, error: 'At least 15 valid rows required.' },
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'contradicted');
    assert.ok(summary.records.some((r) => r.category === 'model' && r.status === 'contradicted'));
  });

  // 14. Floating-point tolerance works correctly
  await test('14. Applies rounding-aware floating-point tolerance without letting integer counts drift', () => {
    assert.equal(
      compareNumericValues(0.84231, 0.842, { reportedDecimals: 3 }).matches,
      true,
    );
    assert.equal(
      compareNumericValues(0.84231, 0.91, { reportedDecimals: 2 }).matches,
      false,
    );
    assert.equal(compareNumericValues(22, 22, { integerExact: true }).matches, true);
    assert.equal(compareNumericValues(22, 23, { integerExact: true }).matches, false);
  });

  // 15. Unsupported numeric claims are identified
  await test('15. Marks unsupported percentage and metric claims as unverified', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'Customer retention is 73.4% overall.',
      evidence: {
        artifacts: [],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'unverified');
    assert.ok(summary.unverifiedCount >= 1);
    assert.ok(summary.records.some((r) => r.status === 'unverified' && r.observedValue === '73.4%'));
  });

  // 16. Contradictory conclusions are detected
  await test('16. Detects contradictory quality and correlation conclusions', () => {
    const summary = verifyAgentResult({
      finalAnswer:
        'The dataset is completely clean with no data quality issues, and the scatter plot shows a strong positive correlation (r = 0.88).',
      evidence: {
        artifacts: [
          {
            id: 'q1',
            toolName: 'inspect_data_quality',
            args: { severity_filter: 'all' },
            round: 1,
            failed: false,
            outputJson: { rowCount: 22, totalIssuesFound: 4, filteredIssues: [{ severity: 'high' }] },
          },
          {
            id: 'ch1',
            toolName: 'run_eda_and_chart',
            args: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
            round: 2,
            failed: false,
            outputJson: {
              chartType: 'scatter',
              xColumn: 'quantity',
              yColumn: 'revenue',
              pairedRows: 21,
              pearsonR: -0.05,
            },
            inlineChart: {
              title: 'quantity vs revenue',
              chartType: 'scatter',
              xLabel: 'quantity',
              yLabel: 'revenue',
              data: [{ x: 1, y: 20 }],
              caption: 'r = -0.05',
            },
          },
        ],
        executedHistory: [],
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'contradicted');
    assert.ok(summary.contradictedCount >= 3);
  });

  // 17. Missing optional fields do not automatically cause failure
  await test('17. Does not fail when optional tool fields (e.g. pearsonR, numeric mean) are omitted', () => {
    const summary = verifyAgentResult({
      finalAnswer: 'Profiled 22 rows across 6 columns and plotted quantity vs revenue.',
      evidence: {
        artifacts: [
          {
            id: 'p1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              columnCount: 6,
              columns: [{ name: 'region', type: 'categorical', nonNullCount: 22, missingCount: 0 }],
            },
          },
          {
            id: 'c1',
            toolName: 'run_eda_and_chart',
            args: { chart_type: 'scatter', x_column: 'quantity', y_column: 'revenue' },
            round: 2,
            failed: false,
            outputJson: {
              chartType: 'scatter',
              xColumn: 'quantity',
              yColumn: 'revenue',
              pairedRows: 21,
              pearsonR: null,
            },
            inlineChart: {
              title: 'quantity vs revenue',
              chartType: 'scatter',
              xLabel: 'quantity',
              yLabel: 'revenue',
              data: [{ x: 2, y: 20 }],
              caption: '21 rows',
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(summary.overallStatus, 'verified');
    assert.equal(summary.contradictedCount, 0);
  });

  // 18. Verification does not mutate source execution records
  await test('18. Leaves source artifacts, execution history, and profile unmutated', () => {
    const artifacts: ExecutedToolArtifact[] = [
      {
        id: 'p1',
        toolName: 'profile_dataset',
        args: { focus_columns: ['revenue'] },
        round: 1,
        failed: false,
        outputJson: {
          rowCount: 22,
          columnCount: 6,
          columns: [{ name: 'revenue', type: 'numeric' }],
        },
      },
    ];
    const history: ToolExecutionRecord[] = [
      {
        id: 'p1',
        toolName: 'profile_dataset',
        argsSignature: 'profile_dataset:{}',
        argsSummary: 'default',
        failed: false,
        outcomeSummary: '22 rows',
        round: 1,
      },
    ];
    const beforeArt = JSON.stringify(artifacts);
    const beforeHist = JSON.stringify(history);
    const beforeProf = JSON.stringify(profile);

    verifyAgentResult({
      finalAnswer: '22 rows and 6 columns inspected.',
      evidence: { artifacts, executedHistory: history, profile, schemaColumns: schemaCols },
    });

    assert.equal(JSON.stringify(artifacts), beforeArt);
    assert.equal(JSON.stringify(history), beforeHist);
    assert.equal(JSON.stringify(profile), beforeProf);
  });

  // 19. Verification does not execute any tools during runner pass
  await test('19. Runner verification pass never triggers executeTool', async () => {
    let toolCalls = 0;
    let verifierRan = false;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'ver_no_exec',
            needsPlan: true,
            objective: 'Profile dataset',
            steps: [{ description: 'Profile', toolName: 'profile_dataset', reason: 'Inspect' }],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'profile_dataset', arguments: {}, reason: 'Run profile' },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Done' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Inspected 22 rows and 6 columns.' };
      },
      executeTool(params) {
        toolCalls += 1;
        return {
          trace: { id: params.call.id, toolName: 'profile_dataset', argsSummary: 'default', outcomeSummary: '22 rows' },
          outputJson: {
            rowCount: 22,
            columnCount: 6,
            columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
          },
        };
      },
      verifyResult(input) {
        verifierRan = true;
        return verifyAgentResult(input);
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Profile this dataset and check columns step by step',
      dataset,
      profile,
      deps,
    });
    assert.equal(verifierRan, true);
    assert.equal(toolCalls, 1);
    assert.equal(res.verification?.overallStatus, 'verified');
    assert.equal(res.plan?.verification?.overallStatus, 'verified');
  });

  // 20. Verification exceptions are handled safely
  await test('20. Handles exceptions inside verifyResult safely without leaving running steps', async () => {
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'ver_throw',
            needsPlan: true,
            objective: 'Profile dataset',
            steps: [{ description: 'Profile', toolName: 'profile_dataset', reason: 'Inspect' }],
          },
        };
      },
      async requestDecision(payload) {
        if (payload.executedHistory.length === 0) {
          return {
            valid: true,
            decision: { action: 'execute', toolName: 'profile_dataset', arguments: {}, reason: 'Run profile' },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Done' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Inspected 22 rows.' };
      },
      verifyResult() {
        throw new Error('Simulated verification crash');
      },
    };

    const res = await runPlannedAgentTurn({
      question: 'Profile this dataset and check schema step by step',
      dataset,
      profile,
      deps,
    });
    assert.equal(res.verification?.overallStatus, 'unverified');
    assert.ok(res.verification?.warnings.some((w) => w.includes('Simulated verification crash')));
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.ok(res.plan?.steps.every((s) => s.status !== 'running' && s.status !== 'pending'));
  });

  // 21. Earlier successful results remain available when a later operation fails
  await test('21. Preserves earlier successful results and marks overall status partially_verified on later tool failure', async () => {
    let step = 0;
    const deps: AgentRunDependencies = {
      async requestPlan() {
        return {
          valid: true,
          needsPlan: true,
          plan: {
            planId: 'ver_preserve',
            needsPlan: true,
            objective: 'Plot scatter then try failing ML model',
            steps: [
              { description: 'Plot scatter', toolName: 'run_eda_and_chart', reason: 'Plot', targetColumns: ['quantity', 'revenue'] },
              { description: 'Train ML model', toolName: 'train_ml_model', reason: 'Train', targetColumns: ['revenue'] },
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
              reason: 'Plot first.',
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
              reason: 'Try model.',
            },
          };
        }
        return { valid: true, decision: { action: 'finish', reason: 'Report results.' } };
      },
      async requestOrchestrate() {
        return { status: 'final', answer: 'Plotted quantity vs revenue; model training failed.' };
      },
      executeTool(params) {
        if (params.call.name === 'train_ml_model') {
          return {
            trace: { id: params.call.id, toolName: 'train_ml_model', argsSummary: 'target=revenue', outcomeSummary: 'Failed: insufficient rows' },
            outputJson: { success: false, error: 'At least 15 valid rows required.' },
          };
        }
        return {
          trace: { id: params.call.id, toolName: 'run_eda_and_chart', argsSummary: 'scatter', outcomeSummary: 'Plotted scatter' },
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
      question: 'Plot quantity vs revenue and train a model',
      dataset,
      profile,
      deps,
    });
    assert.ok(res.inlineChart && res.inlineChart.chartType === 'scatter');
    assert.equal(res.plan?.steps[0].status, 'completed');
    assert.equal(res.plan?.steps[1].status, 'failed');
    assert.equal(res.verification?.overallStatus, 'partially_verified');
  });

  // 22. Overall verification status accurately reflects individual findings
  await test('22. Computes overallStatus accurately across verified, partial, unverified, and contradicted combinations', () => {
    const clean = verifyAgentResult({
      finalAnswer: 'Inspected 22 rows and 6 columns.',
      evidence: {
        artifacts: [
          {
            id: 'p1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              columnCount: 6,
              columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(clean.overallStatus, 'verified');

    const mixedPartial = verifyAgentResult({
      finalAnswer: 'Inspected 22 rows, and conversion rate is 14.2%.',
      evidence: {
        artifacts: [
          {
            id: 'p1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              columnCount: 6,
              columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(mixedPartial.overallStatus, 'partially_verified');
    assert.ok(mixedPartial.verifiedCount >= 1 && mixedPartial.unverifiedCount >= 1);

    const onlyUnverified = verifyAgentResult({
      finalAnswer: 'Retention is 45%.',
      evidence: { artifacts: [], executedHistory: [], schemaColumns: schemaCols },
    });
    assert.equal(onlyUnverified.overallStatus, 'unverified');

    const hasContradicted = verifyAgentResult({
      finalAnswer: 'Inspected 22 rows and 99 columns.',
      evidence: {
        artifacts: [
          {
            id: 'p1',
            toolName: 'profile_dataset',
            args: {},
            round: 1,
            failed: false,
            outputJson: {
              rowCount: 22,
              columnCount: 6,
              columns: schemaCols.map((name) => ({ name, type: 'numeric' })),
            },
          },
        ],
        executedHistory: [],
        profile,
        schemaColumns: schemaCols,
      },
    });
    assert.equal(hasContradicted.overallStatus, 'contradicted');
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
