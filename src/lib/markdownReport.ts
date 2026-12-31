import type { AgentPipelineResult, DatasetProfile, QaMessage, RawDataset } from '../types';
import { formatNumber } from './analytics';

export function buildMarkdownReport(params: {
  dataset: RawDataset;
  profile: DatasetProfile;
  pipeline: AgentPipelineResult | null;
  acceptedProposalIds: Set<string>;
  qaMessages: QaMessage[];
}): string {
  const { dataset, profile, pipeline, acceptedProposalIds, qaMessages } = params;
  const generatedAt = new Date().toISOString();

  const lines: string[] = [];
  lines.push(`# Data Science Analysis Report: ${dataset.name}`);
  lines.push('');
  lines.push(
    `Generated: ${generatedAt}  |  Source mode: Read-only raw snapshot  |  Rows: ${profile.rowCount.toLocaleString()}  |  Columns: ${profile.columnCount}`,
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

  if (pipeline && pipeline.cleaningProposals.length > 0) {
    const selected = pipeline.cleaningProposals.filter((p) => acceptedProposalIds.has(p.id));
    lines.push('## 5. Proposed Cleaning Steps (Non-Destructive)');
    lines.push('');
    lines.push(
      `Raw uploaded data remains read-only. ${selected.length} of ${pipeline.cleaningProposals.length} proposed steps are marked as approved for downstream ETL.`,
    );
    lines.push('');
    for (const prop of pipeline.cleaningProposals) {
      const status = acceptedProposalIds.has(prop.id) ? 'Approved' : 'Pending Review';
      lines.push(`### ${prop.column} — ${prop.strategy} (${status})`);
      lines.push('');
      lines.push(`- **Issue:** ${prop.issue}`);
      lines.push(`- **Rationale:** ${prop.rationale}`);
      lines.push(`- **Estimated Impact:** ${prop.estimatedImpact}`);
      lines.push(`- **Risk Level:** ${prop.riskLevel}`);
      lines.push('');
      if (prop.pythonSnippet) {
        lines.push('```python');
        lines.push(prop.pythonSnippet);
        lines.push('```');
        lines.push('');
      }
      if (prop.sqlSnippet) {
        lines.push('```sql');
        lines.push(prop.sqlSnippet);
        lines.push('```');
        lines.push('');
      }
    }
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

  const qaPairs = qaMessages.filter((m) => !m.error);
  if (qaPairs.length > 0) {
    lines.push('## 10. Grounded Q&A Transcript');
    lines.push('');
    for (const msg of qaPairs) {
      if (msg.role === 'user') {
        lines.push(`**Q:** ${msg.content}`);
        lines.push('');
      } else {
        lines.push(`**A:** ${msg.content}`);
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
  lines.push('*Report compiled with Datum Data Science AI Agent. Raw input data was never mutated.*');
  return lines.join('\n');
}
