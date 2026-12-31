import Papa from 'papaparse';
import type {
  CategoryValue,
  ColumnProfile,
  ColumnType,
  CorrelationPair,
  DatasetProfile,
  HistogramBin,
  NumericStats,
  OutlierSummary,
  QualityIssue,
  RawDataset,
} from '../types';

const MISSING_TOKENS = new Set([
  '',
  'na',
  'n/a',
  'null',
  'none',
  'nan',
  'nil',
  'undefined',
  '-',
  '--',
  '?',
]);

const BOOLEAN_TRUE = new Set(['true', 't', 'yes', 'y', '1']);
const BOOLEAN_FALSE = new Set(['false', 'f', 'no', 'n', '0']);

export function isMissingValue(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return true;
  return MISSING_TOKENS.has(value.trim().toLowerCase());
}

function parseNumericToken(value: string): number | null {
  const trimmed = value.trim();
  if (isMissingValue(trimmed)) return null;
  // Strip common currency symbols, commas, and trailing percent sign
  const normalized = trimmed.replace(/^[$€£¥₹]/, '').replace(/,/g, '').replace(/%$/, '').trim();
  if (!normalized || !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(normalized)) {
    return null;
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

function parseDateToken(value: string): number | null {
  const trimmed = value.trim();
  if (isMissingValue(trimmed)) return null;
  // Avoid falsely treating pure numbers as dates
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
  // Require date-like separators or month names
  if (!/[-/:\s]/.test(trimmed) || trimmed.length < 6) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

function computeNumericStats(values: number[]): NumericStats {
  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / count;
  const median = quantile(sorted, 0.5);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;

  const variance =
    count > 1
      ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (count - 1)
      : 0;
  const stdDev = Math.sqrt(variance);

  let skewness = 0;
  if (count > 2 && stdDev > 0) {
    const m3 = sorted.reduce((acc, v) => acc + ((v - mean) / stdDev) ** 3, 0);
    skewness = (count / ((count - 1) * (count - 2))) * m3;
  }

  return {
    count,
    mean,
    median,
    stdDev,
    variance,
    min: sorted[0],
    q1,
    q3,
    iqr,
    max: sorted[count - 1],
    skewness,
    sum,
  };
}

function computeOutliers(
  indexedValues: Array<{ index: number; value: number }>,
  stats: NumericStats,
): OutlierSummary {
  const lowerFence = stats.q1 - 1.5 * stats.iqr;
  const upperFence = stats.q3 + 1.5 * stats.iqr;

  const iqrOutliers = indexedValues.filter(
    ({ value }) => value < lowerFence || value > upperFence,
  );
  const zOutliers =
    stats.stdDev > 0
      ? indexedValues.filter(
          ({ value }) => Math.abs((value - stats.mean) / stats.stdDev) > 3,
        )
      : [];

  const sortedOutliers = [...iqrOutliers].sort(
    (a, b) => Math.abs(b.value - stats.median) - Math.abs(a.value - stats.median),
  );

  const minExtreme =
    iqrOutliers.length > 0
      ? Math.min(...iqrOutliers.map((o) => o.value))
      : null;
  const maxExtreme =
    iqrOutliers.length > 0
      ? Math.max(...iqrOutliers.map((o) => o.value))
      : null;

  return {
    iqrLowerFence: lowerFence,
    iqrUpperFence: upperFence,
    iqrOutlierCount: iqrOutliers.length,
    iqrOutlierPercent:
      stats.count > 0 ? (iqrOutliers.length / stats.count) * 100 : 0,
    zScoreOutlierCount: zOutliers.length,
    minExtreme,
    maxExtreme,
    sampleIndices: sortedOutliers.slice(0, 8).map((o) => o.index),
    sampleValues: sortedOutliers.slice(0, 8).map((o) => o.value),
  };
}

function formatBinEdge(num: number): string {
  const abs = Math.abs(num);
  if (abs >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  if (abs >= 100) return num.toFixed(0);
  if (abs >= 1) return num.toFixed(1);
  return num.toFixed(2);
}

function computeHistogram(values: number[], binCount = 12): HistogramBin[] {
  if (values.length === 0) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) {
    return [{ label: formatBinEdge(min), start: min, end: max, count: values.length }];
  }
  const actualBins = Math.min(binCount, Math.max(5, Math.ceil(Math.sqrt(values.length))));
  const width = (max - min) / actualBins;
  const bins: HistogramBin[] = Array.from({ length: actualBins }, (_, i) => {
    const start = min + i * width;
    const end = i === actualBins - 1 ? max : min + (i + 1) * width;
    return {
      label: `${formatBinEdge(start)}`,
      start,
      end,
      count: 0,
    };
  });

  for (const v of values) {
    let idx = Math.floor((v - min) / width);
    if (idx >= actualBins) idx = actualBins - 1;
    if (idx < 0) idx = 0;
    bins[idx].count += 1;
  }
  return bins;
}

function inferColumnType(nonNullValues: string[]): ColumnType {
  if (nonNullValues.length === 0) return 'text';
  const sample = nonNullValues.slice(0, 500);

  const booleanCount = sample.filter((v) => {
    const lower = v.trim().toLowerCase();
    return BOOLEAN_TRUE.has(lower) || BOOLEAN_FALSE.has(lower);
  }).length;
  const numericCount = sample.filter((v) => parseNumericToken(v) !== null).length;

  // Prefer numeric over boolean unless strictly textual booleans like true/false/yes/no
  const alphaBoolCount = sample.filter((v) => {
    const lower = v.trim().toLowerCase();
    return ['true', 'false', 't', 'f', 'yes', 'no', 'y', 'n'].includes(lower);
  }).length;

  if (alphaBoolCount / sample.length >= 0.9) return 'boolean';
  if (numericCount / sample.length >= 0.85) return 'numeric';
  if (booleanCount / sample.length >= 0.95) return 'boolean';

  const dateCount = sample.filter((v) => parseDateToken(v) !== null).length;
  if (dateCount / sample.length >= 0.8) return 'datetime';

  const uniqueCount = new Set(nonNullValues.map((v) => v.trim())).size;
  const avgLen =
    sample.reduce((acc, v) => acc + v.trim().length, 0) / sample.length;

  if (uniqueCount <= 50 || (uniqueCount / nonNullValues.length <= 0.45 && avgLen <= 48)) {
    return 'categorical';
  }
  if (avgLen > 48) return 'text';
  return 'categorical';
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  if (den === 0) return 0;
  return Math.max(-1, Math.min(1, num / den));
}

function classifyCorrelation(r: number): CorrelationPair['strength'] {
  const abs = Math.abs(r);
  if (abs >= 0.7) return 'strong';
  if (abs >= 0.4) return 'moderate';
  if (abs >= 0.2) return 'weak';
  return 'negligible';
}

export function parseCsvText(
  text: string,
  meta: { name: string; sizeBytes: number; sourceKind: 'upload' | 'sample' },
): RawDataset {
  const parsed = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (header) => header.trim(),
  });

  const columns = (parsed.meta.fields ?? []).filter((c) => c.length > 0);
  const warnings = parsed.errors
    .slice(0, 6)
    .map((e) => `Row ${e.row ?? '?'}: ${e.message}`);

  // Deep-freeze row objects to keep raw uploaded dataset read-only
  const rows = parsed.data.map((row) => {
    const cleanRow: Record<string, string> = {};
    for (const col of columns) {
      const val = row[col];
      cleanRow[col] = val === undefined || val === null ? '' : String(val);
    }
    return Object.freeze(cleanRow);
  });

  return {
    id: `ds_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: meta.name,
    sizeBytes: meta.sizeBytes,
    uploadedAt: new Date().toISOString(),
    delimiter: parsed.meta.delimiter || ',',
    columns: Object.freeze([...columns]),
    rows: Object.freeze(rows),
    sourceKind: meta.sourceKind,
    parseWarnings: warnings,
  };
}

export function profileDataset(dataset: RawDataset): DatasetProfile {
  const { columns, rows } = dataset;
  const rowCount = rows.length;
  const columnCount = columns.length;
  const totalCells = rowCount * columnCount;

  // Duplicate row detection
  const seenRows = new Set<string>();
  let duplicateRowCount = 0;
  let completeRowCount = 0;
  let missingCells = 0;

  for (let r = 0; r < rowCount; r++) {
    const row = rows[r];
    let rowHasMissing = false;
    const signatureParts: string[] = [];
    for (let c = 0; c < columnCount; c++) {
      const val = row[columns[c]] ?? '';
      if (isMissingValue(val)) {
        rowHasMissing = true;
        missingCells += 1;
      }
      signatureParts.push(val.trim());
    }
    if (!rowHasMissing) completeRowCount += 1;
    const sig = signatureParts.join('\u0001');
    if (seenRows.has(sig)) {
      duplicateRowCount += 1;
    } else {
      seenRows.add(sig);
    }
  }

  const columnProfiles: ColumnProfile[] = [];
  const numericColumnValues = new Map<string, Array<number | null>>();
  const issues: QualityIssue[] = [];

  for (const colName of columns) {
    const nonNullValues: string[] = [];
    const seenUnique = new Set<string>();
    const freq = new Map<string, number>();
    let missingCount = 0;

    for (let r = 0; r < rowCount; r++) {
      const raw = rows[r][colName] ?? '';
      if (isMissingValue(raw)) {
        missingCount += 1;
      } else {
        const trimmed = raw.trim();
        nonNullValues.push(trimmed);
        seenUnique.add(trimmed);
        freq.set(trimmed, (freq.get(trimmed) ?? 0) + 1);
      }
    }

    const nonNullCount = nonNullValues.length;
    const missingPercent = rowCount > 0 ? (missingCount / rowCount) * 100 : 0;
    const uniqueCount = seenUnique.size;
    const uniquePercent = nonNullCount > 0 ? (uniqueCount / nonNullCount) * 100 : 0;
    const inferredType = inferColumnType(nonNullValues);
    const isConstant = uniqueCount <= 1 && nonNullCount > 0;
    const isHighCardinality =
      (inferredType === 'categorical' || inferredType === 'text') &&
      nonNullCount >= 20 &&
      uniquePercent >= 90;

    const sampleValues = Array.from(seenUnique).slice(0, 4);

    const profile: ColumnProfile = {
      name: colName,
      inferredType,
      totalRows: rowCount,
      nonNullCount,
      missingCount,
      missingPercent,
      uniqueCount,
      uniquePercent,
      isConstant,
      isHighCardinality,
      sampleValues,
    };

    if (inferredType === 'numeric') {
      const indexedValues: Array<{ index: number; value: number }> = [];
      const aligned: Array<number | null> = [];
      for (let r = 0; r < rowCount; r++) {
        const num = parseNumericToken(rows[r][colName] ?? '');
        aligned.push(num);
        if (num !== null) {
          indexedValues.push({ index: r + 1, value: num });
        }
      }
      numericColumnValues.set(colName, aligned);

      if (indexedValues.length > 0) {
        const vals = indexedValues.map((v) => v.value);
        const stats = computeNumericStats(vals);
        const outliers = computeOutliers(indexedValues, stats);
        profile.numericStats = stats;
        profile.outliers = outliers;
        profile.histogram = computeHistogram(vals);

        if (outliers.iqrOutlierCount > 0) {
          const pct = outliers.iqrOutlierPercent;
          issues.push({
            id: `outlier_${colName}`,
            severity: pct >= 5 || outliers.zScoreOutlierCount >= 3 ? 'high' : 'medium',
            category: 'outlier',
            column: colName,
            title: `${outliers.iqrOutlierCount} IQR outliers in ${colName}`,
            metric: `${pct.toFixed(1)}% outside [${formatNumber(outliers.iqrLowerFence)}, ${formatNumber(outliers.iqrUpperFence)}]`,
            detail: `Detected ${outliers.iqrOutlierCount} values beyond 1.5×IQR fences (${outliers.zScoreOutlierCount} with |z| > 3). Extremes span ${formatNumber(stats.min)} to ${formatNumber(stats.max)}.`,
          });
        }

        if (Math.abs(stats.skewness) >= 1.5 && stats.count >= 10) {
          issues.push({
            id: `skew_${colName}`,
            severity: Math.abs(stats.skewness) >= 2.5 ? 'medium' : 'low',
            category: 'skew',
            column: colName,
            title: `Skewed distribution in ${colName}`,
            metric: `skew = ${stats.skewness.toFixed(2)}`,
            detail: `Mean (${formatNumber(stats.mean)}) diverges from median (${formatNumber(stats.median)}). Consider log1p or Box-Cox transform for linear modeling.`,
          });
        }
      }
    } else if (inferredType === 'datetime') {
      const timestamps = nonNullValues
        .map((v) => ({ raw: v, ts: parseDateToken(v) }))
        .filter((item): item is { raw: string; ts: number } => item.ts !== null)
        .sort((a, b) => a.ts - b.ts);
      if (timestamps.length > 0) {
        profile.dateRange = {
          min: timestamps[0].raw,
          max: timestamps[timestamps.length - 1].raw,
        };
      }
    } else {
      const sortedCats: CategoryValue[] = Array.from(freq.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([value, count]) => ({
          value,
          count,
          percent: nonNullCount > 0 ? (count / nonNullCount) * 100 : 0,
        }));
      profile.topCategories = sortedCats;
    }

    if (missingCount > 0) {
      issues.push({
        id: `missing_${colName}`,
        severity: missingPercent >= 15 ? 'high' : missingPercent >= 5 ? 'medium' : 'low',
        category: 'missing',
        column: colName,
        title: `Missing values in ${colName}`,
        metric: `${missingCount} rows (${missingPercent.toFixed(1)}%)`,
        detail: `${missingCount} of ${rowCount} entries are blank or null-like tokens. Strategy should depend on missingness mechanism and column type (${inferredType}).`,
      });
    }

    if (isConstant) {
      issues.push({
        id: `const_${colName}`,
        severity: 'low',
        category: 'constant',
        column: colName,
        title: `Constant column ${colName}`,
        metric: '1 unique value',
        detail: `All non-null records share "${sampleValues[0] ?? ''}". Provides zero variance for predictive modeling.`,
      });
    } else if (isHighCardinality) {
      issues.push({
        id: `card_${colName}`,
        severity: 'low',
        category: 'cardinality',
        column: colName,
        title: `High cardinality in ${colName}`,
        metric: `${uniqueCount} unique (${uniquePercent.toFixed(0)}%)`,
        detail: `Likely an identifier, free-text field, or key column. Avoid one-hot encoding directly.`,
      });
    }

    columnProfiles.push(profile);
  }

  if (duplicateRowCount > 0) {
    issues.unshift({
      id: 'duplicate_rows',
      severity: duplicateRowCount / Math.max(1, rowCount) >= 0.05 ? 'high' : 'medium',
      category: 'duplicate',
      column: null,
      title: `Duplicate rows detected`,
      metric: `${duplicateRowCount} rows (${((duplicateRowCount / Math.max(1, rowCount)) * 100).toFixed(1)}%)`,
      detail: `${duplicateRowCount} exact duplicate rows found across all ${columnCount} columns. Verify whether repeated records are legitimate events or ingestion duplicates.`,
    });
  }

  // Sort issues by severity
  const sevWeight = { high: 0, medium: 1, low: 2 };
  issues.sort((a, b) => sevWeight[a.severity] - sevWeight[b.severity]);

  // Correlation matrix for numeric non-constant columns (cap at 12 for crisp matrix readability)
  const correlationColumns = columnProfiles
    .filter((c) => c.inferredType === 'numeric' && !c.isConstant && (c.numericStats?.stdDev ?? 0) > 0)
    .slice(0, 12)
    .map((c) => c.name);

  const nCols = correlationColumns.length;
  const correlationMatrix: number[][] = Array.from({ length: nCols }, () =>
    Array.from({ length: nCols }, () => 0),
  );
  const topCorrelations: CorrelationPair[] = [];

  for (let i = 0; i < nCols; i++) {
    correlationMatrix[i][i] = 1;
    const colA = correlationColumns[i];
    const arrA = numericColumnValues.get(colA) ?? [];
    for (let j = i + 1; j < nCols; j++) {
      const colB = correlationColumns[j];
      const arrB = numericColumnValues.get(colB) ?? [];
      const xs: number[] = [];
      const ys: number[] = [];
      for (let r = 0; r < rowCount; r++) {
        const a = arrA[r];
        const b = arrB[r];
        if (a !== null && b !== null) {
          xs.push(a);
          ys.push(b);
        }
      }
      const r = pearsonCorrelation(xs, ys);
      correlationMatrix[i][j] = r;
      correlationMatrix[j][i] = r;
      topCorrelations.push({
        x: colA,
        y: colB,
        r,
        n: xs.length,
        strength: classifyCorrelation(r),
        direction: Math.abs(r) < 0.05 ? 'none' : r > 0 ? 'positive' : 'negative',
      });
    }
  }

  topCorrelations.sort((a, b) => Math.abs(b.r) - Math.abs(a.r));

  return {
    rowCount,
    columnCount,
    totalCells,
    missingCells,
    missingPercent: totalCells > 0 ? (missingCells / totalCells) * 100 : 0,
    duplicateRowCount,
    duplicatePercent: rowCount > 0 ? (duplicateRowCount / rowCount) * 100 : 0,
    completeRowCount,
    numericColumns: columnProfiles.filter((c) => c.inferredType === 'numeric').map((c) => c.name),
    categoricalColumns: columnProfiles
      .filter((c) => c.inferredType === 'categorical')
      .map((c) => c.name),
    datetimeColumns: columnProfiles.filter((c) => c.inferredType === 'datetime').map((c) => c.name),
    booleanColumns: columnProfiles.filter((c) => c.inferredType === 'boolean').map((c) => c.name),
    textColumns: columnProfiles.filter((c) => c.inferredType === 'text').map((c) => c.name),
    columns: columnProfiles,
    correlationColumns,
    correlationMatrix,
    topCorrelations,
    issues,
  };
}

export function extractScatterPoints(
  dataset: RawDataset,
  xCol: string,
  yCol: string,
  maxPoints = 400,
): Array<{ x: number; y: number; rowIndex: number }> {
  const points: Array<{ x: number; y: number; rowIndex: number }> = [];
  for (let i = 0; i < dataset.rows.length; i++) {
    const xv = parseNumericToken(dataset.rows[i][xCol] ?? '');
    const yv = parseNumericToken(dataset.rows[i][yCol] ?? '');
    if (xv !== null && yv !== null) {
      points.push({ x: xv, y: yv, rowIndex: i + 1 });
    }
  }
  if (points.length <= maxPoints) return points;
  const step = Math.ceil(points.length / maxPoints);
  return points.filter((_, idx) => idx % step === 0);
}

export function buildLinearRegressionLine(
  points: Array<{ x: number; y: number }>,
): { slope: number; intercept: number; r: number } | null {
  if (points.length < 3) return null;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  if (den === 0) return null;
  const slope = num / den;
  const intercept = meanY - slope * meanX;
  const r = pearsonCorrelation(xs, ys);
  return { slope, intercept, r };
}

export function formatNumber(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return value.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (abs >= 100) return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  return value.toLocaleString(undefined, { maximumFractionDigits: decimals });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Compact grounded context sent to the server-side Gemini agent.
 * Avoids sending raw unbounded CSV payloads while preserving exact metrics.
 */
export function buildAgentContextPayload(dataset: RawDataset, profile: DatasetProfile) {
  return {
    datasetName: dataset.name,
    rowCount: profile.rowCount,
    columnCount: profile.columnCount,
    missingCells: profile.missingCells,
    missingPercent: Number(profile.missingPercent.toFixed(2)),
    duplicateRowCount: profile.duplicateRowCount,
    completeRowCount: profile.completeRowCount,
    columns: profile.columns.map((c) => ({
      name: c.name,
      type: c.inferredType,
      nonNullCount: c.nonNullCount,
      missingCount: c.missingCount,
      missingPercent: Number(c.missingPercent.toFixed(2)),
      uniqueCount: c.uniqueCount,
      isConstant: c.isConstant,
      isHighCardinality: c.isHighCardinality,
      numericStats: c.numericStats
        ? {
            mean: Number(c.numericStats.mean.toFixed(4)),
            median: Number(c.numericStats.median.toFixed(4)),
            stdDev: Number(c.numericStats.stdDev.toFixed(4)),
            min: Number(c.numericStats.min.toFixed(4)),
            q1: Number(c.numericStats.q1.toFixed(4)),
            q3: Number(c.numericStats.q3.toFixed(4)),
            iqr: Number(c.numericStats.iqr.toFixed(4)),
            max: Number(c.numericStats.max.toFixed(4)),
            skewness: Number(c.numericStats.skewness.toFixed(3)),
            sum: Number(c.numericStats.sum.toFixed(2)),
          }
        : undefined,
      outliers: c.outliers
        ? {
            iqrOutlierCount: c.outliers.iqrOutlierCount,
            iqrOutlierPercent: Number(c.outliers.iqrOutlierPercent.toFixed(2)),
            zScoreOutlierCount: c.outliers.zScoreOutlierCount,
            iqrLowerFence: Number(c.outliers.iqrLowerFence.toFixed(4)),
            iqrUpperFence: Number(c.outliers.iqrUpperFence.toFixed(4)),
            sampleValues: c.outliers.sampleValues.slice(0, 5),
          }
        : undefined,
      topCategories: c.topCategories?.slice(0, 6).map((cat) => ({
        value: cat.value,
        count: cat.count,
        percent: Number(cat.percent.toFixed(1)),
      })),
      dateRange: c.dateRange,
    })),
    topCorrelations: profile.topCorrelations.slice(0, 12).map((p) => ({
      x: p.x,
      y: p.y,
      r: Number(p.r.toFixed(4)),
      n: p.n,
      strength: p.strength,
      direction: p.direction,
    })),
    issues: profile.issues.slice(0, 15).map((i) => ({
      severity: i.severity,
      category: i.category,
      column: i.column,
      title: i.title,
      metric: i.metric,
    })),
    sampleRows: dataset.rows.slice(0, 8),
  };
}
