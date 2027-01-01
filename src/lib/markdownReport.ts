import type { AgentPipelineResult, DatasetProfile, QaMessage, RawDataset } from '../types';
import type { AcceptedSqlStep } from '../workers/duckdb.protocol';
import type { TrainedMlModel } from './mlEngine';
import { formatNumber } from './analytics';

export function buildMarkdownReport(params: {
  dataset: RawDataset;
  profile: DatasetProfile;
  pipeline: AgentPipelineResult | null;
  acceptedSqlSteps: AcceptedSqlStep[];
  qaMessages: QaMessage[];
  trainedModels?: TrainedMlModel[];
}): string {
  const { dataset, profile, pipeline, acceptedSqlSteps, qaMessages, trainedModels = [] } = params;
  const generatedAt = new Date().toISOString();

  const lines: string[] = [];
  lines.push(`# Data Science Analysis Report: ${dataset.name}`);
  lines.push('');
  lines.push(
    `Generated: ${generatedAt}  |  Execution: Local DuckDB-Wasm (raw_dataset immutable)  |  Rows: ${profile.rowCount.toLocaleString()}  |  Columns: ${profile.columnCount}`,
  );
  lines.push('');

  if (pipeline) {
    lines.push('## 1. Executive Summary');
    lines.push('');
    lines.push(pipeline.executiveSummary);
    lines.push('');
    lines.push(`> **Quality Verdict:** ${pipeline.qualityVerdict}`);
    lines.push('');
  } else {
    lines.push('## 1. Dataset Overview');
    lines.push('');
    lines.push(
      `Automated deterministic profile for \`${dataset.name}\` containing **${profile.rowCount.toLocaleString()}** rows and **${profile.columnCount}** columns (${profile.numericColumns.length} numeric, ${profile.categoricalColumns.length} categorical, ${profile.datetimeColumns.length} datetime, ${profile.booleanColumns.length} boolean, ${profile.textColumns.length} text).`,
    );
    lines.push('');
  }

  lines.push('## 2. Dataset Health & Integrity');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | ---: |');
  lines.push(`| Total rows | ${profile.rowCount.toLocaleString()} |`);
  lines.push(`| Total columns | ${profile.columnCount} |`);
  lines.push(`| Complete rows (no missing values) | ${profile.completeRowCount.toLocaleString()} |`);
  lines.push(
    `| Missing cells | ${profile.missingCells.toLocaleString()} (${profile.missingPercent.toFixed(2)}%) |`,
  );
  lines.push(
    `| Duplicate rows | ${profile.duplicateRowCount.toLocaleString()} (${profile.duplicatePercent.toFixed(2)}%) |`,
  );
  lines.push(`| Quality issues flagged | ${profile.issues.length} |`);
  lines.push(`| Executed & accepted cleaning SQL steps | ${acceptedSqlSteps.length} |`);
  lines.push('');

  lines.push('## 3. Schema Preview');
  lines.push('');
  lines.push('| Column | Type | Non-Null | Missing % | Unique | Sample Values |');
  lines.push('| --- | --- | ---: | ---: | ---: | --- |');
  for (const col of profile.columns) {
    const samples = col.sampleValues.map((s) => s.replace(/\|/g, '\\|')).join(', ');
    lines.push(
      `| \`${col.name}\` | ${col.inferredType} | ${col.nonNullCount} | ${col.missingPercent.toFixed(1)}% | ${col.uniqueCount} | ${samples} |`,
    );
  }
  lines.push('');

  lines.push('## 4. Data Quality Audit (Missing Values & Outliers)');
  lines.push('');
  if (profile.issues.length === 0) {
    lines.push('No missing values, duplicates, constant columns, or statistical outliers were detected.');
    lines.push('');
  } else {
    lines.push('| Severity | Category | Column | Issue | Metric |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const issue of profile.issues) {
      lines.push(
        `| ${issue.severity.toUpperCase()} | ${issue.category} | ${issue.column ? `\`${issue.column}\`` : 'Dataset'} | ${issue.title} | ${issue.metric} |`,
      );
    }
    lines.push('');
  }

  lines.push('## 5. Executed & Accepted Cleaning SQL Steps');
  lines.push('');
  if (acceptedSqlSteps.length === 0) {
    lines.push(
      'No cleaning SQL steps were staged and promoted into `active_dataset`. The raw upload (`raw_dataset`) remains unchanged.',
    );
    lines.push('');
  } else {
    lines.push(
      `Only SQL transformations that passed guardrails, executed in \`candidate_cleaned\`, and were explicitly accepted into \`active_dataset\` are recorded below (${acceptedSqlSteps.length} step${acceptedSqlSteps.length === 1 ? '' : 's'}). \`raw_dataset\` was never modified.`,
    );
    lines.push('');
    acceptedSqlSteps.forEach((step, idx) => {
      lines.push(`### Step ${idx + 1}: ${step.title}`);
      lines.push('');
      lines.push(
        `- **Accepted:** ${step.acceptedAt}`,
      );
      lines.push(
        `- **Row count:** ${step.rowCountBefore.toLocaleString()} → ${step.rowCountAfter.toLocaleString()} (${step.rowCountAfter - step.rowCountBefore >= 0 ? '+' : ''}${step.rowCountAfter - step.rowCountBefore})`,
      );
      lines.push(
        `- **Null rate:** ${step.missingRateBefore.toFixed(2)}% → ${step.missingRateAfter.toFixed(2)}%`,
      );
      lines.push('');
      lines.push('```sql');
      lines.push(step.sql);
      lines.push('```');
      lines.push('');
    });
  }

  const numericCols = profile.columns.filter((c) => c.numericStats);
  if (numericCols.length > 0) {
    lines.push('## 6. Numeric Summary Statistics');
    lines.push('');
    lines.push('| Column | Count | Mean | Median | Std Dev | Min | Q1 | Q3 | Max | Skew | IQR Outliers |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const col of numericCols) {
      const s = col.numericStats!;
      const o = col.outliers!;
      lines.push(
        `| \`${col.name}\` | ${s.count} | ${formatNumber(s.mean)} | ${formatNumber(s.median)} | ${formatNumber(s.stdDev)} | ${formatNumber(s.min)} | ${formatNumber(s.q1)} | ${formatNumber(s.q3)} | ${formatNumber(s.max)} | ${s.skewness.toFixed(2)} | ${o.iqrOutlierCount} |`,
      );
    }
    lines.push('');
  }

  if (profile.topCorrelations.length > 0) {
    lines.push('## 7. Top Pearson Correlations');
    lines.push('');
    lines.push('| Column X | Column Y | Pearson r | Strength | Direction | Paired n |');
    lines.push('| --- | --- | ---: | --- | --- | ---: |');
    for (const pair of profile.topCorrelations.slice(0, 10)) {
      lines.push(
        `| \`${pair.x}\` | \`${pair.y}\` | ${pair.r.toFixed(3)} | ${pair.strength} | ${pair.direction} | ${pair.n} |`,
      );
    }
    lines.push('');
    if (pipeline && pipeline.correlationInsights.length > 0) {
      for (const note of pipeline.correlationInsights) {
        lines.push(`- ${note}`);
      }
      lines.push('');
    }
  }

  if (pipeline && pipeline.keyFindings.length > 0) {
    lines.push('## 8. Key Analytical Findings');
    lines.push('');
    for (const f of pipeline.keyFindings) {
      const cols = f.columns.map((c) => `\`${c}\``).join(', ');
      lines.push(`- **${f.headline}** (${f.metric}${cols ? ` · ${cols}` : ''}): ${f.explanation}`);
    }
    lines.push('');
  }

  if (pipeline && pipeline.chartRecommendations.length > 0) {
    lines.push('## 9. Recommended Visualizations');
    lines.push('');
    for (const c of pipeline.chartRecommendations) {
      const cols = c.yColumn ? `\`${c.xColumn}\` vs \`${c.yColumn}\`` : `\`${c.xColumn}\``;
      lines.push(`- **${c.title}** (${c.chartType}, ${cols}): ${c.caption}`);
    }
    lines.push('');
  }

  if (trainedModels.length > 0) {
    lines.push('## 10. Machine Learning Models & Evaluation (80/20 Split)');
    lines.push('');
    lines.push('| Model | Target | Task | Train / Test Rows | Primary Metrics |');
    lines.push('| --- | --- | --- | ---: | --- |');
    for (const m of trainedModels) {
      const metricText =
        m.task === 'regression'
          ? `R²=${(m.metrics.r2 ?? 0).toFixed(3)}, MAE=${(m.metrics.mae ?? 0).toFixed(2)}, RMSE=${(m.metrics.rmse ?? 0).toFixed(2)}`
          : `Acc=${((m.metrics.accuracy ?? 0) * 100).toFixed(1)}%${m.metrics.f1 !== undefined ? `, F1=${(m.metrics.f1 * 100).toFixed(1)}%` : ''}`;
      lines.push(
        `| ${m.modelLabel} | \`${m.targetColumn}\` | ${m.task.replace(/_/g, ' ')} | ${m.trainRowCount} / ${m.testRowCount} | ${metricText} |`,
      );
    }
    lines.push('');
    for (const m of trainedModels) {
      lines.push(`- **${m.modelLabel} → \`${m.targetColumn}\`:** ${m.plainEnglishSummary}`);
    }
    lines.push('');
  }

  const qaPairs = qaMessages.filter((m) => !m.error);
  if (qaPairs.length > 0) {
    const qaSectionNum = trainedModels.length > 0 ? 11 : 10;
    lines.push(`## ${qaSectionNum}. Assistant Chat & Tool Transcript`);
    lines.push('');
    for (const msg of qaPairs) {
      if (msg.role === 'user') {
        lines.push(`**Q:** ${msg.content}`);
        lines.push('');
      } else {
        lines.push(`**A:** ${msg.content}`);
        if (msg.toolTraces && msg.toolTraces.length > 0) {
          lines.push('');
          lines.push(
            `Tools invoked: ${msg.toolTraces.map((t) => `\`${t.toolName}\` (${t.outcomeSummary})`).join('; ')}`,
          );
        }
        if (msg.sqlExecuted) {
          lines.push('');
          lines.push('```sql');
          lines.push(msg.sqlExecuted);
          lines.push('```');
        }
        if (msg.citations && msg.citations.length > 0) {
          lines.push('');
          lines.push(
            `Citations: ${msg.citations.map((c) => `\`${c.column}\` (${c.metric} = ${c.value})`).join('; ')}`,
          );
        }
        lines.push('');
      }
    }
  }

  lines.push('---');
  lines.push('*Report compiled with Datum Data Science AI Agent. Raw input data (`raw_dataset`) stayed local and immutable.*');
  return lines.join('\n');
}
