import React from 'react';
import { Trash2, FileText, BookmarkPlus, LogIn, LogOut, Loader2, AlertCircle } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { SavedRunRecord } from '../types';

interface HistoryViewProps {
  user: User | null;
  authReady: boolean;
  runs: SavedRunRecord[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  canSaveCurrent: boolean;
  currentDatasetName: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onSaveCurrentRun: () => void;
  onOpenReport: (run: SavedRunRecord) => void;
  onDeleteRun: (runId: string) => void;
}

export function HistoryView({
  user,
  authReady,
  runs,
  loading,
  saving,
  error,
  canSaveCurrent,
  currentDatasetName,
  onSignIn,
  onSignOut,
  onSaveCurrentRun,
  onOpenReport,
  onDeleteRun,
}: HistoryViewProps) {
  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#E2E8F0] rounded-xl p-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-[#0F172A]">Saved Run History</h2>
          <p className="text-sm text-[#64748B] mt-0.5">
            Stores immutable analysis summaries and Markdown reports in cloud storage. Raw CSV uploads are never stored.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {!authReady ? (
            <Loader2 className="w-4 h-4 animate-spin text-[#64748B]" />
          ) : user ? (
            <>
              <span className="text-xs text-[#475569]">{user.email ?? user.displayName}</span>
              {canSaveCurrent && (
                <button
                  type="button"
                  onClick={onSaveCurrentRun}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1D4ED8] text-white text-sm font-medium hover:bg-[#1E40AF] disabled:opacity-60 transition-colors whitespace-nowrap cursor-pointer"
                >
                  {saving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <BookmarkPlus className="w-4 h-4" />
                  )}
                  Save {currentDatasetName ? 'Run' : 'Current'}
                </button>
              )}
              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#CBD5E1] text-sm font-medium text-[#334155] hover:bg-[#F8FAFC] transition-colors whitespace-nowrap cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                Sign out
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onSignIn}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#0F172A] text-white text-sm font-medium hover:bg-[#1E293B] transition-colors whitespace-nowrap cursor-pointer"
            >
              <LogIn className="w-4 h-4" />
              Sign in with Google
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B] flex items-start gap-2.5"
        >
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!user ? (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-10 text-center">
          <h3 className="text-base font-semibold text-[#0F172A] mb-1.5">
            Sign in only when you want saved run history
          </h3>
          <p className="text-sm text-[#64748B] max-w-[48ch] mx-auto mb-5">
            Upload, schema preview, charts, agentic audits, grounded Q&amp;A, and Markdown downloads work without signing in. Connect your Google account to save past analysis snapshots privately.
          </p>
          <button
            type="button"
            onClick={onSignIn}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#1D4ED8] text-white text-sm font-medium hover:bg-[#1E40AF] transition-colors cursor-pointer"
          >
            <LogIn className="w-4 h-4" />
            Continue with Google
          </button>
        </div>
      ) : loading ? (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-6 space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-14 rounded-lg bg-[#F1F5F9] animate-pulse" />
          ))}
        </div>
      ) : runs.length === 0 ? (
        <div className="bg-white border border-[#E2E8F0] rounded-xl p-10 text-center">
          <h3 className="text-base font-semibold text-[#0F172A] mb-1.5">No saved runs yet</h3>
          <p className="text-sm text-[#64748B] max-w-[44ch] mx-auto">
            {canSaveCurrent
              ? 'Click "Save Run" above to archive your current dataset summary and Markdown report.'
              : 'Upload a CSV dataset and run the analysis pipeline, then return here to save the snapshot.'}
          </p>
        </div>
      ) : (
        <div className="bg-white border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] overflow-hidden">
          {runs.map((run) => (
            <div
              key={run.id}
              className="px-6 py-4 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-[#F8FAFC] transition-colors"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                  <span className="font-mono text-sm font-semibold text-[#0F172A] truncate">
                    {run.datasetName}
                  </span>
                  <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                  <span className="font-mono text-xs text-[#64748B] tabular-nums">
                    {run.rowCount.toLocaleString()} × {run.columnCount}
                  </span>
                  <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                  <span className="font-mono text-xs text-[#64748B] tabular-nums">
                    {run.missingPercent.toFixed(1)}% missing
                  </span>
                  <span aria-hidden="true" className="text-[#CBD5E1]">·</span>
                  <span className="text-xs text-[#64748B]">
                    {new Date(run.createdAt).toLocaleString()}
                  </span>
                </div>
                <p className="text-sm text-[#475569] line-clamp-2">
                  {run.executiveSummary || run.qualityVerdict}
                </p>
                <div className="flex flex-wrap items-center gap-x-3 text-xs text-[#64748B] font-mono">
                  <span>{run.duplicateRowCount} duplicates</span>
                  <span aria-hidden="true">·</span>
                  <span>{run.outlierColumnsCount} outlier cols</span>
                  <span aria-hidden="true">·</span>
                  <span>{run.acceptedCleaningSqlSteps.length} SQL steps</span>
                  {run.topCorrelationLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>top r: {run.topCorrelationLabel}</span>
                    </>
                  )}
                </div>
                {run.acceptedCleaningSqlSteps.length > 0 && (
                  <details className="pt-1">
                    <summary className="text-xs font-mono text-[#1D4ED8] cursor-pointer hover:underline">
                      View accepted cleaning SQL ({run.acceptedCleaningSqlSteps.length})
                    </summary>
                    <div className="mt-2 space-y-1.5">
                      {run.acceptedCleaningSqlSteps.map((sql, i) => (
                        <pre
                          key={i}
                          className="bg-[#0F172A] text-[#E2E8F0] font-mono text-[11px] leading-relaxed p-2.5 rounded-lg overflow-x-auto"
                        >
                          <code>{sql}</code>
                        </pre>
                      ))}
                    </div>
                  </details>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onOpenReport(run)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD5E1] bg-white text-xs font-medium text-[#0F172A] hover:bg-[#F1F5F9] transition-colors whitespace-nowrap cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  View Report
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteRun(run.id)}
                  aria-label={`Delete saved run for ${run.datasetName}`}
                  className="p-2 rounded-lg text-[#64748B] hover:text-[#B91C1C] hover:bg-[#FEF2F2] transition-colors cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
