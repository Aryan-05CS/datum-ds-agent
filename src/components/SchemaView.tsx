import React, { useMemo, useState, useEffect } from 'react';
import { Search, ArrowUpDown, AlertTriangle } from 'lucide-react';
import type { ColumnType, DatasetProfile, RawDataset } from '../types';
import type { IsolatedTableName } from '../workers/duckdb.protocol';
import { duckDbClient } from '../services/duckdbClient';
import { formatNumber, isMissingValue } from '../lib/analytics';

interface SchemaViewProps {
  dataset: RawDataset;
  profile: DatasetProfile;
  duckDbReady: boolean;
  activeVersion: number;
  highlightedColumn: string | null;
  onClearHighlight: () => void;
  onInspectColumnChart: (colName: string) => void;
}

const TYPE_OPTIONS: Array<{ id: 'all' | ColumnType; label: string }> = [
  { id: 'all', label: 'All Types' },
  { id: 'numeric', label: 'Numeric' },
  { id: 'categorical', label: 'Categorical' },
  { id: 'datetime', label: 'Datetime' },
  { id: 'boolean', label: 'Boolean' },
  { id: 'text', label: 'Text' },
];

export function SchemaView({
  dataset,
  profile,
  duckDbReady,
  activeVersion,
  highlightedColumn,
  onClearHighlight,
  onInspectColumnChart,
}: SchemaViewProps) {
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | ColumnType>('all');
  const [rowSearch, setRowSearch] = useState('');
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [viewMode, setViewMode] = useState<'schema' | 'rows'>('schema');
  const [previewTable, setPreviewTable] = useState<IsolatedTableName>('active_dataset');
  const [duckPreview, setDuckPreview] = useState<{
    columns: string[];
    rows: Record<string, string | number | boolean | null>[];
    totalRows: number;
  } | null>(null);

  useEffect(() => {
    if (viewMode !== 'rows' || !duckDbReady) return;
    let cancelled = false;
    duckDbClient
      .getTablePreview({
        table: previewTable,
        limit: 60,
        offset: 0,
        search: rowSearch,
        sortCol,
        sortAsc,
      })
      .then((res) => {
        if (!cancelled) {
          setDuckPreview({
            columns: res.columns,
            rows: res.rows,
            totalRows: res.totalRows,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setDuckPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [viewMode, duckDbReady, previewTable, rowSearch, sortCol, sortAsc, activeVersion]);

  const filteredColumns = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profile.columns.filter((col) => {
      if (typeFilter !== 'all' && col.inferredType !== typeFilter) return false;
      if (!q) return true;
      return (
        col.name.toLowerCase().includes(q) ||
        col.inferredType.toLowerCase().includes(q) ||
        col.sampleValues.some((v) => v.toLowerCase().includes(q))
      );
    });
  }, [profile.columns, search, typeFilter]);

  const previewRows = useMemo(() => {
    const q = rowSearch.trim().toLowerCase();
    let list = dataset.rows.map((row, idx) => ({ row, rowNum: idx + 1 }));
    if (q) {
      list = list.filter(({ row }) =>
        dataset.columns.some((col) => (row[col] ?? '').toLowerCase().includes(q)),
      );
    }
    if (sortCol) {
      list = [...list].sort((a, b) => {
        const av = a.row[sortCol] ?? '';
        const bv = b.row[sortCol] ?? '';
        const an = Number(av.replace(/[$€£¥₹,%]/g, ''));
        const bn = Number(bv.replace(/[$€£¥₹,%]/g, ''));
        let cmp = 0;
        if (av !== '' && bv !== '' && Number.isFinite(an) && Number.isFinite(bn)) {
          cmp = an - bn;
        } else {
          cmp = av.localeCompare(bv);
        }
        return sortAsc ? cmp : -cmp;
      });
    }
    return list.slice(0, 60);
  }, [dataset.rows, dataset.columns, rowSearch, sortCol, sortAsc]);

  const handleSort = (col: string) => {
    if (sortCol === col) {
      setSortAsc(!sortAsc);
    } else {
      setSortCol(col);
      setSortAsc(true);
    }
  };

  const outlierColCount = profile.columns.filter(
    (c) => (c.outliers?.iqrOutlierCount ?? 0) > 0,
  ).length;

  return (
    <div className="space-y-6">
      {/* Compact single-elevation KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-[#E2E8F0] rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
        <div className="p-5">
          <p className="text-xs text-[#64748B] mb-1">Rows &amp; Columns</p>
          <p className="font-mono text-2xl font-semibold text-[#0F172A] tabular-nums">
            {profile.rowCount.toLocaleString()} <span className="text-base text-[#64748B] font-normal">× {profile.columnCount}</span>
          </p>
          <p className="text-xs text-[#64748B] mt-1 tabular-nums">
            {profile.completeRowCount.toLocaleString()} complete rows
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[#64748B] mb-1">Missing Cells</p>
          <p
            className={`font-mono text-2xl font-semibold tabular-nums ${
              profile.missingPercent >= 5
                ? 'text-[#B91C1C]'
                : profile.missingCells > 0
                  ? 'text-[#B45309]'
                  : 'text-[#15803D]'
            }`}
          >
            {profile.missingPercent.toFixed(1)}%
          </p>
          <p className="text-xs text-[#64748B] mt-1 tabular-nums">
            {profile.missingCells.toLocaleString()} of {profile.totalCells.toLocaleString()} cells
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[#64748B] mb-1">Duplicate Rows</p>
          <p
            className={`font-mono text-2xl font-semibold tabular-nums ${
              profile.duplicateRowCount > 0 ? 'text-[#B45309]' : 'text-[#15803D]'
            }`}
          >
            {profile.duplicateRowCount.toLocaleString()}
          </p>
          <p className="text-xs text-[#64748B] mt-1 tabular-nums">
            {profile.duplicatePercent.toFixed(1)}% exact repeats
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs text-[#64748B] mb-1">Columns with Outliers</p>
          <p
            className={`font-mono text-2xl font-semibold tabular-nums ${
              outlierColCount > 0 ? 'text-[#B45309]' : 'text-[#15803D]'
            }`}
          >
            {outlierColCount}
          </p>
          <p className="text-xs text-[#64748B] mt-1 tabular-nums">
            {profile.numericColumns.length} numeric · {profile.categoricalColumns.length} categorical
          </p>
        </div>
      </div>

      {dataset.parseWarnings.length > 0 && (
        <div className="bg-[#FFFBEB] border border-[#FDE68A] rounded-xl px-4 py-3 text-sm text-[#92400E] flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">CSV parsing warnings ({dataset.parseWarnings.length})</p>
            <p className="text-xs mt-0.5 font-mono">{dataset.parseWarnings.slice(0, 3).join(' · ')}</p>
          </div>
        </div>
      )}

      {highlightedColumn && (
        <div className="flex items-center justify-between gap-4 bg-[#EFF6FF] border border-[#BFDBFE] rounded-lg px-4 py-2.5 text-sm text-[#1E3A8A]">
          <span>
            Highlighting cited column <span className="font-mono font-medium">{highlightedColumn}</span>
          </span>
          <button
            type="button"
            onClick={onClearHighlight}
            className="text-xs font-medium text-[#1D4ED8] hover:underline whitespace-nowrap cursor-pointer"
          >
            Clear highlight
          </button>
        </div>
      )}

      {/* Main section card */}
      <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-1 p-1 bg-[#F1F5F9] rounded-lg w-fit">
            <button
              type="button"
              onClick={() => setViewMode('schema')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                viewMode === 'schema'
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              Schema Profile ({profile.columnCount})
            </button>
            <button
              type="button"
              onClick={() => setViewMode('rows')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                viewMode === 'rows'
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              Table Preview
            </button>
          </div>

          {viewMode === 'schema' ? (
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <div className="flex items-center gap-1 overflow-x-auto">
                {TYPE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setTypeFilter(opt.id)}
                    className={`px-2.5 py-1.5 text-xs rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                      typeFilter === opt.id
                        ? 'bg-[#0F172A] text-white font-medium'
                        : 'text-[#475569] hover:bg-[#F1F5F9]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter columns..."
                  className="pl-8 pr-3 py-1.5 text-xs bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/20 focus:border-[#1D4ED8] w-full sm:w-48"
                />
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              {duckDbReady && (
                <div className="flex items-center gap-1 p-0.5 bg-[#F1F5F9] rounded-md text-[11px] font-mono">
                  <button
                    type="button"
                    onClick={() => setPreviewTable('raw_dataset')}
                    className={`px-2 py-1 rounded cursor-pointer ${
                      previewTable === 'raw_dataset'
                        ? 'bg-white text-[#0F172A] shadow-sm font-medium'
                        : 'text-[#64748B]'
                    }`}
                  >
                    raw_dataset
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewTable('active_dataset')}
                    className={`px-2 py-1 rounded cursor-pointer ${
                      previewTable === 'active_dataset'
                        ? 'bg-white text-[#0F172A] shadow-sm font-medium'
                        : 'text-[#64748B]'
                    }`}
                  >
                    active_dataset
                  </button>
                </div>
              )}
              <span className="text-xs text-[#64748B] whitespace-nowrap font-mono tabular-nums">
                {duckDbReady && duckPreview
                  ? `${duckPreview.rows.length} of ${duckPreview.totalRows.toLocaleString()} rows`
                  : `${previewRows.length} of ${dataset.rows.length.toLocaleString()} immutable rows`}
              </span>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={rowSearch}
                  onChange={(e) => setRowSearch(e.target.value)}
                  placeholder="Search values..."
                  className="pl-8 pr-3 py-1.5 text-xs bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/20 focus:border-[#1D4ED8] w-48"
                />
              </div>
            </div>
          )}
        </div>

        {viewMode === 'schema' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-xs font-medium text-[#475569]">
                  <th className="py-2.5 px-4 whitespace-nowrap">Column</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Type</th>
                  <th className="py-2.5 px-4 whitespace-nowrap text-right">Non-Null</th>
                  <th className="py-2.5 px-4 whitespace-nowrap text-right">Missing</th>
                  <th className="py-2.5 px-4 whitespace-nowrap text-right">Unique</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Key Summary</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Sample Values</th>
                  <th className="py-2.5 px-4 whitespace-nowrap text-right">Visual</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F5F9] text-sm">
                {filteredColumns.map((col) => {
                  const isHighlighted = highlightedColumn === col.name;
                  return (
                    <tr
                      key={col.name}
                      className={`transition-colors ${
                        isHighlighted ? 'bg-[#EFF6FF]' : 'hover:bg-[#F8FAFC]'
                      }`}
                    >
                      <td className="py-3 px-4 font-mono text-[13px] font-medium text-[#0F172A] whitespace-nowrap">
                        {col.name}
                        {col.isConstant && (
                          <span className="ml-2 font-sans text-[11px] font-normal text-[#B45309]">
                            · constant
                          </span>
                        )}
                        {col.isHighCardinality && !col.isConstant && (
                          <span className="ml-2 font-sans text-[11px] font-normal text-[#64748B]">
                            · id-like
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs text-[#475569] capitalize whitespace-nowrap">
                        {col.inferredType}
                      </td>
                      <td className="py-3 px-4 font-mono text-[13px] text-[#0F172A] text-right tabular-nums whitespace-nowrap">
                        {col.nonNullCount.toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-2">
                          <div className="w-12 h-1.5 bg-[#E2E8F0] rounded-full overflow-hidden hidden sm:block">
                            <div
                              className={`h-full ${
                                col.missingPercent >= 15
                                  ? 'bg-[#DC2626]'
                                  : col.missingPercent > 0
                                    ? 'bg-[#D97706]'
                                    : 'bg-[#16A34A]'
                              }`}
                              style={{ width: `${Math.min(100, col.missingPercent)}%` }}
                            />
                          </div>
                          <span
                            className={`font-mono text-[13px] tabular-nums ${
                              col.missingPercent >= 15
                                ? 'text-[#B91C1C] font-medium'
                                : col.missingPercent > 0
                                  ? 'text-[#B45309]'
                                  : 'text-[#64748B]'
                            }`}
                          >
                            {col.missingPercent.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[13px] text-[#0F172A] text-right tabular-nums whitespace-nowrap">
                        {col.uniqueCount.toLocaleString()}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-[#475569] tabular-nums whitespace-nowrap">
                        {col.numericStats ? (
                          <span>
                            μ {formatNumber(col.numericStats.mean)} · med {formatNumber(col.numericStats.median)}
                            {col.outliers && col.outliers.iqrOutlierCount > 0 && (
                              <span className="text-[#B45309]"> · {col.outliers.iqrOutlierCount} outliers</span>
                            )}
                          </span>
                        ) : col.dateRange ? (
                          <span>
                            {col.dateRange.min} → {col.dateRange.max}
                          </span>
                        ) : col.topCategories && col.topCategories.length > 0 ? (
                          <span>
                            top: {col.topCategories[0].value} ({col.topCategories[0].percent.toFixed(0)}%)
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-[#64748B] max-w-[240px] truncate">
                        {col.sampleValues.length > 0 ? col.sampleValues.join(', ') : '—'}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {col.inferredType === 'numeric' || col.inferredType === 'categorical' || col.inferredType === 'boolean' ? (
                          <button
                            type="button"
                            onClick={() => onInspectColumnChart(col.name)}
                            className="text-xs font-medium text-[#1D4ED8] hover:underline cursor-pointer"
                          >
                            Chart
                          </button>
                        ) : (
                          <span className="text-xs text-[#94A3B8]">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {filteredColumns.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-10 text-center text-sm text-[#64748B]">
                      No columns match your current filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[540px]">
            {(() => {
              const useDuck = Boolean(duckDbReady && duckPreview && duckPreview.columns.length > 0);
              const cols = useDuck ? duckPreview!.columns : dataset.columns;
              const rowsToRender = useDuck
                ? duckPreview!.rows.map((r, i) => ({
                    rowNum: i + 1,
                    values: cols.map((c) => r[c]),
                  }))
                : previewRows.map(({ row, rowNum }) => ({
                    rowNum,
                    values: cols.map((c) => row[c] ?? ''),
                  }));

              return (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-[#F8FAFC] border-b border-[#E2E8F0]">
                    <tr className="text-xs font-medium text-[#475569]">
                      <th className="py-2.5 px-3 font-mono text-[#94A3B8] text-right w-12">#</th>
                      {cols.map((col) => (
                        <th key={col} className="py-2.5 px-3 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => handleSort(col)}
                            className="inline-flex items-center gap-1 font-mono text-xs text-[#334155] hover:text-[#0F172A] cursor-pointer"
                          >
                            <span>{col}</span>
                            <ArrowUpDown className="w-3 h-3 text-[#94A3B8]" />
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9] font-mono text-xs tabular-nums">
                    {rowsToRender.map(({ rowNum, values }) => (
                      <tr key={rowNum} className="hover:bg-[#F8FAFC]">
                        <td className="py-2 px-3 text-right text-[#94A3B8]">{rowNum}</td>
                        {values.map((val, colIdx) => {
                          const col = cols[colIdx];
                          const isNull =
                            val === null || val === undefined || (typeof val === 'string' && isMissingValue(val));
                          const isNumeric =
                            typeof val === 'number' || profile.numericColumns.includes(col);
                          return (
                            <td
                              key={col}
                              className={`py-2 px-3 whitespace-nowrap max-w-[200px] truncate ${
                                isNumeric ? 'text-right' : 'text-left'
                              } ${isNull ? 'text-[#B91C1C] italic' : 'text-[#0F172A]'}`}
                            >
                              {isNull ? 'null' : String(val)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
            })()}
          </div>
        )}
      </div>
    </div>
  );
}
