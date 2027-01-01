import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { FileDown, Upload, Lock, Trash2 } from 'lucide-react';
import type {
  ActiveTab,
  AgentPlan,
  AgentPipelineResult,
  QaMessage,
  RawDataset,
  SavedRunRecord,
} from './types';
import type {
  AcceptedSqlStep,
  CandidateDiffSummary,
  DuckDbColumnMeta,
} from './workers/duckdb.protocol';
import type { TrainedMlModel } from './lib/mlEngine';
import {
  createBrowserAgentDependencies,
  runPlannedAgentTurn,
} from './agents/agentRunner';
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
import { duckDbClient } from './services/duckdbClient';
import { UploadView } from './components/UploadView';
import { SchemaView } from './components/SchemaView';
import { PipelineView } from './components/PipelineView';
import { ChartsView } from './components/ChartsView';
import { ModelsView } from './components/ModelsView';
import { AskView } from './components/AskView';
import { HistoryView } from './components/HistoryView';
import { ReportModal } from './components/ReportModal';

const NAV_TABS: Array<{ id: ActiveTab; label: string }> = [
  { id: 'schema', label: 'Schema' },
  { id: 'pipeline', label: 'Pipeline' },
  { id: 'charts', label: 'Charts' },
  { id: 'models', label: 'Models' },
  { id: 'ask', label: 'Chat' },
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

  // DuckDB-Wasm worker session state (off-main-thread three-table isolation)
  const [duckDbReady, setDuckDbReady] = useState(false);
  const [duckDbLoading, setDuckDbLoading] = useState(false);
  const [duckDbError, setDuckDbError] = useState<string | null>(null);
  const [duckDbColumns, setDuckDbColumns] = useState<DuckDbColumnMeta[]>([]);
  const [activeRowCount, setActiveRowCount] = useState(0);
  const [activeVersion, setActiveVersion] = useState(0);
  const [stagingProposalId, setStagingProposalId] = useState<string | null>(null);
  const [candidateDiff, setCandidateDiff] = useState<CandidateDiffSummary | null>(null);
  const [isPromoting, setIsPromoting] = useState(false);
  const [acceptedSqlSteps, setAcceptedSqlSteps] = useState<AcceptedSqlStep[]>([]);

  // Pipeline state
  const [pipeline, setPipeline] = useState<AgentPipelineResult | null>(null);
  const [isPipelineRunning, setIsPipelineRunning] = useState(false);
  const [activeStageIndex, setActiveStageIndex] = useState(0);
  const [pipelineError, setPipelineError] = useState<string | null>(null);

  // Q&A / Chat state
  const [qaMessages, setQaMessages] = useState<QaMessage[]>([]);
  const [isAsking, setIsAsking] = useState(false);
  const [activePlan, setActivePlan] = useState<AgentPlan | null>(null);

  // Local ML models trained in session
  const [trainedModels, setTrainedModels] = useState<TrainedMlModel[]>([]);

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

  const profile = useMemo(() => (dataset ? profileDataset(dataset) : null), [dataset]);

  const loadRawDataset = useCallback((parsed: RawDataset, rawCsvText: string) => {
    if (parsed.columns.length === 0 || parsed.rows.length === 0) {
      setParseError('The file appears empty or missing a header row.');
      return;
    }
    setParseError(null);
    setDataset(parsed);
    setPipeline(null);
    setPipelineError(null);
    setCandidateDiff(null);
    setStagingProposalId(null);
    setAcceptedSqlSteps([]);
    setActiveVersion(0);
    setActiveRowCount(parsed.rows.length);
    setQaMessages([]);
    setActivePlan(null);
    setTrainedModels([]);
    setHighlightedColumn(null);
    setChartFocus({ x: null, y: null });
    setActiveTab('schema');

    // Load locally into isolated DuckDB-Wasm Web Worker (raw_dataset + initial active_dataset)
    setDuckDbReady(false);
    setDuckDbLoading(true);
    setDuckDbError(null);
    duckDbClient
      .loadCsv({
        name: parsed.name,
        csvText: rawCsvText,
        delimiter: parsed.delimiter || undefined,
      })
      .then((res) => {
        setDuckDbColumns(res.columns);
        setActiveRowCount(res.activeRowCount);
        setDuckDbReady(true);
      })
      .catch((err) => {
        setDuckDbError(
          err instanceof Error
            ? `Local DuckDB worker failed to load CSV: ${err.message}`
            : 'Local DuckDB worker failed to load CSV.',
        );
      })
      .finally(() => {
        setDuckDbLoading(false);
      });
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
          loadRawDataset(parsed, text);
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
      loadRawDataset(parsed, sample.csv);
    },
    [loadRawDataset],
  );

  const handleClearLocalData = useCallback(async () => {
    await duckDbClient.resetSession();
    setDataset(null);
    setParseError(null);
    setDuckDbReady(false);
    setDuckDbLoading(false);
    setDuckDbError(null);
    setDuckDbColumns([]);
    setActiveRowCount(0);
    setActiveVersion(0);
    setCandidateDiff(null);
    setStagingProposalId(null);
    setAcceptedSqlSteps([]);
    setPipeline(null);
    setPipelineError(null);
    setQaMessages([]);
    setActivePlan(null);
    setTrainedModels([]);
    setHighlightedColumn(null);
    setChartFocus({ x: null, y: null });
    setActiveTab('schema');
  }, []);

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
      setPipeline(data as AgentPipelineResult);
    } catch (err) {
      setPipelineError(err instanceof Error ? err.message : 'Agent pipeline failed.');
    } finally {
      window.clearInterval(stageTimer);
      setIsPipelineRunning(false);
    }
  }, [dataset, profile, isPipelineRunning]);

  const handleStageSql = useCallback(
    async (proposalId: string | null, title: string, sql: string) => {
      setStagingProposalId(proposalId ?? '__custom__');
      setDuckDbError(null);
      try {
        const diff = await duckDbClient.stageCleaningSql({
          proposalId,
          proposalTitle: title,
          sql,
        });
        setCandidateDiff(diff);
      } catch (err) {
        setCandidateDiff(null);
        setDuckDbError(err instanceof Error ? err.message : 'Failed to stage cleaning SQL.');
      } finally {
        setStagingProposalId(null);
      }
    },
    [],
  );

  const handleAcceptCandidate = useCallback(async () => {
    if (!candidateDiff || isPromoting) return;
    setIsPromoting(true);
    setDuckDbError(null);
    try {
      const res = await duckDbClient.acceptCandidate();
      setAcceptedSqlSteps((prev) => [...prev, res.acceptedStep]);
      setActiveRowCount(res.activeRowCount);
      setDuckDbColumns(res.activeColumns);
      setActiveVersion((v) => v + 1);
      setCandidateDiff(null);
    } catch (err) {
      setDuckDbError(err instanceof Error ? err.message : 'Failed to promote candidate_cleaned.');
    } finally {
      setIsPromoting(false);
    }
  }, [candidateDiff, isPromoting]);

  const handleDiscardCandidate = useCallback(async () => {
    try {
      await duckDbClient.discardCandidate();
    } catch {
      // Ignore discard errors
    }
    setCandidateDiff(null);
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
      setActivePlan(null);
      setIsAsking(true);

      try {
        const result = await runPlannedAgentTurn({
          question,
          dataset,
          profile,
          deps: createBrowserAgentDependencies(),
          enableRecovery: true,
          onPlanUpdate: (nextPlan) => setActivePlan(nextPlan),
          onModelTrained: (newModel) => setTrainedModels((prev) => [newModel, ...prev]),
        });

        const assistantMsg: QaMessage = {
          id: `msg_${Date.now()}_a`,
          role: 'assistant',
          content: result.answer,
          plan: result.plan,
          toolTraces: result.toolTraces.length > 0 ? result.toolTraces : undefined,
          verification: result.verification,
          inlineChart: result.inlineChart,
          inlineMl: result.inlineMl,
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
        setActivePlan(null);
        setIsAsking(false);
      }
    },
    [dataset, profile, isAsking],
  );

  const handleOpenCurrentReport = useCallback(() => {
    if (!dataset || !profile) return;
    const markdown = buildMarkdownReport({
      dataset,
      profile,
      pipeline,
      acceptedSqlSteps,
      qaMessages,
      trainedModels,
    });
    setReportModal({
      title: 'Analysis Report',
      filename: dataset.name,
      markdown,
    });
  }, [dataset, profile, pipeline, acceptedSqlSteps, qaMessages, trainedModels]);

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
        acceptedSqlSteps,
        qaMessages,
        trainedModels,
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
        acceptedCleaningSqlSteps: acceptedSqlSteps.map((s) => s.sql),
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
  }, [user, dataset, profile, pipeline, acceptedSqlSteps, qaMessages, trainedModels]);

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
          <button
            type="button"
            onClick={() => setActiveTab('schema')}
            className="text-lg font-bold tracking-tight text-[#0F172A] whitespace-nowrap shrink-0 cursor-pointer"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Datum
          </button>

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

      {/* Active Dataset Context Bar */}
      {dataset && profile && (
        <div className="border-b border-[#E2E8F0] bg-[#F8FAFC]">
          <div className="max-w-[1400px] mx-auto px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-[#64748B]">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
              <span className="font-mono font-semibold text-[#0F172A] truncate max-w-[260px]">
                {dataset.name}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                raw {profile.rowCount.toLocaleString()} rows
                {duckDbReady && activeVersion > 0
                  ? ` · active ${activeRowCount.toLocaleString()} rows`
                  : ''}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{formatBytes(dataset.sizeBytes)}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-[#15803D]">
                <Lock className="w-3 h-3" />
                raw_dataset immutable
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">
                {duckDbLoading
                  ? 'Loading DuckDB…'
                  : duckDbReady
                    ? 'DuckDB-Wasm ready'
                    : duckDbError
                      ? 'DuckDB unavailable'
                      : 'Local'}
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
                onClick={() => void handleClearLocalData()}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#64748B] hover:text-[#B91C1C] hover:underline whitespace-nowrap cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                Clear Local Data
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
                duckDbReady={duckDbReady}
                activeVersion={activeVersion}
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
                duckDbReady={duckDbReady}
                duckDbLoading={duckDbLoading}
                duckDbError={duckDbError}
                stagingProposalId={stagingProposalId}
                candidateDiff={candidateDiff}
                isPromoting={isPromoting}
                acceptedSqlSteps={acceptedSqlSteps}
                onRunPipeline={handleRunPipeline}
                onStageSql={handleStageSql}
                onAcceptCandidate={handleAcceptCandidate}
                onDiscardCandidate={handleDiscardCandidate}
                onJumpToColumn={handleJumpToColumn}
                onJumpToChart={handleJumpToChart}
              />
            )}
            {activeTab === 'charts' && (
              <ChartsView
                dataset={dataset}
                profile={profile}
                duckDbReady={duckDbReady}
                activeVersion={activeVersion}
                initialXColumn={chartFocus.x}
                initialYColumn={chartFocus.y}
              />
            )}
            {activeTab === 'models' && (
              <ModelsView
                dataset={dataset}
                profile={profile}
                trainedModels={trainedModels}
                onModelTrained={(model) => setTrainedModels((prev) => [model, ...prev])}
              />
            )}
            {activeTab === 'ask' && (
              <AskView
                datasetName={dataset.name}
                profile={profile}
                pipeline={pipeline}
                duckDbReady={duckDbReady}
                messages={qaMessages}
                activePlan={activePlan}
                isAsking={isAsking}
                onAskQuestion={handleAskQuestion}
                onCiteColumn={handleJumpToColumn}
                onOpenModels={() => setActiveTab('models')}
              />
            )}
          </div>
        ) : null}
      </main>

      <footer className="border-t border-[#E2E8F0] bg-white mt-12">
        <div className="max-w-[1400px] mx-auto px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[#64748B]">
          <span>Datum — Local-first DuckDB-Wasm analysis workbench</span>
          <span>Raw CSV/TSV files &amp; DuckDB tables never leave your browser</span>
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
