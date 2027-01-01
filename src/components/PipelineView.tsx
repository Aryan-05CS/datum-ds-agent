import React, { useState } from 'react';
import {
  Play,
  RotateCw,
  Check,
  Copy,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  Loader2,
  FlaskConical,
  X,
} from 'lucide-react';
import type { AgentPipelineResult, DatasetProfile } from '../types';
import type { AcceptedSqlStep, CandidateDiffSummary } from '../workers/duckdb.protocol';
import { formatNumber } from '../lib/analytics';

interface PipelineViewProps {
  profile: DatasetProfile;
  pipeline: AgentPipelineResult | null;
  isRunning: boolean;
  activeStageIndex: number;
  error: string | null;
  duckDbReady: boolean;
  duckDbLoading: boolean;
  duckDbError: string | null;
  stagingProposalId: string | null;
  candidateDiff: CandidateDiffSummary | null;
  isPromoting: boolean;
  acceptedSqlSteps: AcceptedSqlStep[];
  onRunPipeline: () => void;
  onStageSql: (proposalId: string | null, title: string, sql: string) => void;
  onAcceptCandidate: () => void;
  onDiscardCandidate: () => void;
  onJumpToColumn: (col: string) => void;
  onJumpToChart: (xCol: string, yCol?: string) => void;
}

const STAGES = [
  {
    title: 'Data quality audit',
    detail: 'Inspects missingness, duplicates, skew, and IQR/Z-score outlier fences',
  },
  {
    title: 'Cleaning proposals',
    detail: 'Drafts guarded DuckDB SELECT/WITH cleaning steps for isolated staging',
  },
  {
    title: 'Stats & correlations',
    detail: 'Synthesizes summary metrics and top Pearson correlation pairs',
  },
  {
    title: 'Chart recommendations',
    detail: 'Selects highest-signal histograms, scatter plots, and bar breakdowns',
  },
];

export function PipelineView({
  profile,
  pipeline,
  isRunning,
  activeStageIndex,
  error,
  duckDbReady,
  duckDbLoading,
  duckDbError,
  stagingProposalId,
  candidateDiff,
  isPromoting,
  acceptedSqlSteps,
  onRunPipeline,
  onStageSql,
  onAcceptCandidate,
  onDiscardCandidate,
  onJumpToColumn,
  onJumpToChart,
}: PipelineViewProps) {
  const [expandedSnippetId, setExpandedSnippetId] = useState<string | null>(null);
  const [editedSqlById, setEditedSqlById] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
  };

  return (
    <div className="space-y-6">
      {/* Agent Pipeline Header & Stage Strip */}
      <div className="bg-white border border-[#E2E8F0] rounded-xl p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-[#E2E8F0]">
          <div>
            <h2 className="text-lg font-semibold text-[#0F172A]">Agentic Analysis Pipeline</h2>
            <p className="text-sm text-[#64748B] mt-0.5">
              Grounded in your dataset ({profile.rowCount.toLocaleString()} rows · {profile.columnCount} columns · {profile.issues.length} flagged issues). SQL cleaning runs in isolated <span className="font-mono text-[#334155]">candidate_cleaned</span> before touching <span className="font-mono text-[#334155]">active_dataset</span>; <span className="font-mono text-[#334155]">raw_dataset</span> stays immutable.
            </p>
          </div>
          <button
            type="button"
            disabled={isRunning}
            onClick={onRunPipeline}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-[#1D4ED8] text-white text-sm font-medium hover:bg-[#1E40AF] disabled:opacity-60 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isRunning ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Running Pipeline
              </>
            ) : pipeline ? (
              <>
                <RotateCw className="w-4 h-4" />
                Re-run Agent
              </>
            ) : (
              <>
                <Play className="w-4 h-4" />
                Run Agent Pipeline
              </>
            )}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-5">
          {STAGES.map((stage, idx) => {
            const done = !!pipeline && !isRunning;
            const current = isRunning && activeStageIndex === idx;
            const completedStep = isRunning && activeStageIndex > idx;
            return (
              <div key={stage.title} className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs text-[#64748B] tabular-nums">
                    0{idx + 1}.
                  </span>
                  <span
                    className={`text-xs font-medium ${
                      done || completedStep
                        ? 'text-[#15803D]'
                        : current
                          ? 'text-[#1D4ED8]'
                          : 'text-[#64748B]'
                    }`}
                  >
                    {done || completedStep
                      ? 'Complete'
                      : current
                        ? 'In progress'
                        : 'Ready'}
                  </span>
                </div>
                <p className="text-sm font-semibold text-[#0F172A]">{stage.title}</p>
                <p className="text-xs leading-relaxed text-[#64748B]">{stage.detail}</p>
              </div>
            );
          })}
        </div>

        {(error || duckDbError) && (
          <div
            role="alert"
            className="mt-5 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B] flex items-start gap-2.5"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{error || duckDbError}</span>
          </div>
        )}
      </div>

      {/* Candidate Staging Diff Review Panel (appears whenever candidate_cleaned is staged) */}
      {candidateDiff && (
        <div className="bg-white border border-[#1D4ED8]/40 rounded-xl overflow-hidden">
          <div className="px-6 py-4 bg-[#EFF6FF]/70 border-b border-[#BFDBFE] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">
                Staged Preview: {candidateDiff.proposalTitle}
              </h3>
              <p className="text-xs text-[#475569] mt-0.5 font-mono">
                candidate_cleaned ready · {candidateDiff.executionMs} ms · active_dataset &amp; raw_dataset unchanged until you accept
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={isPromoting}
                onClick={onDiscardCandidate}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD5E1] bg-white text-xs font-medium text-[#334155] hover:bg-[#F8FAFC] cursor-pointer whitespace-nowrap"
              >
                <X className="w-3.5 h-3.5" />
                Discard
              </button>
              <button
                type="button"
                disabled={isPromoting}
                onClick={onAcceptCandidate}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#1D4ED8] text-white text-xs font-medium hover:bg-[#1E40AF] disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {isPromoting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                Accept &amp; Promote
              </button>
            </div>
          </div>

          <div className="p-6 space-y-5">
            {/* Diff KPI strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 border border-[#E2E8F0] rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
              <div className="p-3.5">
                <p className="text-xs text-[#64748B]">Rows</p>
                <p className="font-mono text-sm font-semibold text-[#0F172A] tabular-nums mt-0.5">
                  {candidateDiff.beforeRowCount.toLocaleString()} → {candidateDiff.afterRowCount.toLocaleString()}
                </p>
                <p className="font-mono text-xs text-[#64748B] tabular-nums">
                  {candidateDiff.rowCountDelta >= 0 ? '+' : ''}
                  {candidateDiff.rowCountDelta.toLocaleString()} rows
                </p>
              </div>
              <div className="p-3.5">
                <p className="text-xs text-[#64748B]">Columns</p>
                <p className="font-mono text-sm font-semibold text-[#0F172A] tabular-nums mt-0.5">
                  {candidateDiff.beforeColumnCount} → {candidateDiff.afterColumnCount}
                </p>
                <p className="font-mono text-xs text-[#64748B]">
                  {candidateDiff.columns.filter((c) => c.status === 'modified').length} modified
                </p>
              </div>
              <div className="p-3.5">
                <p className="text-xs text-[#64748B]">Null Rate</p>
                <p className="font-mono text-sm font-semibold text-[#0F172A] tabular-nums mt-0.5">
                  {candidateDiff.beforeMissingRate.toFixed(2)}% → {candidateDiff.afterMissingRate.toFixed(2)}%
                </p>
                <p
                  className={`font-mono text-xs tabular-nums ${
                    candidateDiff.missingRateDelta < 0
                      ? 'text-[#15803D]'
                      : candidateDiff.missingRateDelta > 0
                        ? 'text-[#B45309]'
                        : 'text-[#64748B]'
                  }`}
                >
                  {candidateDiff.missingRateDelta >= 0 ? '+' : ''}
                  {candidateDiff.missingRateDelta.toFixed(2)} pp
                </p>
              </div>
              <div className="p-3.5">
                <p className="text-xs text-[#64748B]">Type Errors</p>
                <p
                  className={`font-mono text-sm font-semibold tabular-nums mt-0.5 ${
                    candidateDiff.typeErrorCount > 0 ? 'text-[#B91C1C]' : 'text-[#15803D]'
                  }`}
                >
                  {candidateDiff.typeErrorCount}
                </p>
                <p className="text-xs text-[#64748B]">
                  {candidateDiff.typeErrorCount > 0 ? 'Review cast warnings' : 'Clean casts'}
                </p>
              </div>
            </div>

            {candidateDiff.warnings.length > 0 && (
              <div className="text-xs text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded-lg px-3.5 py-2">
                {candidateDiff.warnings.join(' · ')}
              </div>
            )}

            {candidateDiff.typeErrorDetails.length > 0 && (
              <div className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3.5 py-2 space-y-1">
                {candidateDiff.typeErrorDetails.map((d, idx) => (
                  <p key={idx}>{d}</p>
                ))}
              </div>
            )}

            {/* Changed columns table */}
            {candidateDiff.columns.some((c) => c.status !== 'unchanged') && (
              <div className="overflow-x-auto border border-[#E2E8F0] rounded-lg">
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-[#475569]">
                    <tr>
                      <th className="py-2 px-3">Column</th>
                      <th className="py-2 px-3">Status</th>
                      <th className="py-2 px-3">Type</th>
                      <th className="py-2 px-3 text-right">Null Rate Before → After</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {candidateDiff.columns
                      .filter((c) => c.status !== 'unchanged')
                      .map((c) => (
                        <tr key={c.column}>
                          <td className="py-2 px-3 font-medium text-[#0F172A]">{c.column}</td>
                          <td className="py-2 px-3 capitalize text-[#475569]">{c.status}</td>
                          <td className="py-2 px-3 text-[#475569]">
                            {c.beforeType ?? '—'} → {c.afterType ?? '—'}
                          </td>
                          <td className="py-2 px-3 text-right">
                            {c.beforeNullRate !== null ? `${c.beforeNullRate.toFixed(1)}%` : '—'} →{' '}
                            {c.afterNullRate !== null ? `${c.afterNullRate.toFixed(1)}%` : '—'}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Sample staged rows */}
            {candidateDiff.sampleRows.length > 0 && (
              <div>
                <p className="text-xs font-medium text-[#475569] mb-2">
                  Sample rows from <span className="font-mono">candidate_cleaned</span> (first {candidateDiff.sampleRows.length})
                </p>
                <div className="overflow-x-auto border border-[#E2E8F0] rounded-lg max-h-[220px]">
                  <table className="w-full text-left border-collapse font-mono text-[11px] tabular-nums">
                    <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] sticky top-0 text-[#475569]">
                      <tr>
                        {candidateDiff.sampleColumns.map((col) => (
                          <th key={col} className="py-2 px-3 whitespace-nowrap">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F1F5F9]">
                      {candidateDiff.sampleRows.map((row, idx) => (
                        <tr key={idx}>
                          {candidateDiff.sampleColumns.map((col) => (
                            <td
                              key={col}
                              className={`py-1.5 px-3 whitespace-nowrap max-w-[180px] truncate ${
                                row[col] === null ? 'text-[#B91C1C] italic' : 'text-[#0F172A]'
                              }`}
                            >
                              {row[col] === null ? 'null' : String(row[col])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Executed & Accepted Cleaning SQL Log */}
      {acceptedSqlSteps.length > 0 && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E2E8F0] flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">
                Accepted Cleaning SQL Log ({acceptedSqlSteps.length})
              </h3>
              <p className="text-xs text-[#64748B] mt-0.5">
                Only these verified transformations were promoted into <span className="font-mono">active_dataset</span> and will be included in the Markdown report and saved history.
              </p>
            </div>
          </div>
          <div className="divide-y divide-[#E2E8F0]">
            {acceptedSqlSteps.map((step, idx) => (
              <div key={step.id} className="px-6 py-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#0F172A]">
                    {idx + 1}. {step.title}
                  </span>
                  <span className="font-mono text-[#64748B] tabular-nums">
                    rows {step.rowCountBefore} → {step.rowCountAfter} · null {step.missingRateBefore.toFixed(1)}% → {step.missingRateAfter.toFixed(1)}%
                  </span>
                </div>
                <pre className="bg-[#0F172A] text-[#E2E8F0] font-mono text-[11px] leading-relaxed p-3 rounded-lg overflow-x-auto">
                  <code>{step.sql}</code>
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Executive Summary & Verdict */}
      {pipeline && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2">
            <h3 className="text-base font-semibold text-[#0F172A]">Executive Summary</h3>
            <span className="text-xs font-mono text-[#64748B]">
              {new Date(pipeline.generatedAt).toLocaleTimeString()} · {acceptedSqlSteps.length} SQL steps promoted
            </span>
          </div>
          <p className="text-[15px] leading-[1.65] text-[#334155] max-w-[78ch]">
            {pipeline.executiveSummary}
          </p>
          <div className="rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] px-4 py-3 text-sm text-[#0F172A]">
            <span className="font-semibold">Quality verdict: </span>
            <span className="text-[#334155]">{pipeline.qualityVerdict}</span>
          </div>

          {pipeline.keyFindings.length > 0 && (
            <div className="pt-2">
              <h4 className="text-sm font-semibold text-[#0F172A] mb-3">Key Findings</h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {pipeline.keyFindings.map((finding, idx) => (
                  <div
                    key={`${finding.headline}_${idx}`}
                    className="border border-[#E2E8F0] rounded-lg p-4 bg-[#F8FAFC]/50 space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm font-semibold text-[#0F172A]">{finding.headline}</p>
                      <span className="font-mono text-xs font-medium text-[#1D4ED8] whitespace-nowrap tabular-nums">
                        {finding.metric}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-[#475569]">{finding.explanation}</p>
                    {finding.columns.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
                        {finding.columns.map((col) => (
                          <button
                            key={col}
                            type="button"
                            onClick={() => onJumpToColumn(col)}
                            className="font-mono text-[11px] text-[#475569] hover:text-[#1D4ED8] hover:underline cursor-pointer"
                          >
                            {col}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Proposed Cleaning Steps */}
      {pipeline && pipeline.cleaningProposals.length > 0 && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-[#0F172A]">
                Proposed Cleaning Steps (Stage in DuckDB)
              </h3>
              <p className="text-xs text-[#64748B] mt-0.5">
                Click &quot;Stage &amp; Diff&quot; to test a proposal inside <span className="font-mono">candidate_cleaned</span> with SQL guardrails before deciding whether to promote.
              </p>
            </div>
            <span className="font-mono text-xs text-[#64748B] whitespace-nowrap">
              {duckDbLoading ? 'Initializing DuckDB…' : duckDbReady ? 'Local DuckDB ready' : 'DuckDB standby'}
            </span>
          </div>

          <div className="divide-y divide-[#E2E8F0]">
            {pipeline.cleaningProposals.map((prop) => {
              const isAccepted = acceptedSqlSteps.some((s) => s.proposalId === prop.id);
              const isStaging = stagingProposalId === prop.id;
              const expanded = expandedSnippetId === prop.id;
              const sqlText = editedSqlById[prop.id] ?? prop.sqlSnippet;
              return (
                <div key={prop.id} className="px-6 py-4 hover:bg-[#F8FAFC]/60 transition-colors">
                  <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                    <div className="space-y-1.5 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                        <button
                          type="button"
                          onClick={() => onJumpToColumn(prop.column)}
                          className="font-mono font-semibold text-[#0F172A] hover:text-[#1D4ED8] hover:underline cursor-pointer"
                        >
                          {prop.column}
                        </button>
                        <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                        <span className="font-medium text-[#334155]">{prop.strategy}</span>
                        <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                        <span
                          className={`font-medium capitalize ${
                            prop.riskLevel === 'high'
                              ? 'text-[#B91C1C]'
                              : prop.riskLevel === 'medium'
                                ? 'text-[#B45309]'
                                : 'text-[#15803D]'
                          }`}
                        >
                          {prop.riskLevel} risk
                        </span>
                        {isAccepted && (
                          <>
                            <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                            <span className="text-[#15803D] font-medium">Promoted</span>
                          </>
                        )}
                      </div>
                      <p className="text-sm text-[#334155]">{prop.issue}</p>
                      <p className="text-xs leading-relaxed text-[#64748B]">
                        {prop.rationale}{' '}
                        <span className="text-[#475569]">Impact: {prop.estimatedImpact}</span>
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setExpandedSnippetId(expanded ? null : prop.id)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#475569] bg-[#F1F5F9] hover:bg-[#E2E8F0] rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                      >
                        SQL / Code
                        {expanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={!duckDbReady || isStaging || Boolean(stagingProposalId)}
                        onClick={() => onStageSql(prop.id, `${prop.column} — ${prop.strategy}`, sqlText)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#0F172A] text-white hover:bg-[#1E293B] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap cursor-pointer"
                      >
                        {isStaging ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <FlaskConical className="w-3.5 h-3.5" />
                        )}
                        Stage &amp; Diff
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <div className="mt-4 grid grid-cols-1 lg:grid-cols-2 gap-4">
                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="text-xs font-mono text-[#64748B]">DuckDB SQL (editable, validated by SQL Guard)</span>
                          <button
                            type="button"
                            onClick={() => handleCopy(`${prop.id}_sql`, sqlText)}
                            className="inline-flex items-center gap-1 text-xs text-[#475569] hover:text-[#0F172A] cursor-pointer"
                          >
                            <Copy className="w-3 h-3" />
                            {copiedId === `${prop.id}_sql` ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <textarea
                          value={sqlText}
                          onChange={(e) =>
                            setEditedSqlById((prev) => ({ ...prev, [prop.id]: e.target.value }))
                          }
                          rows={5}
                          spellCheck={false}
                          className="w-full bg-[#0F172A] text-[#E2E8F0] font-mono text-xs leading-relaxed p-3 rounded-lg border border-[#334155] focus:outline-none focus:border-[#3B82F6]"
                        />
                      </div>
                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="text-xs font-mono text-[#64748B]">Python (pandas reference)</span>
                          <button
                            type="button"
                            onClick={() => handleCopy(`${prop.id}_py`, prop.pythonSnippet)}
                            className="inline-flex items-center gap-1 text-xs text-[#475569] hover:text-[#0F172A] cursor-pointer"
                          >
                            <Copy className="w-3 h-3" />
                            {copiedId === `${prop.id}_py` ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <pre className="bg-[#0F172A] text-[#E2E8F0] font-mono text-xs leading-relaxed p-3 rounded-lg overflow-x-auto min-h-[108px]">
                          <code>{prop.pythonSnippet}</code>
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Deterministic Quality Audit Table */}
      <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E2E8F0] flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-[#0F172A]">
              Deterministic Quality Inspection
            </h3>
            <p className="text-xs text-[#64748B] mt-0.5">
              Exact missing values, duplicate rows, IQR/Z-score outliers, skew, and constant columns computed directly in memory.
            </p>
          </div>
          <span className="font-mono text-xs text-[#64748B] tabular-nums">
            {profile.issues.length} checks flagged
          </span>
        </div>

        {profile.issues.length === 0 ? (
          <div className="px-6 py-8 text-sm text-[#15803D]">
            No missing values, duplicates, constant columns, or statistical outliers detected.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-xs font-medium text-[#475569]">
                  <th className="py-2.5 px-4 whitespace-nowrap">Severity</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Category</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Column</th>
                  <th className="py-2.5 px-4">Observation</th>
                  <th className="py-2.5 px-4 whitespace-nowrap text-right">Metric</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F5F9] text-sm">
                {profile.issues.map((issue) => (
                  <tr key={issue.id} className="hover:bg-[#F8FAFC]">
                    <td className="py-3 px-4 text-xs font-medium capitalize whitespace-nowrap">
                      <span
                        className={
                          issue.severity === 'high'
                            ? 'text-[#B91C1C]'
                            : issue.severity === 'medium'
                              ? 'text-[#B45309]'
                              : 'text-[#475569]'
                        }
                      >
                        {issue.severity}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-xs text-[#64748B] capitalize whitespace-nowrap">
                      {issue.category}
                    </td>
                    <td className="py-3 px-4 font-mono text-[13px] whitespace-nowrap">
                      {issue.column ? (
                        <button
                          type="button"
                          onClick={() => onJumpToColumn(issue.column!)}
                          className="text-[#0F172A] hover:text-[#1D4ED8] hover:underline cursor-pointer"
                        >
                          {issue.column}
                        </button>
                      ) : (
                        <span className="text-[#64748B]">Dataset</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-xs text-[#334155] max-w-[460px]">
                      <p className="font-medium text-[#0F172A]">{issue.title}</p>
                      <p className="text-[#64748B] mt-0.5">{issue.detail}</p>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-[#0F172A] text-right tabular-nums whitespace-nowrap">
                      {issue.metric}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Numeric Summary Statistics */}
      {profile.numericColumns.length > 0 && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E2E8F0]">
            <h3 className="text-base font-semibold text-[#0F172A]">Numeric Summary Statistics</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-xs font-medium text-[#475569]">
                  <th className="py-2.5 px-4 whitespace-nowrap">Column</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Mean</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Median</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Std Dev</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Min</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Q1</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Q3</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Max</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Skew</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Outliers (IQR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F5F9] font-mono text-[13px] tabular-nums">
                {profile.columns
                  .filter((c) => c.numericStats)
                  .map((col) => {
                    const s = col.numericStats!;
                    const o = col.outliers!;
                    return (
                      <tr key={col.name} className="hover:bg-[#F8FAFC]">
                        <td className="py-2.5 px-4 font-medium text-[#0F172A] whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => onJumpToChart(col.name)}
                            className="hover:text-[#1D4ED8] hover:underline cursor-pointer"
                          >
                            {col.name}
                          </button>
                        </td>
                        <td className="py-2.5 px-3 text-right text-[#0F172A]">{formatNumber(s.mean)}</td>
                        <td className="py-2.5 px-3 text-right text-[#334155]">{formatNumber(s.median)}</td>
                        <td className="py-2.5 px-3 text-right text-[#64748B]">{formatNumber(s.stdDev)}</td>
                        <td className="py-2.5 px-3 text-right text-[#64748B]">{formatNumber(s.min)}</td>
                        <td className="py-2.5 px-3 text-right text-[#64748B]">{formatNumber(s.q1)}</td>
                        <td className="py-2.5 px-3 text-right text-[#64748B]">{formatNumber(s.q3)}</td>
                        <td className="py-2.5 px-3 text-right text-[#0F172A]">{formatNumber(s.max)}</td>
                        <td className="py-2.5 px-3 text-right text-[#475569]">{s.skewness.toFixed(2)}</td>
                        <td
                          className={`py-2.5 px-4 text-right ${
                            o.iqrOutlierCount > 0 ? 'text-[#B45309] font-medium' : 'text-[#64748B]'
                          }`}
                        >
                          {o.iqrOutlierCount} ({o.iqrOutlierPercent.toFixed(1)}%)
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Correlations & Recommended Charts */}
      {pipeline && (pipeline.correlationInsights.length > 0 || pipeline.chartRecommendations.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white border border-[#E2E8F0] rounded-xl p-6">
            <h3 className="text-base font-semibold text-[#0F172A] mb-3">Correlation Highlights</h3>
            <ul className="space-y-2.5 text-sm text-[#334155]">
              {pipeline.correlationInsights.map((line, i) => (
                <li key={i} className="leading-relaxed">
                  {line}
                </li>
              ))}
            </ul>
          </div>

          <div className="bg-white border border-[#E2E8F0] rounded-xl p-6">
            <h3 className="text-base font-semibold text-[#0F172A] mb-3">Recommended Charts</h3>
            <div className="divide-y divide-[#F1F5F9]">
              {pipeline.chartRecommendations.map((rec, i) => (
                <div key={i} className="py-2.5 flex items-start justify-between gap-4">
                  <div>
                    <p className="text-sm font-medium text-[#0F172A]">{rec.title}</p>
                    <p className="text-xs text-[#64748B] mt-0.5">{rec.caption}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onJumpToChart(rec.xColumn, rec.yColumn)}
                    className="text-xs font-medium text-[#1D4ED8] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Open chart
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
