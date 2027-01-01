import React, { useMemo, useRef, useState, useEffect } from 'react';
import {
  BarChart,
  Bar,
  CartesianGrid,
  ResponsiveContainer,
  ScatterChart,
  Scatter,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Send,
  Loader2,
  AlertCircle,
  Play,
  ArrowUpRight,
  CheckCircle2,
  Circle,
  XCircle,
  SkipForward,
  AlertTriangle,
} from 'lucide-react';
import type {
  AgentPlan,
  AgentPipelineResult,
  DatasetProfile,
  InlineChatChart,
  PlanStepStatus,
  QaMessage,
  VerificationStatus,
  VerificationSummary,
} from '../types';
import type { DuckDbQueryResult } from '../workers/duckdb.protocol';
import { duckDbClient } from '../services/duckdbClient';
import { formatNumber } from '../lib/analytics';

interface AskViewProps {
  datasetName: string;
  profile: DatasetProfile;
  pipeline: AgentPipelineResult | null;
  duckDbReady: boolean;
  messages: QaMessage[];
  activePlan: AgentPlan | null;
  isAsking: boolean;
  onAskQuestion: (question: string) => void;
  onCiteColumn: (column: string) => void;
  onOpenModels: () => void;
}

const STEP_STATUS_META: Record<
  PlanStepStatus,
  { label: string; colorClass: string }
> = {
  pending: { label: 'Pending', colorClass: 'text-[#64748B]' },
  running: { label: 'Running', colorClass: 'text-[#1D4ED8]' },
  completed: { label: 'Completed', colorClass: 'text-[#15803D]' },
  failed: { label: 'Failed', colorClass: 'text-[#B91C1C]' },
  skipped: { label: 'Skipped', colorClass: 'text-[#64748B]' },
};

function formatPlanStatusLabel(status: AgentPlan['status']): string {
  switch (status) {
    case 'planned':
      return 'Planned';
    case 'running':
      return 'Executing';
    case 'completed':
      return 'Completed';
    case 'completed_with_errors':
      return 'Completed with errors';
    case 'limit_reached':
      return 'Limit reached';
    case 'failed':
      return 'Failed';
  }
}

function StepStatusIcon({ status }: { status: PlanStepStatus }) {
  if (status === 'completed') return <CheckCircle2 className="w-3.5 h-3.5 text-[#15803D] shrink-0 mt-0.5" />;
  if (status === 'running') return <Loader2 className="w-3.5 h-3.5 text-[#1D4ED8] animate-spin shrink-0 mt-0.5" />;
  if (status === 'failed') return <XCircle className="w-3.5 h-3.5 text-[#B91C1C] shrink-0 mt-0.5" />;
  if (status === 'skipped') return <SkipForward className="w-3.5 h-3.5 text-[#94A3B8] shrink-0 mt-0.5" />;
  return <Circle className="w-3.5 h-3.5 text-[#94A3B8] shrink-0 mt-0.5" />;
}

function verificationStatusMeta(status: VerificationStatus): {
  label: string;
  textClass: string;
  borderClass: string;
} {
  switch (status) {
    case 'verified':
      return { label: 'Verified', textClass: 'text-[#15803D]', borderClass: 'border-[#BBF7D0] bg-[#F0FDF4]/60' };
    case 'partially_verified':
      return { label: 'Partially verified', textClass: 'text-[#B45309]', borderClass: 'border-[#FDE68A] bg-[#FFFBEB]/60' };
    case 'unverified':
      return { label: 'Unverified', textClass: 'text-[#64748B]', borderClass: 'border-[#CBD5E1] bg-[#F8FAFC]' };
    case 'contradicted':
      return { label: 'Contradicted', textClass: 'text-[#B91C1C]', borderClass: 'border-[#FECACA] bg-[#FEF2F2]/60' };
  }
}

function ResultVerificationSection({
  verification,
}: {
  verification: VerificationSummary;
}) {
  const overall = verificationStatusMeta(verification.overallStatus);
  const hasIssues =
    verification.contradictedCount > 0 ||
    verification.unverifiedCount > 0 ||
    verification.partiallyVerifiedCount > 0;

  return (
    <details open={hasIssues} className="pt-2 border-t border-[#F1F5F9]">
      <summary className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-[#64748B] cursor-pointer hover:text-[#0F172A]">
        <span>
          Result Verification:{' '}
          <span className={`font-semibold ${overall.textClass}`}>{overall.label}</span>
        </span>
        <span className="tabular-nums text-[10px]">
          {verification.verifiedCount} verified · {verification.partiallyVerifiedCount} partial ·{' '}
          {verification.unverifiedCount} unverified · {verification.contradictedCount} contradicted
        </span>
      </summary>
      <div className="mt-2 space-y-1.5 text-[11px]">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] font-mono text-[#64748B]">
          <span className="text-[#15803D]">Verified: {verification.verifiedCount}</span>
          <span className="text-[#B45309]">Partial: {verification.partiallyVerifiedCount}</span>
          <span className="text-[#64748B]">Unverified: {verification.unverifiedCount}</span>
          <span className="text-[#B91C1C]">Contradicted: {verification.contradictedCount}</span>
        </div>
        {verification.records.length > 0 && (
          <ul className="space-y-1.5">
            {verification.records.slice(0, 12).map((rec) => {
              const meta = verificationStatusMeta(rec.status);
              return (
                <li
                  key={rec.id}
                  className={`rounded-md border px-2.5 py-1.5 space-y-0.5 ${meta.borderClass}`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="font-mono text-[#0F172A]">
                      [{rec.category}] {rec.description}
                    </span>
                    <span className={`font-mono font-medium shrink-0 ${meta.textClass}`}>
                      {meta.label}
                    </span>
                  </div>
                  <p className="text-[#475569]">{rec.explanation}</p>
                  <p className="text-[10px] font-mono text-[#64748B]">
                    Source{rec.toolName ? ` (${rec.toolName})` : ''}: {rec.evidence}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-[10px] text-[#64748B]">{verification.limitationNote}</p>
      </div>
    </details>
  );
}

function AgentPlanPanel({ plan }: { plan: AgentPlan }) {
  const statusColor =
    plan.status === 'failed'
      ? 'text-[#B91C1C]'
      : plan.status === 'limit_reached' || plan.status === 'completed_with_errors'
        ? 'text-[#B45309]'
        : plan.status === 'completed'
          ? 'text-[#15803D]'
          : 'text-[#1D4ED8]';

  return (
    <div className="rounded-lg border border-[#E2E8F0] bg-white p-3.5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#F1F5F9] pb-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-xs font-semibold text-[#0F172A]">Agent Plan</span>
            <span className="text-[#CBD5E1]" aria-hidden="true">·</span>
            <span className={`text-xs font-medium ${statusColor}`}>
              {formatPlanStatusLabel(plan.status)}
            </span>
          </div>
          <p className="text-xs text-[#334155] mt-1">{plan.objective}</p>
        </div>
        <span className="text-[11px] font-mono text-[#94A3B8] shrink-0 tabular-nums">
          {plan.planId}
        </span>
      </div>

      {plan.warnings.length > 0 && (
        <div className="rounded-md border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-[11px] text-[#92400E] space-y-1">
          {plan.warnings.map((w, idx) => (
            <p key={idx} className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}

      {plan.currentDecision && (
        <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-[11px] text-[#334155] space-y-0.5">
          <p className="font-medium text-[#0F172A]">
            Current decision:{' '}
            <span className="font-mono text-[#1D4ED8] uppercase">
              {plan.currentDecision.action}
            </span>
            {plan.currentDecision.toolName ? (
              <span className="font-mono text-[#334155]"> → {plan.currentDecision.toolName}</span>
            ) : null}
            {plan.currentDecision.adaptive ? (
              <span className="text-[#1D4ED8]"> (adaptive)</span>
            ) : null}
          </p>
          <p className="text-[#475569]">{plan.currentDecision.reason}</p>
        </div>
      )}

      <ol className="divide-y divide-[#F1F5F9]">
        {plan.steps.map((step) => {
          const meta = STEP_STATUS_META[step.status];
          return (
            <li key={step.id} className="py-2 first:pt-0 last:pb-0 flex items-start gap-2.5 text-xs">
              <StepStatusIcon status={step.status} />
              <div className="flex-1 min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                  <p className="text-[#0F172A] font-medium">
                    <span className="font-mono text-[#64748B] mr-1.5 tabular-nums">{step.order}.</span>
                    {step.description}
                  </p>
                  <span className={`font-mono text-[11px] shrink-0 ${meta.colorClass}`}>
                    {meta.label}
                  </span>
                </div>
                <p className="text-[11px] text-[#64748B]">
                  <span className="font-mono text-[#334155]">{step.toolName}</span>
                  <span className="mx-1.5 text-[#CBD5E1]" aria-hidden="true">·</span>
                  <span>{step.reason}</span>
                  {step.adaptive && (
                    <>
                      <span className="mx-1.5 text-[#CBD5E1]" aria-hidden="true">·</span>
                      <span className="text-[#1D4ED8]">adapted</span>
                    </>
                  )}
                </p>
                {step.targetColumns && step.targetColumns.length > 0 && (
                  <p className="text-[11px] font-mono text-[#64748B]">
                    Columns: {step.targetColumns.join(', ')}
                  </p>
                )}
                {(step.outcomeSummary || step.skipReason) && (
                  <p
                    className={`text-[11px] ${
                      step.status === 'failed' ? 'text-[#B91C1C]' : 'text-[#475569]'
                    }`}
                  >
                    {step.status === 'skipped' && step.skipReason
                      ? `Skipped: ${step.skipReason}`
                      : step.outcomeSummary}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {plan.decisionHistory && plan.decisionHistory.length > 1 && (
        <details className="pt-2 border-t border-[#F1F5F9]">
          <summary className="text-[11px] font-mono text-[#64748B] cursor-pointer hover:text-[#0F172A]">
            Orchestration decisions ({plan.decisionHistory.length})
          </summary>
          <ul className="mt-2 space-y-1.5 text-[11px] text-[#475569]">
            {plan.decisionHistory.map((dec, idx) => (
              <li key={idx} className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                <span className="font-mono text-[#94A3B8] tabular-nums">
                  R{dec.round ?? idx + 1}
                </span>
                <span className="font-mono font-medium text-[#0F172A]">{dec.action}</span>
                {dec.toolName && (
                  <span className="font-mono text-[#1D4ED8]">{dec.toolName}</span>
                )}
                {dec.adaptive && <span className="text-[#1D4ED8]">(adapted)</span>}
                <span className="text-[#CBD5E1]" aria-hidden="true">·</span>
                <span>{dec.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {plan.reflections && plan.reflections.length > 0 && (
        <details
          open={plan.reflections.some(
            (r) => r.severity !== 'info' || Boolean(r.recoveryAction),
          )}
          className="pt-2 border-t border-[#F1F5F9]"
        >
          <summary className="text-[11px] font-mono text-[#64748B] cursor-pointer hover:text-[#0F172A]">
            Self-reflection &amp; recovery ({plan.reflections.length}
            {plan.recoveryDecisionsUsed
              ? ` · ${plan.recoveryDecisionsUsed} recovery action${plan.recoveryDecisionsUsed === 1 ? '' : 's'}`
              : ''}
            )
          </summary>
          <ul className="mt-2 space-y-1.5 text-[11px]">
            {plan.reflections.map((ref) => {
              const sevColor =
                ref.severity === 'error'
                  ? 'text-[#B91C1C]'
                  : ref.severity === 'warning'
                    ? 'text-[#B45309]'
                    : 'text-[#15803D]';
              const outcomeColor =
                ref.recoveryOutcome === 'succeeded'
                  ? 'text-[#15803D]'
                  : ref.recoveryOutcome === 'failed'
                    ? 'text-[#B91C1C]'
                    : 'text-[#64748B]';
              return (
                <li
                  key={ref.id}
                  className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 py-1.5 space-y-0.5 text-[#334155]"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="font-mono text-[#0F172A]">
                      R{ref.round} · {ref.toolName}
                    </span>
                    <span className={`font-mono ${sevColor}`}>
                      {ref.category.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <p className="text-[#475569]">{ref.explanation}</p>
                  {ref.recoveryAction && (
                    <p className="text-[#334155]">
                      Recovery:{' '}
                      <span className="font-mono font-medium text-[#1D4ED8]">
                        {ref.recoveryAction.replace(/_/g, ' ')}
                      </span>
                      {ref.recoveryOutcome ? (
                        <span className={`font-mono ml-1.5 ${outcomeColor}`}>
                          ({ref.recoveryOutcome})
                        </span>
                      ) : null}
                      {ref.recoveryReason ? (
                        <span className="text-[#64748B]"> — {ref.recoveryReason}</span>
                      ) : null}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          {plan.status === 'limit_reached' && (
            <p className="mt-1.5 text-[11px] text-[#B45309]">
              Execution stopped because an execution, retry, or tool-call limit was reached.
            </p>
          )}
        </details>
      )}

      {plan.verification && <ResultVerificationSection verification={plan.verification} />}

      {plan.finalOutcome && (
        <div className="pt-2 border-t border-[#F1F5F9] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#475569]">
          <span>{plan.finalOutcome}</span>
          {plan.executionRounds !== undefined && plan.maxRounds !== undefined && (
            <span className="font-mono tabular-nums text-[#94A3B8]">
              {plan.executionRounds}/{plan.maxRounds} rounds
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function InlineChatChartCard({ chart }: { chart: InlineChatChart }) {
  return (
    <div className="mt-3 pt-3 border-t border-[#E2E8F0] space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-xs font-semibold text-[#0F172A]">{chart.title}</p>
        <p className="text-[11px] text-[#64748B]">{chart.caption}</p>
      </div>
      <div className="h-[210px] w-full bg-white border border-[#E2E8F0] rounded-lg p-3">
        <ResponsiveContainer width="100%" height="100%">
          {chart.chartType === 'scatter' ? (
            <ScatterChart margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
              <XAxis
                type="number"
                dataKey="x"
                name={chart.xLabel}
                tick={{ fontSize: 11, fill: '#64748B' }}
              />
              <YAxis
                type="number"
                dataKey="y"
                name={chart.yLabel}
                tick={{ fontSize: 11, fill: '#64748B' }}
              />
              <Tooltip
                cursor={{ strokeDasharray: '3 3' }}
                contentStyle={{
                  backgroundColor: '#FFFFFF',
                  borderColor: '#E2E8F0',
                  borderRadius: '8px',
                  fontSize: '12px',
                }}
              />
              <Scatter data={chart.data} fill="#1D4ED8" fillOpacity={0.75} />
            </ScatterChart>
          ) : (
            <BarChart data={chart.data} margin={{ top: 8, right: 12, left: 0, bottom: 16 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 10, fill: '#64748B' }}
                interval={0}
                angle={chart.data.length > 5 ? -20 : 0}
                textAnchor={chart.data.length > 5 ? 'end' : 'middle'}
              />
              <YAxis tick={{ fontSize: 11, fill: '#64748B' }} />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#FFFFFF',
                  borderColor: '#E2E8F0',
                  borderRadius: '8px',
                  fontSize: '12px',
                }}
              />
              <Bar
                dataKey="count"
                name={chart.yLabel}
                fill={chart.chartType === 'missingness' ? '#64748B' : '#1D4ED8'}
                radius={[4, 4, 0, 0]}
              />
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  );
}

export function AskView({
  datasetName,
  profile,
  pipeline,
  duckDbReady,
  messages,
  activePlan,
  isAsking,
  onAskQuestion,
  onCiteColumn,
  onOpenModels,
}: AskViewProps) {
  const [input, setInput] = useState('');
  const [showSqlConsole, setShowSqlConsole] = useState(false);
  const [customSql, setCustomSql] = useState('SELECT * FROM active_dataset LIMIT 10');
  const [sqlRunning, setSqlRunning] = useState(false);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [sqlResult, setSqlResult] = useState<DuckDbQueryResult | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isAsking]);

  const starterQuestions = useMemo(() => {
    const questions: string[] = [
      'Inspect this dataset and explain its data quality issues in simple English.',
    ];
    const topCorr = profile.topCorrelations[0];
    if (topCorr) {
      questions.push(`Plot ${topCorr.x} vs ${topCorr.y} and explain their relationship.`);
    } else if (profile.numericColumns[0]) {
      questions.push(`Show the distribution of ${profile.numericColumns[0]} and summarize key stats.`);
    }
    questions.push('Suggest a safe cleaning plan without changing my raw file.');
    const targetCol = profile.numericColumns[profile.numericColumns.length - 1] ?? profile.columns[0]?.name;
    if (targetCol && profile.numericColumns.length >= 2) {
      questions.push(`Train a model to predict ${targetCol} and explain how accurate it is.`);
    } else if (pipeline?.suggestedQuestions?.[0]) {
      questions.push(pipeline.suggestedQuestions[0]);
    }
    return questions.slice(0, 4);
  }, [pipeline, profile]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isAsking) return;
    setInput('');
    onAskQuestion(trimmed);
  };

  const handleRunDirectSql = async () => {
    if (!duckDbReady || sqlRunning) return;
    setSqlRunning(true);
    setSqlError(null);
    try {
      const res = await duckDbClient.runQaQuery({ sql: customSql, maxRows: 200 });
      setSqlResult(res);
    } catch (err) {
      setSqlResult(null);
      setSqlError(err instanceof Error ? err.message : 'Query failed.');
    } finally {
      setSqlRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Main Conversation Column */}
        <div className="lg:col-span-8 bg-white border border-[#E2E8F0] rounded-xl flex flex-col min-h-[540px] max-h-[720px] overflow-hidden">
          <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[#0F172A]">AI Data Science Assistant</h2>
              <p className="text-xs text-[#64748B] mt-0.5">
                Agent chooses tools to profile, audit quality, suggest cleaning, plot charts, or train ML models on <span className="font-mono text-[#334155]">{datasetName}</span>.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSqlConsole((v) => !v)}
              className="px-3 py-1.5 rounded-lg border border-[#CBD5E1] text-xs font-medium text-[#334155] hover:bg-[#F8FAFC] whitespace-nowrap cursor-pointer"
            >
              {showSqlConsole ? 'Hide SQL Console' : 'SQL Console'}
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-5 space-y-5">
            {messages.length === 0 ? (
              <div className="py-6 space-y-5">
                <p className="text-sm text-[#475569]">
                  Ask in plain English to inspect your dataset, check missing values or duplicates, create charts, propose safe cleaning SQL, or train a prediction model. Every metric comes from real calculations on your uploaded file.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {starterQuestions.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => onAskQuestion(q)}
                      className="text-left p-3.5 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] hover:border-[#94A3B8] hover:bg-white text-sm text-[#0F172A] transition-colors cursor-pointer"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={msg.role === 'user' ? 'flex justify-end' : 'flex justify-start'}
                >
                  {msg.role === 'user' ? (
                    <div className="max-w-[82%] rounded-xl bg-[#0F172A] text-white px-4 py-2.5 text-sm leading-relaxed">
                      {msg.content}
                    </div>
                  ) : msg.error ? (
                    <div className="w-full rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B] flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                      <span>{msg.content}</span>
                    </div>
                  ) : (
                    <div className="w-full space-y-3 border border-[#E2E8F0] bg-[#F8FAFC]/60 rounded-xl p-4">
                      {msg.plan && msg.plan.needsPlan && <AgentPlanPanel plan={msg.plan} />}
                      {(!msg.plan || !msg.plan.needsPlan) && msg.verification && msg.toolTraces && msg.toolTraces.length > 0 && (
                        <div className="rounded-lg border border-[#E2E8F0] bg-white px-3.5 py-2.5">
                          <ResultVerificationSection verification={msg.verification} />
                        </div>
                      )}

                      <p className="text-sm leading-[1.65] text-[#0F172A] whitespace-pre-wrap">
                        {msg.content}
                      </p>

                      {msg.toolTraces && msg.toolTraces.length > 0 && (
                        <details className="pt-2.5 border-t border-[#E2E8F0]">
                          <summary className="text-xs font-mono text-[#475569] cursor-pointer hover:text-[#0F172A]">
                            Tools used ({msg.toolTraces.length}): {msg.toolTraces.map((t) => t.toolName).join(' · ')}
                          </summary>
                          <ul className="mt-2 space-y-1.5 text-xs text-[#334155]">
                            {msg.toolTraces.map((trace) => (
                              <li
                                key={trace.id}
                                className="flex flex-wrap items-baseline justify-between gap-2 bg-white border border-[#E2E8F0] rounded-lg px-3 py-2"
                              >
                                <span className="font-mono font-medium text-[#0F172A]">
                                  {trace.toolName}
                                  <span className="font-normal text-[#64748B]"> ({trace.argsSummary})</span>
                                </span>
                                <span className="text-[#475569]">{trace.outcomeSummary}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}

                      {msg.inlineChart && <InlineChatChartCard chart={msg.inlineChart} />}

                      {msg.inlineMl && (
                        <div className="mt-3 p-3.5 rounded-lg bg-white border border-[#CBD5E1] flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-0.5 min-w-0">
                            <p className="text-xs font-semibold text-[#0F172A]">
                              {msg.inlineMl.modelLabel} · target <span className="font-mono">{msg.inlineMl.targetColumn}</span>
                            </p>
                            <p className="text-xs text-[#475569] font-mono tabular-nums">
                              {msg.inlineMl.task} · {msg.inlineMl.primaryMetricLabel}: <span className="text-[#1D4ED8] font-semibold">{msg.inlineMl.primaryMetricValue}</span>
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={onOpenModels}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#EFF6FF] text-[#1D4ED8] text-xs font-medium hover:bg-[#DBEAFE] transition-colors whitespace-nowrap cursor-pointer"
                          >
                            Open in Models
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}

                      {msg.sqlExecuted && (
                        <details className="pt-2 border-t border-[#E2E8F0]">
                          <summary className="text-xs font-mono text-[#475569] cursor-pointer hover:text-[#0F172A]">
                            Executed local DuckDB SQL ({msg.queryRowCount ?? 0} rows · {msg.queryExecutionMs ?? 0} ms{msg.queryTruncated ? ' · capped' : ''})
                          </summary>
                          <pre className="mt-2 bg-[#0F172A] text-[#E2E8F0] font-mono text-[11px] leading-relaxed p-3 rounded-lg overflow-x-auto">
                            <code>{msg.sqlExecuted}</code>
                          </pre>
                        </details>
                      )}

                      {msg.citations && msg.citations.length > 0 && (
                        <div className="pt-2.5 border-t border-[#E2E8F0]">
                          <p className="text-xs font-medium text-[#64748B] mb-2">
                            Cited Columns &amp; Metrics
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {msg.citations.map((cit, idx) => (
                              <button
                                key={`${cit.column}_${cit.metric}_${idx}`}
                                type="button"
                                onClick={() => onCiteColumn(cit.column)}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white border border-[#E2E8F0] hover:border-[#1D4ED8] text-xs font-mono text-[#0F172A] transition-colors cursor-pointer"
                              >
                                <span className="font-semibold text-[#1D4ED8]">{cit.column}</span>
                                <span className="text-[#64748B]">{cit.metric}:</span>
                                <span className="tabular-nums">{cit.value}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {msg.caveats && msg.caveats.length > 0 && (
                        <div className="pt-2 text-xs text-[#64748B] space-y-1">
                          {msg.caveats.map((cav, idx) => (
                            <p key={idx}>Note: {cav}</p>
                          ))}
                        </div>
                      )}

                      {msg.followUpQuestions && msg.followUpQuestions.length > 0 && (
                        <div className="pt-2 flex flex-wrap gap-2">
                          {msg.followUpQuestions.slice(0, 3).map((fq, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => onAskQuestion(fq)}
                              className="text-xs text-[#1D4ED8] hover:underline cursor-pointer"
                            >
                              {fq} →
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}

            {isAsking && (
              <div className="space-y-3">
                {activePlan && activePlan.needsPlan && <AgentPlanPanel plan={activePlan} />}
                <div className="flex items-center gap-2 text-sm text-[#64748B]">
                  <Loader2 className="w-4 h-4 animate-spin text-[#1D4ED8]" />
                  {activePlan && activePlan.needsPlan
                    ? 'Executing planned steps locally and verifying outcomes…'
                    : 'Agent is selecting tools, running local calculations, and explaining results…'}
                </div>
              </div>
            )}
            <div ref={endRef} />
          </div>

          <form onSubmit={handleSubmit} className="p-4 border-t border-[#E2E8F0] bg-white">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={isAsking}
                placeholder="Ask the agent to inspect, plot, suggest cleaning, or predict a column..."
                className="flex-1 px-3.5 py-2.5 text-sm bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/20 focus:border-[#1D4ED8]"
              />
              <button
                type="submit"
                disabled={!input.trim() || isAsking}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#1D4ED8] text-white text-sm font-medium hover:bg-[#1E40AF] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Send className="w-4 h-4" />
                Ask
              </button>
            </div>
          </form>
        </div>

        {/* Grounding Reference Rail */}
        <aside className="lg:col-span-4 bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-[#0F172A] mb-1">Active Context</h3>
            <p className="text-xs text-[#64748B]">
              Deterministic metrics and local DuckDB-Wasm query guardrails (read-only <span className="font-mono">SELECT</span>/<span className="font-mono">WITH</span>, row cap 200).
            </p>
          </div>

          <dl className="divide-y divide-[#F1F5F9] text-xs font-mono tabular-nums">
            <div className="py-2 flex justify-between gap-2">
              <dt className="text-[#64748B] font-sans">Rows</dt>
              <dd className="text-[#0F172A]">{profile.rowCount.toLocaleString()}</dd>
            </div>
            <div className="py-2 flex justify-between gap-2">
              <dt className="text-[#64748B] font-sans">Columns</dt>
              <dd className="text-[#0F172A]">{profile.columnCount}</dd>
            </div>
            <div className="py-2 flex justify-between gap-2">
              <dt className="text-[#64748B] font-sans">Missing Cells</dt>
              <dd className="text-[#0F172A]">{profile.missingPercent.toFixed(2)}%</dd>
            </div>
            <div className="py-2 flex justify-between gap-2">
              <dt className="text-[#64748B] font-sans">Duplicates</dt>
              <dd className="text-[#0F172A]">{profile.duplicateRowCount}</dd>
            </div>
            {profile.topCorrelations[0] && (
              <div className="py-2 flex justify-between gap-2">
                <dt className="text-[#64748B] font-sans">Strongest r</dt>
                <dd className="text-[#1D4ED8] text-right">
                  {profile.topCorrelations[0].r.toFixed(3)} ({profile.topCorrelations[0].x} / {profile.topCorrelations[0].y})
                </dd>
              </div>
            )}
          </dl>

          {profile.numericColumns.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-[#0F172A] mb-2">Numeric Columns</h4>
              <div className="space-y-1.5 max-h-[260px] overflow-y-auto">
                {profile.columns
                  .filter((c) => c.numericStats)
                  .map((col) => (
                    <button
                      key={col.name}
                      type="button"
                      onClick={() => onCiteColumn(col.name)}
                      className="w-full text-left flex items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-[#F8FAFC] text-xs font-mono cursor-pointer"
                    >
                      <span className="text-[#0F172A] truncate">{col.name}</span>
                      <span className="text-[#64748B] tabular-nums whitespace-nowrap">
                        μ {formatNumber(col.numericStats!.mean)}
                      </span>
                    </button>
                  ))}
              </div>
            </div>
          )}
        </aside>
      </div>

      {/* Optional Direct Read-Only SQL Console */}
      {showSqlConsole && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-[#0F172A]">Read-Only DuckDB SQL Console</h3>
              <p className="text-xs text-[#64748B] mt-0.5">
                Validates via <span className="font-mono">sqlGuard.ts</span> before running in the worker. Blocks multi-statement scripts, mutations, <span className="font-mono">ATTACH</span>, <span className="font-mono">COPY TO</span>, <span className="font-mono">PRAGMA</span>, and external reads.
              </p>
            </div>
            <button
              type="button"
              disabled={!duckDbReady || sqlRunning}
              onClick={handleRunDirectSql}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0F172A] text-white text-xs font-medium hover:bg-[#1E293B] disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {sqlRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              Run Query
            </button>
          </div>

          <textarea
            value={customSql}
            onChange={(e) => setCustomSql(e.target.value)}
            rows={4}
            spellCheck={false}
            className="w-full bg-[#0F172A] text-[#E2E8F0] font-mono text-xs leading-relaxed p-3 rounded-lg border border-[#334155] focus:outline-none focus:border-[#3B82F6]"
          />

          {sqlError && (
            <div role="alert" className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#991B1B]">
              {sqlError}
            </div>
          )}

          {sqlResult && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-[#64748B]">
                <span>
                  {sqlResult.rowCount} rows · {sqlResult.executionMs} ms · limit {sqlResult.appliedRowLimit}
                </span>
                {sqlResult.warnings.length > 0 && (
                  <span className="text-[#B45309]">{sqlResult.warnings.join(' · ')}</span>
                )}
              </div>
              <div className="overflow-x-auto border border-[#E2E8F0] rounded-lg max-h-[260px]">
                <table className="w-full text-left border-collapse font-mono text-xs tabular-nums">
                  <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] sticky top-0 text-[#475569]">
                    <tr>
                      {sqlResult.columns.map((col) => (
                        <th key={col} className="py-2 px-3 whitespace-nowrap">
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {sqlResult.rows.map((row, idx) => (
                      <tr key={idx}>
                        {sqlResult.columns.map((col) => (
                          <td
                            key={col}
                            className={`py-1.5 px-3 whitespace-nowrap max-w-[200px] truncate ${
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
      )}
    </div>
  );
}
