import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { FileDown, Upload, Lock } from 'lucide-react';
import type {
  ActiveTab,
  AgentPipelineResult,
  QaMessage,
  RawDataset,
  SavedRunRecord,
} from './types';
import {
  buildAgentContextPayload,
  formatBytes,
  parseCsvText,
  profileDataset,
} from './lib/analytics';
import { buildMarkdownReport } from './lib/markdownReport';
import type { SampleDatasetSpec } from './lib/sampleDatasets';
import { auth, logOut, signInWithGoogle } from './lib/firebase';
import { deleteSavedRun, listSavedRuns, saveAnalysisRun } from './lib/runsStore';
import { UploadView } from './components/UploadView';
import { SchemaView } from './components/SchemaView';
import { PipelineView } from './components/PipelineView';
import { ChartsView } from './components/ChartsView';
import { AskView } from './components/AskView';
import { HistoryView } from './components/HistoryView';
import { ReportModal } from './components/ReportModal';

const NAV_TABS: Array<{ id: ActiveTab; label: string }> = [
  { id: 'schema', label: 'Schema' },
  { id: 'pipeline', label: 'Pipeline' },
  { id: 'charts', label: 'Charts' },
  { id: 'ask', label: 'Ask' },
  { id: 'history', label: 'History' },
];

export default function App() {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [dataset, setDataset] = useState<RawDataset | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('schema');
  const [highlightedColumn, setHighlightedColumn] = useState<string | null>(null);
  const [chartFocus, setChartFocus] = useState<{ x: string | null; y: string | null }>({
    x: null,
    y: null,
  });

  // Pipeline state
  const [pipeline, setPipeline] = useState<AgentPipelineResult | null>(null);
  const [isPipelineRunning, setIsPipelineRunning] = useState(false);
  const [activeStageIndex, setActiveStageIndex] = useState(0);
  const [pipelineError, setPipelineError] = useState<string | null>(null);
  const [acceptedProposalIds, setAcceptedProposalIds] = useState<Set<string>>(new Set());

  // Q&A state
  const [qaMessages, setQaMessages] = useState<QaMessage[]>([]);
  const [isAsking, setIsAsking] = useState(false);

  // Report modal state
  const [reportModal, setReportModal] = useState<{
    title: string;
    filename: string;
    markdown: string;
  } | null>(null);

  // Auth & Firestore run history state
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [savedRuns, setSavedRuns] = useState<SavedRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsSaving, setRunsSaving] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
      if (!u) {
        setSavedRuns([]);
        setRunsError(null);
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!authReady || !user) return;
    let cancelled = false;
    setRunsLoading(true);
    setRunsError(null);
    listSavedRuns(user.uid)
      .then((items) => {
        if (!cancelled) setSavedRuns(items);
      })
      .catch((err) => {
        if (!cancelled) {
          setRunsError(err instanceof Error ? err.message : 'Unable to load saved run history.');
        }
      })
      .finally(() => {
        if (!cancelled) setRunsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authReady, user]);

  const profile = useMemo(
    () => (dataset ? profileDataset(dataset) : null),
    [dataset],
  );

  const loadRawDataset = useCallback((parsed: RawDataset) => {
    if (parsed.columns.length === 0 || parsed.rows.length === 0) {
      setParseError('The file appears empty or missing a header row.');
      return;
    }
    setParseError(null);
    setDataset(parsed);
    setPipeline(null);
    setPipelineError(null);
    setAcceptedProposalIds(new Set());
    setQaMessages([]);
    setHighlightedColumn(null);
    setChartFocus({ x: null, y: null });
    setActiveTab('schema');
  }, []);

  const handleFileSelected = useCallback(
    (file: File) => {
      if (file.size > 20 * 1024 * 1024) {
        setParseError('Please upload a CSV/TSV file smaller than 20 MB.');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const text = typeof reader.result === 'string' ? reader.result : '';
          const parsed = parseCsvText(text, {
            name: file.name,
            sizeBytes: file.size,
            sourceKind: 'upload',
          });
          loadRawDataset(parsed);
        } catch (err) {
          setParseError(
            err instanceof Error ? `Could not parse CSV: ${err.message}` : 'Could not parse CSV file.',
          );
        }
      };
      reader.onerror = () => setParseError('Failed to read the selected file.');
      reader.readAsText(file);
    },
    [loadRawDataset],
  );

  const handleLoadSample = useCallback(
    (sample: SampleDatasetSpec) => {
      const parsed = parseCsvText(sample.csv, {
        name: sample.filename,
        sizeBytes: new Blob([sample.csv]).size,
        sourceKind: 'sample',
      });
      loadRawDataset(parsed);
    },
    [loadRawDataset],
  );

  const handleRunPipeline = useCallback(async () => {
    if (!dataset || !profile || isPipelineRunning) return;
    setIsPipelineRunning(true);
    setPipelineError(null);
    setActiveStageIndex(0);

    const stageTimer = window.setInterval(() => {
      setActiveStageIndex((prev) => (prev < 3 ? prev + 1 : prev));
    }, 1100);

    try {
      const context = buildAgentContextPayload(dataset, profile);
      const res = await fetch('/api/agent/pipeline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Pipeline request failed (${res.status}).`);
      }
      const result = data as AgentPipelineResult;
      setPipeline(result);
      const defaultAccepted = new Set(
        result.cleaningProposals.filter((p) => p.accepted).map((p) => p.id),
      );
      setAcceptedProposalIds(defaultAccepted);
    } catch (err) {
      setPipelineError(err instanceof Error ? err.message : 'Agent pipeline failed.');
    } finally {
      window.clearInterval(stageTimer);
      setIsPipelineRunning(false);
    }
  }, [dataset, profile, isPipelineRunning]);

  const handleToggleProposal = useCallback((id: string) => {
    setAcceptedProposalIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const handleAskQuestion = useCallback(
    async (question: string) => {
      if (!dataset || !profile || isAsking) return;
      const userMsg: QaMessage = {
        id: `msg_${Date.now()}_u`,
        role: 'user',
        content: question,
        createdAt: new Date().toISOString(),
      };
      setQaMessages((prev) => [...prev, userMsg]);
      setIsAsking(true);

      try {
        const context = buildAgentContextPayload(dataset, profile);
        const history = qaMessages
          .filter((m) => !m.error)
          .slice(-6)
          .map((m) => ({ role: m.role, content: m.content }));

        const res = await fetch('/api/agent/qa', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question, context, history }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || `Q&A request failed (${res.status}).`);
        }
        const assistantMsg: QaMessage = {
          id: `msg_${Date.now()}_a`,
          role: 'assistant',
          content: data.answer,
          citations: Array.isArray(data.citations) ? data.citations : [],
          caveats: Array.isArray(data.caveats) ? data.caveats : [],
          followUpQuestions: Array.isArray(data.followUpQuestions)
            ? data.followUpQuestions
            : [],
          createdAt: new Date().toISOString(),
        };
        setQaMessages((prev) => [...prev, assistantMsg]);
      } catch (err) {
        setQaMessages((prev) => [
          ...prev,
          {
            id: `msg_${Date.now()}_err`,
            role: 'assistant',
            content: err instanceof Error ? err.message : 'Unable to answer right now.',
            error: true,
            createdAt: new Date().toISOString(),
          },
        ]);
      } finally {
        setIsAsking(false);
      }
    },
    [dataset, profile, isAsking, qaMessages],
  );

  const handleOpenCurrentReport = useCallback(() => {
    if (!dataset || !profile) return;
    const markdown = buildMarkdownReport({
      dataset,
      profile,
      pipeline,
      acceptedProposalIds,
      qaMessages,
    });
    setReportModal({
      title: 'Analysis Report',
      filename: dataset.name,
      markdown,
    });
  }, [dataset, profile, pipeline, acceptedProposalIds, qaMessages]);

  const handleJumpToColumn = useCallback((col: string) => {
    setHighlightedColumn(col);
    setActiveTab('schema');
  }, []);

  const handleJumpToChart = useCallback((xCol: string, yCol?: string) => {
    setChartFocus({ x: xCol, y: yCol ?? null });
    setActiveTab('charts');
  }, []);

  const handleSignIn = useCallback(async () => {
    setRunsError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : 'Google sign-in failed.');
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    setRunsError(null);
    try {
      await logOut();
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : 'Sign-out failed.');
    }
  }, []);

  const handleSaveCurrentRun = useCallback(async () => {
    if (!user || !dataset || !profile) return;
    setRunsSaving(true);
    setRunsError(null);
    try {
      const markdown = buildMarkdownReport({
        dataset,
        profile,
        pipeline,
        acceptedProposalIds,
        qaMessages,
      });
      const topCorr = profile.topCorrelations[0];
      const outlierColumnsCount = profile.columns.filter(
        (c) => (c.outliers?.iqrOutlierCount ?? 0) > 0,
      ).length;
      const saved = await saveAnalysisRun({
        datasetName: dataset.name,
        rowCount: profile.rowCount,
        columnCount: profile.columnCount,
        missingPercent: profile.missingPercent,
        duplicateRowCount: profile.duplicateRowCount,
        outlierColumnsCount,
        acceptedProposalsCount: pipeline
          ? pipeline.cleaningProposals.filter((p) => acceptedProposalIds.has(p.id)).length
          : 0,
        executiveSummary:
          pipeline?.executiveSummary ??
          `Deterministic profile of ${dataset.name} (${profile.rowCount} rows × ${profile.columnCount} columns).`,
        qualityVerdict:
          pipeline?.qualityVerdict ??
          `${profile.missingPercent.toFixed(1)}% missing cells, ${profile.duplicateRowCount} duplicate rows, ${outlierColumnsCount} columns with outliers.`,
        topCorrelationLabel: topCorr
          ? `${topCorr.x} vs ${topCorr.y} (${topCorr.r.toFixed(3)})`
          : '',
        markdownReport: markdown,
      });
      setSavedRuns((prev) => [saved, ...prev]);
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : 'Failed to save run snapshot.');
    } finally {
      setRunsSaving(false);
    }
  }, [user, dataset, profile, pipeline, acceptedProposalIds, qaMessages]);

  const handleDeleteRun = useCallback(
    async (runId: string) => {
      if (!user) return;
      setRunsError(null);
      try {
        await deleteSavedRun(user.uid, runId);
        setSavedRuns((prev) => prev.filter((r) => r.id !== runId));
      } catch (err) {
        setRunsError(err instanceof Error ? err.message : 'Failed to delete saved run.');
      }
    },
    [user],
  );

  const showHistoryWithoutDataset = activeTab === 'history' && !dataset;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A] flex flex-col">
      {/* Hidden shared file input for top bar upload / replace */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFileSelected(f);
          e.target.value = '';
        }}
      />

      {/* Top Bar Contract: strictly 3 zones separated by gap-8 */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-[#E2E8F0]">
        <div className="max-w-[1400px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <button
            type="button"
            onClick={() => {
              if (dataset) {
                setActiveTab('schema');
              } else {
                setActiveTab('schema');
              }
            }}
            className="text-lg font-bold tracking-tight text-[#0F172A] whitespace-nowrap shrink-0 cursor-pointer"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Datum
          </button>

          {/* Zone 2: 5 concise single-line text nav links */}
          <nav className="flex items-center gap-5 sm:gap-7 overflow-x-auto h-full">
            {NAV_TABS.map((tab) => {
              const disabled = tab.id !== 'history' && !dataset;
              const isActive =
                activeTab === tab.id && (Boolean(dataset) || tab.id === 'history');
              return (
                <button
                  key={tab.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative h-full inline-flex items-center text-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:text-[#94A3B8] disabled:cursor-not-allowed ${
                    isActive
                      ? 'text-[#0F172A] font-semibold'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  {tab.label}
                  {isActive && (
                    <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-[#1D4ED8]" />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="flex items-center shrink-0">
            {dataset ? (
              <button
                type="button"
                onClick={handleOpenCurrentReport}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1D4ED8] text-white text-xs font-medium hover:bg-[#1E40AF] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileDown className="w-3.5 h-3.5" />
                Report
              </button>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1D4ED8] text-white text-xs font-medium hover:bg-[#1E40AF] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                Upload CSV
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Active Dataset Context Bar (unboxed metadata below header) */}
      {dataset && profile && (
        <div className="border-b border-[#E2E8F0] bg-[#F8FAFC]">
          <div className="max-w-[1400px] mx-auto px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-[#64748B]">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
              <span className="font-mono font-semibold text-[#0F172A] truncate max-w-[260px]">
                {dataset.name}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {profile.rowCount.toLocaleString()} rows × {profile.columnCount} cols
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{formatBytes(dataset.sizeBytes)}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-[#15803D]">
                <Lock className="w-3 h-3" />
                Read-only source
              </span>
            </div>

            <div className="flex items-center gap-4 shrink-0">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="text-xs font-medium text-[#475569] hover:text-[#0F172A] hover:underline whitespace-nowrap cursor-pointer"
              >
                Replace file
              </button>
              <button
                type="button"
                onClick={() => {
                  setDataset(null);
                  setPipeline(null);
                  setQaMessages([]);
                  setActiveTab('schema');
                }}
                className="text-xs font-medium text-[#64748B] hover:text-[#B91C1C] hover:underline whitespace-nowrap cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 w-full">
        {!dataset && !showHistoryWithoutDataset ? (
          <UploadView
            onFileSelected={handleFileSelected}
            onLoadSample={handleLoadSample}
            parseError={parseError}
          />
        ) : activeTab === 'history' ? (
          <div className="max-w-[1400px] mx-auto px-6 py-6">
            <HistoryView
              user={user}
              authReady={authReady}
              runs={savedRuns}
              loading={runsLoading}
              saving={runsSaving}
              error={runsError}
              canSaveCurrent={Boolean(dataset && profile)}
              currentDatasetName={dataset?.name ?? null}
              onSignIn={handleSignIn}
              onSignOut={handleSignOut}
              onSaveCurrentRun={handleSaveCurrentRun}
              onOpenReport={(run) =>
                setReportModal({
                  title: 'Saved Analysis Report',
                  filename: run.datasetName,
                  markdown: run.markdownReport,
                })
              }
              onDeleteRun={handleDeleteRun}
            />
          </div>
        ) : dataset && profile ? (
          <div className="max-w-[1400px] mx-auto px-6 py-6">
            {activeTab === 'schema' && (
              <SchemaView
                dataset={dataset}
                profile={profile}
                highlightedColumn={highlightedColumn}
                onClearHighlight={() => setHighlightedColumn(null)}
                onInspectColumnChart={(colName) => handleJumpToChart(colName)}
              />
            )}
            {activeTab === 'pipeline' && (
              <PipelineView
                profile={profile}
                pipeline={pipeline}
                isRunning={isPipelineRunning}
                activeStageIndex={activeStageIndex}
                error={pipelineError}
                acceptedProposalIds={acceptedProposalIds}
                onRunPipeline={handleRunPipeline}
                onToggleProposal={handleToggleProposal}
                onJumpToColumn={handleJumpToColumn}
                onJumpToChart={handleJumpToChart}
              />
            )}
            {activeTab === 'charts' && (
              <ChartsView
                dataset={dataset}
                profile={profile}
                initialXColumn={chartFocus.x}
                initialYColumn={chartFocus.y}
              />
            )}
            {activeTab === 'ask' && (
              <AskView
                datasetName={dataset.name}
                profile={profile}
                pipeline={pipeline}
                messages={qaMessages}
                isAsking={isAsking}
                onAskQuestion={handleAskQuestion}
                onCiteColumn={handleJumpToColumn}
              />
            )}
          </div>
        ) : null}
      </main>

      <footer className="border-t border-[#E2E8F0] bg-white mt-12">
        <div className="max-w-[1400px] mx-auto px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[#64748B]">
          <span>Datum — Read-only CSV analysis workbench</span>
          <span>Raw uploads remain local in browser memory</span>
        </div>
      </footer>

      {reportModal && (
        <ReportModal
          title={reportModal.title}
          filename={reportModal.filename}
          markdown={reportModal.markdown}
          onClose={() => setReportModal(null)}
        />
      )}
    </div>
  );
}
