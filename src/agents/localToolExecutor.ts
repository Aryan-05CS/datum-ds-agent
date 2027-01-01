import type {
  AgentToolTrace,
  DatasetProfile,
  InlineChatChart,
  InlineMlSummary,
  RawDataset,
} from '../types';
import { formatNumber, isMissingValue } from '../lib/analytics';
import {
  suggestModelsForTarget,
  trainModelOnDataset,
  type MlModelKind,
  type TrainedMlModel,
} from '../lib/mlEngine';

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LocalToolExecutionResult {
  trace: AgentToolTrace;
  outputJson: Record<string, unknown>;
  inlineChart?: InlineChatChart;
  inlineMl?: InlineMlSummary;
  trainedModel?: TrainedMlModel;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function parseNumericSafe(raw: string | undefined): number | null {
  if (raw === undefined || isMissingValue(raw)) return null;
  const cleaned = raw.trim().replace(/^[$€£¥₹]/, '').replace(/,/g, '').replace(/%$/, '').trim();
  if (!cleaned || !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function buildHistogramChart(
  profile: DatasetProfile,
  colName: string,
): { chart: InlineChatChart; summary: Record<string, unknown> } | null {
  const col =
    profile.columns.find((c) => c.name === colName && c.histogram && c.histogram.length > 0) ??
    profile.columns.find((c) => c.inferredType === 'numeric' && c.histogram && c.histogram.length > 0);
  if (!col || !col.histogram || !col.numericStats) return null;

  return {
    chart: {
      title: `Distribution of ${col.name}`,
      chartType: 'histogram',
      xLabel: col.name,
      yLabel: 'Count',
      data: col.histogram.map((bin) => ({
        label: bin.label,
        count: bin.count,
      })),
      caption: `Mean ${formatNumber(col.numericStats.mean)} · Median ${formatNumber(col.numericStats.median)} · Std Dev ${formatNumber(col.numericStats.stdDev)}`,
    },
    summary: {
      column: col.name,
      chartType: 'histogram',
      stats: {
        count: col.numericStats.count,
        mean: Number(col.numericStats.mean.toFixed(4)),
        median: Number(col.numericStats.median.toFixed(4)),
        stdDev: Number(col.numericStats.stdDev.toFixed(4)),
        min: col.numericStats.min,
        max: col.numericStats.max,
        skewness: Number(col.numericStats.skewness.toFixed(3)),
        iqrOutliers: col.outliers?.iqrOutlierCount ?? 0,
      },
      bins: col.histogram.map((b) => ({ label: b.label, count: b.count })),
    },
  };
}

function buildScatterChart(
  dataset: RawDataset,
  profile: DatasetProfile,
  xName?: string,
  yName?: string,
): { chart: InlineChatChart; summary: Record<string, unknown> } | null {
  const topCorr = profile.topCorrelations[0];
  const resolvedX =
    xName && profile.numericColumns.includes(xName)
      ? xName
      : topCorr?.x ?? profile.numericColumns[0];
  const resolvedY =
    yName && profile.numericColumns.includes(yName) && yName !== resolvedX
      ? yName
      : topCorr && topCorr.x === resolvedX
        ? topCorr.y
        : profile.numericColumns.find((c) => c !== resolvedX);

  if (!resolvedX || !resolvedY) return null;

  const pts: Array<{ x: number; y: number }> = [];
  for (const row of dataset.rows) {
    const x = parseNumericSafe(row[resolvedX]);
    const y = parseNumericSafe(row[resolvedY]);
    if (x !== null && y !== null) {
      pts.push({ x, y });
    }
  }
  if (pts.length === 0) return null;

  // Deterministic downsample so charts stay crisp and fast
  const maxPts = 180;
  const stride = pts.length > maxPts ? Math.ceil(pts.length / maxPts) : 1;
  const sampled = pts.filter((_, i) => i % stride === 0);

  const pair = profile.topCorrelations.find(
    (p) =>
      (p.x === resolvedX && p.y === resolvedY) || (p.x === resolvedY && p.y === resolvedX),
  );

  return {
    chart: {
      title: `${resolvedX} vs ${resolvedY}`,
      chartType: 'scatter',
      xLabel: resolvedX,
      yLabel: resolvedY,
      data: sampled.map((pt) => ({ x: pt.x, y: pt.y })),
      caption: pair
        ? `Pearson r = ${pair.r.toFixed(3)} (${pair.strength} ${pair.direction}) across n = ${pair.n} paired rows`
        : `${pts.length} paired numeric rows plotted${stride > 1 ? ` (sampled ${sampled.length})` : ''}`,
    },
    summary: {
      chartType: 'scatter',
      xColumn: resolvedX,
      yColumn: resolvedY,
      pairedRows: pts.length,
      pearsonR: pair ? Number(pair.r.toFixed(4)) : null,
      strength: pair?.strength ?? 'unknown',
      direction: pair?.direction ?? 'unknown',
    },
  };
}

function buildBarChart(
  profile: DatasetProfile,
  colName?: string,
): { chart: InlineChatChart; summary: Record<string, unknown> } | null {
  const col =
    (colName
      ? profile.columns.find((c) => c.name === colName && c.topCategories && c.topCategories.length > 0)
      : undefined) ??
    profile.columns.find(
      (c) => c.inferredType === 'categorical' && c.topCategories && c.topCategories.length > 0,
    ) ??
    profile.columns.find((c) => c.topCategories && c.topCategories.length > 0);
  if (!col || !col.topCategories) return null;

  const cats = col.topCategories.slice(0, 10);
  return {
    chart: {
      title: `Top Categories in ${col.name}`,
      chartType: 'bar',
      xLabel: col.name,
      yLabel: 'Count',
      data: cats.map((c) => ({
        label: c.value,
        count: c.count,
      })),
      caption: `Showing top ${cats.length} of ${col.uniqueCount} distinct values`,
    },
    summary: {
      column: col.name,
      chartType: 'bar',
      uniqueCount: col.uniqueCount,
      topCategories: cats,
    },
  };
}

function buildMissingnessChart(
  profile: DatasetProfile,
): { chart: InlineChatChart; summary: Record<string, unknown> } {
  const missingCols = profile.columns
    .filter((c) => c.missingCount > 0)
    .sort((a, b) => b.missingPercent - a.missingPercent)
    .slice(0, 12);

  const displayCols = missingCols.length > 0 ? missingCols : profile.columns.slice(0, 10);
  return {
    chart: {
      title: 'Missing Value Rate by Column',
      chartType: 'missingness',
      xLabel: 'Column',
      yLabel: 'Missing %',
      data: displayCols.map((c) => ({
        label: c.name,
        count: Number(c.missingPercent.toFixed(2)),
      })),
      caption:
        missingCols.length > 0
          ? `${missingCols.length} column${missingCols.length === 1 ? '' : 's'} contain missing values (${profile.missingPercent.toFixed(2)}% overall)`
          : 'No missing values detected across all columns.',
    },
    summary: {
      chartType: 'missingness',
      overallMissingPercent: Number(profile.missingPercent.toFixed(2)),
      missingCells: profile.missingCells,
      columnsWithMissing: missingCols.map((c) => ({
        column: c.name,
        missingCount: c.missingCount,
        missingPercent: Number(c.missingPercent.toFixed(2)),
      })),
    },
  };
}

export function executeLocalAgentTool(params: {
  call: AgentToolCall;
  dataset: RawDataset;
  profile: DatasetProfile;
}): LocalToolExecutionResult {
  const { call, dataset, profile } = params;
  const args = call.arguments ?? {};

  if (call.name === 'profile_dataset') {
    const focusRaw = Array.isArray(args.focus_columns)
      ? args.focus_columns.filter((v): v is string => typeof v === 'string')
      : [];
    const selected =
      focusRaw.length > 0
        ? profile.columns.filter((c) => focusRaw.includes(c.name))
        : profile.columns;
    const cols = selected.length > 0 ? selected : profile.columns;

    return {
      trace: {
        id: call.id,
        toolName: 'profile_dataset',
        argsSummary: focusRaw.length > 0 ? `columns: ${focusRaw.join(', ')}` : 'full dataset',
        outcomeSummary: `${profile.rowCount.toLocaleString()} rows × ${cols.length} columns inspected`,
      },
      outputJson: {
        datasetName: dataset.name,
        rowCount: profile.rowCount,
        columnCount: profile.columnCount,
        completeRowCount: profile.completeRowCount,
        missingPercent: Number(profile.missingPercent.toFixed(2)),
        duplicateRowCount: profile.duplicateRowCount,
        numericColumns: profile.numericColumns,
        categoricalColumns: profile.categoricalColumns,
        datetimeColumns: profile.datetimeColumns,
        booleanColumns: profile.booleanColumns,
        columns: cols.map((c) => ({
          name: c.name,
          type: c.inferredType,
          nonNullCount: c.nonNullCount,
          missingCount: c.missingCount,
          missingPercent: Number(c.missingPercent.toFixed(2)),
          uniqueCount: c.uniqueCount,
          sampleValues: c.sampleValues.slice(0, 4),
          mean: c.numericStats ? Number(c.numericStats.mean.toFixed(4)) : undefined,
          median: c.numericStats ? Number(c.numericStats.median.toFixed(4)) : undefined,
          min: c.numericStats?.min,
          max: c.numericStats?.max,
        })),
      },
    };
  }

  if (call.name === 'inspect_data_quality') {
    const filter =
      args.severity_filter === 'high' || args.severity_filter === 'medium'
        ? args.severity_filter
        : 'all';
    const filtered = profile.issues.filter((issue) => {
      if (filter === 'high') return issue.severity === 'high';
      if (filter === 'medium') return issue.severity === 'high' || issue.severity === 'medium';
      return true;
    });

    return {
      trace: {
        id: call.id,
        toolName: 'inspect_data_quality',
        argsSummary: `severity: ${filter}`,
        outcomeSummary: `${filtered.length} issue${filtered.length === 1 ? '' : 's'} flagged (${profile.duplicateRowCount} duplicates, ${profile.missingPercent.toFixed(1)}% missing)`,
      },
      outputJson: {
        rowCount: profile.rowCount,
        missingCells: profile.missingCells,
        missingPercent: Number(profile.missingPercent.toFixed(2)),
        duplicateRowCount: profile.duplicateRowCount,
        duplicatePercent: Number(profile.duplicatePercent.toFixed(2)),
        totalIssuesFound: profile.issues.length,
        filteredIssues: filtered.slice(0, 25).map((i) => ({
          severity: i.severity,
          category: i.category,
          column: i.column ?? 'Dataset',
          title: i.title,
          metric: i.metric,
          detail: i.detail,
        })),
      },
    };
  }

  if (call.name === 'propose_cleaning') {
    const issueFocus = typeof args.issue_focus === 'string' ? args.issue_focus.trim() : 'all issues';
    const proposals: Array<{
      title: string;
      column: string;
      reason: string;
      sqlProposal: string;
      risk: 'low' | 'medium';
    }> = [];

    if (profile.duplicateRowCount > 0) {
      proposals.push({
        title: 'Remove exact duplicate rows',
        column: 'Dataset',
        reason: `${profile.duplicateRowCount} duplicate rows (${profile.duplicatePercent.toFixed(1)}%) can skew averages and inflate counts.`,
        sqlProposal: 'SELECT DISTINCT * FROM active_dataset',
        risk: 'low',
      });
    }

    const numericMissing = profile.columns
      .filter((c) => c.inferredType === 'numeric' && c.missingCount > 0)
      .sort((a, b) => b.missingPercent - a.missingPercent)
      .slice(0, 3);
    for (const col of numericMissing) {
      const q = quoteIdent(col.name);
      proposals.push({
        title: `Impute missing values in ${col.name} with median`,
        column: col.name,
        reason: `${col.missingCount} missing entries (${col.missingPercent.toFixed(1)}%). Median (${formatNumber(col.numericStats?.median ?? 0)}) resists extreme outliers.`,
        sqlProposal: `SELECT * REPLACE (COALESCE(${q}, (SELECT MEDIAN(${q}) FROM active_dataset)) AS ${q}) FROM active_dataset`,
        risk: 'low',
      });
    }

    const catMissing = profile.columns
      .filter((c) => c.inferredType === 'categorical' && c.missingCount > 0)
      .sort((a, b) => b.missingPercent - a.missingPercent)
      .slice(0, 2);
    for (const col of catMissing) {
      const q = quoteIdent(col.name);
      proposals.push({
        title: `Fill missing categories in ${col.name} with "Unknown"`,
        column: col.name,
        reason: `${col.missingCount} blank values (${col.missingPercent.toFixed(1)}%). Labeling them explicitly preserves rows for grouping.`,
        sqlProposal: `SELECT * REPLACE (COALESCE(NULLIF(TRIM(CAST(${q} AS VARCHAR)), ''), 'Unknown') AS ${q}) FROM active_dataset`,
        risk: 'low',
      });
    }

    const constants = profile.columns.filter((c) => c.isConstant).slice(0, 2);
    for (const col of constants) {
      const q = quoteIdent(col.name);
      proposals.push({
        title: `Exclude constant column ${col.name}`,
        column: col.name,
        reason: `Every non-empty row has the same value, so it adds zero signal to charts or ML models.`,
        sqlProposal: `SELECT * EXCLUDE (${q}) FROM active_dataset`,
        risk: 'low',
      });
    }

    const heavyOutliers = profile.columns
      .filter((c) => (c.outliers?.iqrOutlierCount ?? 0) > 0)
      .sort((a, b) => (b.outliers?.iqrOutlierCount ?? 0) - (a.outliers?.iqrOutlierCount ?? 0))
      .slice(0, 2);
    for (const col of heavyOutliers) {
      const q = quoteIdent(col.name);
      const lo = Number(col.outliers!.iqrLowerFence.toFixed(4));
      const hi = Number(col.outliers!.iqrUpperFence.toFixed(4));
      proposals.push({
        title: `Cap IQR outliers in ${col.name} (optional)`,
        column: col.name,
        reason: `${col.outliers!.iqrOutlierCount} outliers outside [${lo}, ${hi}]. Review before clipping because real extremes can carry signal.`,
        sqlProposal: `SELECT * REPLACE (LEAST(GREATEST(${q}, ${lo}), ${hi}) AS ${q}) FROM active_dataset`,
        risk: 'medium',
      });
    }

    return {
      trace: {
        id: call.id,
        toolName: 'propose_cleaning',
        argsSummary: issueFocus,
        outcomeSummary: `${proposals.length} non-destructive SQL proposal${proposals.length === 1 ? '' : 's'} prepared`,
      },
      outputJson: {
        rawDatasetModified: false,
        note: 'All proposals are strictly read-only previews. Users must stage and accept them in the Pipeline tab before active_dataset changes.',
        proposals,
      },
    };
  }

  if (call.name === 'run_eda_and_chart') {
    const chartType =
      args.chart_type === 'scatter' ||
      args.chart_type === 'bar' ||
      args.chart_type === 'missingness' ||
      args.chart_type === 'histogram'
        ? args.chart_type
        : 'histogram';
    const xCol = typeof args.x_column === 'string' ? args.x_column : undefined;
    const yCol = typeof args.y_column === 'string' ? args.y_column : undefined;

    let built: { chart: InlineChatChart; summary: Record<string, unknown> } | null = null;
    if (chartType === 'scatter') {
      built = buildScatterChart(dataset, profile, xCol, yCol);
    } else if (chartType === 'bar') {
      built = buildBarChart(profile, xCol);
    } else if (chartType === 'missingness') {
      built = buildMissingnessChart(profile);
    } else {
      built = buildHistogramChart(profile, xCol ?? profile.numericColumns[0] ?? '');
    }

    if (!built) {
      built = buildMissingnessChart(profile);
    }

    return {
      trace: {
        id: call.id,
        toolName: 'run_eda_and_chart',
        argsSummary: `${chartType}${xCol ? ` (${xCol}${yCol ? ` vs ${yCol}` : ''})` : ''}`,
        outcomeSummary: `Generated ${built.chart.chartType}: ${built.chart.title}`,
      },
      outputJson: {
        ...built.summary,
        topCorrelations: profile.topCorrelations.slice(0, 6).map((p) => ({
          x: p.x,
          y: p.y,
          r: Number(p.r.toFixed(3)),
          strength: p.strength,
          direction: p.direction,
        })),
      },
      inlineChart: built.chart,
    };
  }

  if (call.name === 'train_ml_model') {
    const requestedTarget = typeof args.target_column === 'string' ? args.target_column : '';
    const targetColumn = profile.columns.some((c) => c.name === requestedTarget)
      ? requestedTarget
      : profile.numericColumns[profile.numericColumns.length - 1] ?? profile.columns[0].name;

    const { task, suggestions, suggestedFeatures } = suggestModelsForTarget(profile, targetColumn);
    const requestedKind = typeof args.model_kind === 'string' ? args.model_kind : 'auto';
    const validRequested = suggestions.find((s) => s.modelKind === requestedKind);
    const chosenKind: MlModelKind = validRequested
      ? validRequested.modelKind
      : suggestions.find((s) => s.recommended)?.modelKind ?? suggestions[0].modelKind;

    try {
      const trained = trainModelOnDataset({
        dataset,
        profile,
        targetColumn,
        featureColumns: suggestedFeatures,
        modelKind: chosenKind,
      });

      const isReg = trained.task === 'regression';
      const primaryMetricLabel = isReg ? 'R² Score' : 'Accuracy';
      const primaryMetricValue = isReg
        ? (trained.metrics.r2 ?? 0).toFixed(3)
        : `${((trained.metrics.accuracy ?? 0) * 100).toFixed(1)}%`;

      return {
        trace: {
          id: call.id,
          toolName: 'train_ml_model',
          argsSummary: `target: ${targetColumn} · model: ${chosenKind}`,
          outcomeSummary: `${trained.modelLabel} trained (${primaryMetricLabel} = ${primaryMetricValue})`,
        },
        outputJson: {
          success: true,
          modelLabel: trained.modelLabel,
          task: trained.task,
          targetColumn: trained.targetColumn,
          featureColumns: trained.featureColumns,
          trainRowCount: trained.trainRowCount,
          testRowCount: trained.testRowCount,
          droppedRowCount: trained.droppedRowCount,
          metrics: trained.metrics,
          topFeatures: trained.featureImportances.slice(0, 5).map((f) => ({
            feature: f.feature,
            standardizedWeight: Number(f.weight.toFixed(4)),
          })),
          plainEnglishSummary: trained.plainEnglishSummary,
        },
        inlineMl: {
          modelLabel: trained.modelLabel,
          task: trained.task.replace(/_/g, ' '),
          targetColumn: trained.targetColumn,
          primaryMetricLabel,
          primaryMetricValue,
          summary: trained.plainEnglishSummary,
        },
        trainedModel: trained,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to train model.';
      return {
        trace: {
          id: call.id,
          toolName: 'train_ml_model',
          argsSummary: `target: ${targetColumn} · task: ${task}`,
          outcomeSummary: `Training skipped: ${message}`,
        },
        outputJson: {
          success: false,
          error: message,
          targetColumn,
          suggestedFeatures,
        },
      };
    }
  }

  return {
    trace: {
      id: call.id,
      toolName: 'profile_dataset',
      argsSummary: call.name,
      outcomeSummary: `Unknown tool "${call.name}" ignored`,
    },
    outputJson: { error: `Unknown tool: ${call.name}` },
  };
}
