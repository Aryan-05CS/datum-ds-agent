import React, { useMemo, useRef, useState, useEffect } from 'react';
import { Send, Loader2, AlertCircle } from 'lucide-react';
import type { AgentPipelineResult, DatasetProfile, QaMessage } from '../types';
import { formatNumber } from '../lib/analytics';

interface AskViewProps {
  datasetName: string;
  profile: DatasetProfile;
  pipeline: AgentPipelineResult | null;
  messages: QaMessage[];
  isAsking: boolean;
  onAskQuestion: (question: string) => void;
  onCiteColumn: (column: string) => void;
}

export function AskView({
  datasetName,
  profile,
  pipeline,
  messages,
  isAsking,
  onAskQuestion,
  onCiteColumn,
}: AskViewProps) {
  const [input, setInput] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isAsking]);

  const starterQuestions = useMemo(() => {
    if (pipeline?.suggestedQuestions && pipeline.suggestedQuestions.length > 0) {
      return pipeline.suggestedQuestions.slice(0, 4);
    }
    const questions: string[] = [];
    const topMissing = [...profile.columns]
      .filter((c) => c.missingCount > 0)
      .sort((a, b) => b.missingPercent - a.missingPercent)[0];
    if (topMissing) {
      questions.push(`How severe is missing data in ${topMissing.name} and how should we handle it?`);
    }
    const topCorr = profile.topCorrelations[0];
    if (topCorr) {
      questions.push(`Explain the correlation between ${topCorr.x} and ${topCorr.y}.`);
    }
    const topOutlier = [...profile.columns]
      .filter((c) => (c.outliers?.iqrOutlierCount ?? 0) > 0)
      .sort((a, b) => (b.outliers?.iqrOutlierCount ?? 0) - (a.outliers?.iqrOutlierCount ?? 0))[0];
    if (topOutlier) {
      questions.push(`What do the outliers in ${topOutlier.name} tell us about data integrity?`);
    }
    questions.push('Which columns are highest risk for downstream modeling or BI reporting?');
    return questions.slice(0, 4);
  }, [pipeline, profile]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isAsking) return;
    setInput('');
    onAskQuestion(trimmed);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Main Conversation Column */}
      <div className="lg:col-span-8 bg-white border border-[#E2E8F0] rounded-xl flex flex-col min-h-[540px] max-h-[720px] overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E2E8F0]">
          <h2 className="text-base font-semibold text-[#0F172A]">Grounded Q&amp;A</h2>
          <p className="text-xs text-[#64748B] mt-0.5">
            Answers cite exact columns and computed metrics from <span className="font-mono text-[#334155]">{datasetName}</span>. Click any citation to inspect its column in Schema.
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-5 space-y-5">
          {messages.length === 0 ? (
            <div className="py-6 space-y-5">
              <div>
                <p className="text-sm text-[#475569]">
                  Ask about missingness, correlations, outliers, distributions, or cleaning trade-offs. Every answer is grounded strictly in the computed profile.
                </p>
              </div>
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
                className={
                  msg.role === 'user'
                    ? 'flex justify-end'
                    : 'flex justify-start'
                }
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
                    <p className="text-sm leading-[1.65] text-[#0F172A] whitespace-pre-wrap">
                      {msg.content}
                    </p>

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
            <div className="flex items-center gap-2 text-sm text-[#64748B]">
              <Loader2 className="w-4 h-4 animate-spin text-[#1D4ED8]" />
              Checking dataset metrics and preparing cited response...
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
              placeholder="Ask a question about columns, missingness, outliers, or correlations..."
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
            Deterministic metrics passed directly to the Q&amp;A model.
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
  );
}
