import React, { useMemo, useState, useEffect } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ScatterChart,
  Scatter,
  Cell,
  ReferenceLine,
} from 'recharts';
import { Loader2 } from 'lucide-react';
import type { DatasetProfile, RawDataset } from '../types';
import type { DuckDbChartAggregates } from '../workers/duckdb.protocol';
import { duckDbClient } from '../services/duckdbClient';
import {
  buildLinearRegressionLine,
  extractScatterPoints,
  formatNumber,
} from '../lib/analytics';

interface ChartsViewProps {
  dataset: RawDataset;
  profile: DatasetProfile;
  duckDbReady: boolean;
  activeVersion: number;
  initialXColumn?: string | null;
  initialYColumn?: string | null;
}

function correlationCellColor(r: number): string {
  const clamped = Math.max(-1, Math.min(1, r));
  if (Math.abs(clamped) < 0.05) return '#F8FAFC';
  if (clamped > 0) {
    const alpha = 0.1 + clamped * 0.72;
    return `rgba(29, 78, 216, ${alpha.toFixed(2)})`;
  }
  const alpha = 0.1 + Math.abs(clamped) * 0.72;
  return `rgba(180, 83, 9, ${alpha.toFixed(2)})`;
}

export function ChartsView({
  dataset,
  profile,
  duckDbReady,
  activeVersion,
  initialXColumn,
  initialYColumn,
}: ChartsViewProps) {
  const numericCols = profile.numericColumns;
  const catCols = profile.columns
    .filter((c) => c.inferredType === 'categorical' || c.inferredType === 'boolean')
    .map((c) => c.name);

  const defaultPair = profile.topCorrelations[0];
  const [histCol, setHistCol] = useState<string>(numericCols[0] ?? '');
  const [scatterX, setScatterX] = useState<string>(
    defaultPair?.x ?? numericCols[0] ?? '',
  );
  const [scatterY, setScatterY] = useState<string>(
    defaultPair?.y ?? numericCols[1] ?? numericCols[0] ?? '',
  );
  const [catCol, setCatCol] = useState<string>(catCols[0] ?? '');

  const [duckAgg, setDuckAgg] = useState<DuckDbChartAggregates | null>(null);
  const [aggLoading, setAggLoading] = useState(false);
  const [aggError, setAggError] = useState<string | null>(null);

  useEffect(() => {
    if (initialXColumn && numericCols.includes(initialXColumn)) {
      setHistCol(initialXColumn);
      setScatterX(initialXColumn);
    }
    if (initialXColumn && catCols.includes(initialXColumn)) {
      setCatCol(initialXColumn);
    }
    if (initialYColumn && numericCols.includes(initialYColumn)) {
      setScatterY(initialYColumn);
    }
  }, [initialXColumn, initialYColumn, numericCols, catCols]);

  // Query aggregated chart outputs from the local DuckDB Web Worker whenever active_dataset or selections change
  useEffect(() => {
    if (!duckDbReady) return;
    let cancelled = false;
    setAggLoading(true);
    setAggError(null);
    duckDbClient
      .getChartAggregates({
        histCol: histCol || null,
        scatterX: scatterX || null,
        scatterY: scatterY || null,
        catCol: catCol || null,
        numericColumns: numericCols,
      })
      .then((res) => {
        if (!cancelled) setDuckAgg(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setAggError(err instanceof Error ? err.message : 'DuckDB aggregation query failed.');
        }
      })
      .finally(() => {
        if (!cancelled) setAggLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [duckDbReady, activeVersion, histCol, scatterX, scatterY, catCol, numericCols]);

  // Fallback derived profile values while DuckDB warms up
  const fallbackHistProfile = useMemo(
    () => profile.columns.find((c) => c.name === histCol),
    [profile.columns, histCol],
  );
  const fallbackCatProfile = useMemo(
    () => profile.columns.find((c) => c.name === catCol),
    [profile.columns, catCol],
  );
  const fallbackScatter = useMemo(() => {
    if (!scatterX || !scatterY) return [];
    return extractScatterPoints(dataset, scatterX, scatterY, 350);
  }, [dataset, scatterX, scatterY]);
  const fallbackReg = useMemo(
    () => buildLinearRegressionLine(fallbackScatter),
    [fallbackScatter],
  );

  const histData = duckAgg?.histogram ?? fallbackHistProfile?.histogram ?? [];
  const histStats = duckAgg?.histogramStats ?? (fallbackHistProfile?.numericStats
    ? {
        mean: fallbackHistProfile.numericStats.mean,
        median: fallbackHistProfile.numericStats.median,
        skewness: fallbackHistProfile.numericStats.skewness,
      }
    : null);

  const scatterData = duckAgg ? duckAgg.scatterPoints : fallbackScatter;
  const scatterR = duckAgg ? duckAgg.scatterCorrelation : fallbackReg?.r ?? null;
  const scatterN = duckAgg ? duckAgg.scatterCount : fallbackScatter.length;

  const catData = duckAgg?.categories ?? fallbackCatProfile?.topCategories ?? [];

  const corrCols =
    duckAgg && duckAgg.correlationColumns.length >= 2
      ? duckAgg.correlationColumns
      : profile.correlationColumns;
  const corrMatrix =
    duckAgg && duckAgg.correlationColumns.length >= 2
      ? duckAgg.correlationMatrix
      : profile.correlationMatrix;

  const missingChartData = useMemo(() => {
    if (duckAgg) return duckAgg.missingness;
    return [...profile.columns]
      .filter((c) => c.missingCount > 0 || (c.outliers?.iqrOutlierCount ?? 0) > 0)
      .map((c) => ({
        name: c.name,
        missingPct: Number(c.missingPercent.toFixed(1)),
        outlierPct: Number((c.outliers?.iqrOutlierPercent ?? 0).toFixed(1)),
      }))
      .sort((a, b) => b.missingPct + b.outlierPct - (a.missingPct + a.outlierPct))
      .slice(0, 12);
  }, [duckAgg, profile.columns]);

  const boxProfiles = useMemo(() => {
    if (duckAgg && duckAgg.quantiles.length > 0) return duckAgg.quantiles;
    return profile.columns
      .filter((c) => c.numericStats && c.outliers)
      .slice(0, 8)
      .map((c) => ({
        name: c.name,
        min: c.numericStats!.min,
        q1: c.numericStats!.q1,
        median: c.numericStats!.median,
        q3: c.numericStats!.q3,
        max: c.numericStats!.max,
      }));
  }, [duckAgg, profile.columns]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#64748B]">
        <span className="font-mono">
          {duckAgg
            ? `Aggregated locally via DuckDB-Wasm on active_dataset`
            : 'Using local profile preview'}
          {activeVersion > 0 ? ` · ${activeVersion} accepted cleaning step${activeVersion === 1 ? '' : 's'} applied` : ''}
        </span>
        {aggLoading && (
          <span className="inline-flex items-center gap-1.5 text-[#1D4ED8]">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Refreshing DuckDB aggregates…
          </span>
        )}
      </div>

      {aggError && (
        <div
          role="alert"
          className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#991B1B]"
        >
          {aggError}
        </div>
      )}

      {/* Row 1: Distribution Histogram + Pairwise Scatter */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 flex flex-col">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">Distribution Histogram</h3>
              {histStats && (
                <p className="font-mono text-xs text-[#64748B] tabular-nums mt-0.5">
                  μ = {formatNumber(histStats.mean)} · med = {formatNumber(histStats.median)} · skew ={' '}
                  {histStats.skewness.toFixed(2)}
                </p>
              )}
            </div>
            {numericCols.length > 0 && (
              <select
                value={histCol}
                onChange={(e) => setHistCol(e.target.value)}
                aria-label="Histogram column"
                className="px-3 py-1.5 text-xs font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D4ED8]"
              >
                {numericCols.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}
          </div>

          {histData.length > 0 ? (
            <div className="h-[280px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={histData} margin={{ top: 8, right: 12, left: -12, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: '#64748B', fontFamily: 'IBM Plex Mono' }}
                    tickLine={false}
                    axisLine={{ stroke: '#CBD5E1' }}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: '#64748B', fontFamily: 'IBM Plex Mono' }}
                    tickLine={false}
                    axisLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: '12px',
                      fontFamily: 'IBM Plex Mono',
                      borderRadius: '8px',
                      border: '1px solid #E2E8F0',
                    }}
                    formatter={(val) => [String(val ?? 0), 'Rows']}
                    labelFormatter={(label, payload) => {
                      const item = payload?.[0]?.payload as { start?: number; end?: number } | undefined;
                      if (item && item.start !== undefined && item.end !== undefined) {
                        return `[${formatNumber(item.start)} – ${formatNumber(item.end)}]`;
                      }
                      return String(label);
                    }}
                  />
                  <Bar dataKey="count" fill="#1D4ED8" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="h-[280px] flex items-center justify-center text-sm text-[#64748B]">
              No numeric columns available for a histogram.
            </div>
          )}
        </div>

        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 flex flex-col">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">Pairwise Scatter</h3>
              <p className="font-mono text-xs text-[#64748B] tabular-nums mt-0.5">
                {scatterR !== null
                  ? `Pearson r = ${scatterR.toFixed(3)} · n = ${scatterN}`
                  : 'Select two numeric columns'}
              </p>
            </div>
            {numericCols.length > 0 && (
              <div className="flex items-center gap-2">
                <select
                  value={scatterX}
                  onChange={(e) => setScatterX(e.target.value)}
                  aria-label="Scatter X column"
                  className="px-2.5 py-1.5 text-xs font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg text-[#0F172A] max-w-[140px] focus:outline-none focus:border-[#1D4ED8]"
                >
                  {numericCols.map((c) => (
                    <option key={c} value={c}>
                      X: {c}
                    </option>
                  ))}
                </select>
                <select
                  value={scatterY}
                  onChange={(e) => setScatterY(e.target.value)}
                  aria-label="Scatter Y column"
                  className="px-2.5 py-1.5 text-xs font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg text-[#0F172A] max-w-[140px] focus:outline-none focus:border-[#1D4ED8]"
                >
                  {numericCols.map((c) => (
                    <option key={c} value={c}>
                      Y: {c}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {scatterData.length > 0 ? (
            <div className="h-[280px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ top: 8, right: 16, left: -12, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                  <XAxis
                    type="number"
                    dataKey="x"
                    name={scatterX}
                    tick={{ fontSize: 11, fill: '#64748B', fontFamily: 'IBM Plex Mono' }}
                    tickFormatter={(v) => formatNumber(Number(v), 1)}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    type="number"
                    dataKey="y"
                    name={scatterY}
                    tick={{ fontSize: 11, fill: '#64748B', fontFamily: 'IBM Plex Mono' }}
                    tickFormatter={(v) => formatNumber(Number(v), 1)}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ strokeDasharray: '3 3' }}
                    contentStyle={{
                      fontSize: '12px',
                      fontFamily: 'IBM Plex Mono',
                      borderRadius: '8px',
                      border: '1px solid #E2E8F0',
                    }}
                    formatter={(val, name) => [formatNumber(Number(val)), String(name)]}
                  />
                  <Scatter data={scatterData} fill="#1D4ED8" fillOpacity={0.68} />
                </ScatterChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="h-[280px] flex items-center justify-center text-sm text-[#64748B]">
              No valid numeric pairs found.
            </div>
          )}
        </div>
      </div>

      {/* Row 2: Correlation Heatmap */}
      {corrCols.length >= 2 && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">Pearson Correlation Matrix</h3>
              <p className="text-xs text-[#64748B] mt-0.5">
                Click any cell to plot the pair in the scatter chart above. Computed with DuckDB <span className="font-mono">CORR()</span> on <span className="font-mono">active_dataset</span>.
              </p>
            </div>
            <div className="flex items-center gap-3 font-mono text-[11px] text-[#64748B]">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded-sm bg-[#B45309]/70 inline-block" />
                -1.0
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded-sm bg-[#F1F5F9] border border-[#E2E8F0] inline-block" />
                0.0
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded-sm bg-[#1D4ED8]/80 inline-block" />
                +1.0
              </span>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="border-collapse w-full min-w-[540px]">
              <thead>
                <tr>
                  <th className="p-2 text-left text-xs font-mono text-[#64748B]" />
                  {corrCols.map((col) => (
                    <th
                      key={col}
                      className="p-2 text-center font-mono text-[11px] font-medium text-[#334155] max-w-[100px] truncate"
                      title={col}
                    >
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {corrCols.map((rowCol, i) => (
                  <tr key={rowCol}>
                    <td
                      className="pr-3 py-1 font-mono text-[11px] font-medium text-[#334155] whitespace-nowrap max-w-[150px] truncate"
                      title={rowCol}
                    >
                      {rowCol}
                    </td>
                    {corrCols.map((colCol, j) => {
                      const r = corrMatrix[i]?.[j] ?? 0;
                      const darkText = Math.abs(r) < 0.55;
                      return (
                        <td key={colCol} className="p-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setScatterX(rowCol);
                              setScatterY(colCol);
                            }}
                            title={`${rowCol} vs ${colCol}: r = ${r.toFixed(3)}`}
                            style={{ backgroundColor: correlationCellColor(r) }}
                            className={`w-full h-10 rounded font-mono text-xs tabular-nums transition-opacity hover:opacity-85 cursor-pointer ${
                              darkText ? 'text-[#0F172A]' : 'text-white font-medium'
                            }`}
                          >
                            {r.toFixed(2)}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Row 3: Categorical Breakdown + Missingness/Outlier Profile */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">Category Frequency</h3>
              <p className="text-xs text-[#64748B] mt-0.5">Top values by record count</p>
            </div>
            {catCols.length > 0 && (
              <select
                value={catCol}
                onChange={(e) => setCatCol(e.target.value)}
                aria-label="Category column"
                className="px-3 py-1.5 text-xs font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D4ED8]"
              >
                {catCols.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}
          </div>

          {catData.length > 0 ? (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={catData} layout="vertical" margin={{ top: 4, right: 20, left: 12, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" horizontal={false} />
                  <XAxis
                    type="number"
                    tick={{ fontSize: 11, fill: '#64748B', fontFamily: 'IBM Plex Mono' }}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    type="category"
                    dataKey="value"
                    width={108}
                    tick={{ fontSize: 11, fill: '#334155', fontFamily: 'DM Sans' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: '12px',
                      fontFamily: 'IBM Plex Mono',
                      borderRadius: '8px',
                      border: '1px solid #E2E8F0',
                    }}
                    formatter={(val) => [String(val ?? 0), 'Rows']}
                  />
                  <Bar dataKey="count" fill="#0F172A" radius={[0, 3, 3, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="h-[260px] flex items-center justify-center text-sm text-[#64748B]">
              No categorical columns detected.
            </div>
          )}
        </div>

        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5">
          <div className="mb-4">
            <h3 className="text-base font-semibold text-[#0F172A]">
              Missingness &amp; Outlier Profile
            </h3>
            <p className="text-xs text-[#64748B] mt-0.5">
              Percentage of missing rows vs IQR outliers per affected column
            </p>
          </div>
          {missingChartData.length > 0 ? (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={missingChartData} margin={{ top: 8, right: 12, left: -12, bottom: 24 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="name"
                    angle={-25}
                    textAnchor="end"
                    height={52}
                    tick={{ fontSize: 10, fill: '#475569', fontFamily: 'IBM Plex Mono' }}
                    tickLine={false}
                    axisLine={{ stroke: '#CBD5E1' }}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: '#64748B', fontFamily: 'IBM Plex Mono' }}
                    tickFormatter={(v) => `${v}%`}
                    tickLine={false}
                    axisLine={false}
                  />
                  <ReferenceLine y={0} stroke="#CBD5E1" />
                  <Tooltip
                    contentStyle={{
                      fontSize: '12px',
                      fontFamily: 'IBM Plex Mono',
                      borderRadius: '8px',
                      border: '1px solid #E2E8F0',
                    }}
                    formatter={(val, name) => [
                      `${Number(val ?? 0).toFixed(1)}%`,
                      name === 'missingPct' ? 'Missing' : 'IQR Outliers',
                    ]}
                  />
                  <Bar dataKey="missingPct" name="missingPct" fill="#DC2626" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="outlierPct" name="outlierPct" radius={[3, 3, 0, 0]}>
                    {missingChartData.map((entry) => (
                      <Cell key={entry.name} fill="#D97706" />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="h-[260px] flex items-center justify-center text-sm text-[#15803D]">
              Zero missing values or IQR outliers across all columns.
            </div>
          )}
        </div>
      </div>

      {/* Row 4: Quantile Range Visual */}
      {boxProfiles.length > 0 && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5">
          <div className="mb-4">
            <h3 className="text-base font-semibold text-[#0F172A]">Quantile Spread Summary</h3>
            <p className="text-xs text-[#64748B] mt-0.5">
              Normalized min-to-max range showing Q1–Q3 interquartile box and median marker.
            </p>
          </div>
          <div className="space-y-3">
            {boxProfiles.map((col) => {
              const span = col.max - col.min || 1;
              const q1Pos = ((col.q1 - col.min) / span) * 100;
              const q3Pos = ((col.q3 - col.min) / span) * 100;
              const medPos = ((col.median - col.min) / span) * 100;
              return (
                <div key={col.name} className="grid grid-cols-12 items-center gap-3 text-xs">
                  <div className="col-span-4 sm:col-span-3 font-mono font-medium text-[#0F172A] truncate">
                    {col.name}
                  </div>
                  <div className="col-span-5 sm:col-span-6">
                    <div className="relative h-6 flex items-center">
                      <div className="absolute left-0 right-0 h-px bg-[#94A3B8]" />
                      <div
                        className="absolute h-3.5 rounded-sm bg-[#1D4ED8]/20 border border-[#1D4ED8]"
                        style={{
                          left: `${q1Pos}%`,
                          width: `${Math.max(1.5, q3Pos - q1Pos)}%`,
                        }}
                      />
                      <div
                        className="absolute h-4 w-0.5 bg-[#0F172A]"
                        style={{ left: `${medPos}%` }}
                      />
                    </div>
                  </div>
                  <div className="col-span-3 font-mono text-[11px] text-[#64748B] text-right tabular-nums whitespace-nowrap">
                    {formatNumber(col.min)} – {formatNumber(col.max)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
