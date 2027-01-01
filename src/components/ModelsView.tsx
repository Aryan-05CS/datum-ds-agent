import React, { useEffect, useMemo, useState } from 'react';
import {
  BarChart,
  Bar,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  ScatterChart,
  Scatter,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertCircle, Check, Play, SlidersHorizontal } from 'lucide-react';
import type { DatasetProfile, RawDataset } from '../types';
import {
  predictSingleRow,
  suggestModelsForTarget,
  trainModelOnDataset,
  type MlModelKind,
  type TrainedMlModel,
} from '../lib/mlEngine';

interface ModelsViewProps {
  dataset: RawDataset;
  profile: DatasetProfile;
  trainedModels: TrainedMlModel[];
  onModelTrained: (model: TrainedMlModel) => void;
}

function formatTaskLabel(task: string): string {
  if (task === 'regression') return 'Regression (predict a number)';
  if (task === 'binary_classification') return 'Binary classification (2 choices)';
  return 'Multi-class classification (3+ categories)';
}

export function ModelsView({
  dataset,
  profile,
  trainedModels,
  onModelTrained,
}: ModelsViewProps) {
  const candidateTargets = useMemo(() => {
    return profile.columns.filter(
      (c) =>
        !c.isConstant &&
        c.missingPercent < 70 &&
        (c.inferredType === 'numeric' ||
          c.inferredType === 'boolean' ||
          (c.inferredType === 'categorical' && c.uniqueCount >= 2 && c.uniqueCount <= 10)),
    );
  }, [profile]);

  const [targetColumn, setTargetColumn] = useState<string>(() => {
    const preferred =
      profile.numericColumns[profile.numericColumns.length - 1] ??
      candidateTargets[0]?.name ??
      '';
    return preferred;
  });

  useEffect(() => {
    if (!candidateTargets.some((c) => c.name === targetColumn)) {
      const next =
        profile.numericColumns[profile.numericColumns.length - 1] ??
        candidateTargets[0]?.name ??
        '';
      setTargetColumn(next);
    }
  }, [candidateTargets, profile.numericColumns, targetColumn]);

  const recommendation = useMemo(
    () => (targetColumn ? suggestModelsForTarget(profile, targetColumn) : null),
    [profile, targetColumn],
  );

  const [selectedModelKind, setSelectedModelKind] = useState<MlModelKind>('ridge_linear_regression');
  const [selectedFeatures, setSelectedFeatures] = useState<string[]>([]);
  const [trainError, setTrainError] = useState<string | null>(null);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);

  const [predInputs, setPredInputs] = useState<Record<string, string>>({});
  const [predOutput, setPredOutput] = useState<{
    value: string | number;
    probability?: number;
    note: string;
  } | null>(null);
  const [predError, setPredError] = useState<string | null>(null);

  useEffect(() => {
    if (!recommendation) return;
    const rec =
      recommendation.suggestions.find((s) => s.recommended) ?? recommendation.suggestions[0];
    if (rec) setSelectedModelKind(rec.modelKind);
    setSelectedFeatures(recommendation.suggestedFeatures);
    setTrainError(null);
  }, [targetColumn, recommendation]);

  const activeModel = useMemo(() => {
    if (trainedModels.length === 0) return null;
    return trainedModels.find((m) => m.id === activeModelId) ?? trainedModels[0];
  }, [trainedModels, activeModelId]);

  useEffect(() => {
    if (!activeModel) {
      setPredInputs({});
      setPredOutput(null);
      return;
    }
    const defaults: Record<string, string> = {};
    for (const f of activeModel.featureColumns) {
      defaults[f] = String(activeModel.featureDefaults[f] ?? 0);
    }
    setPredInputs(defaults);
    setPredOutput(null);
    setPredError(null);
  }, [activeModel?.id]);

  const toggleFeature = (name: string) => {
    setSelectedFeatures((prev) =>
      prev.includes(name) ? prev.filter((c) => c !== name) : [...prev, name],
    );
  };

  const handleTrain = () => {
    if (!targetColumn) return;
    setTrainError(null);
    try {
      const model = trainModelOnDataset({
        dataset,
        profile,
        targetColumn,
        featureColumns: selectedFeatures,
        modelKind: selectedModelKind,
      });
      onModelTrained(model);
      setActiveModelId(model.id);
    } catch (err) {
      setTrainError(err instanceof Error ? err.message : 'Unable to train model.');
    }
  };

  const handlePredict = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeModel) return;
    setPredError(null);
    try {
      const parsed: Record<string, number> = {};
      for (const f of activeModel.featureColumns) {
        const raw = predInputs[f]?.trim() ?? '';
        const n = Number(raw);
        if (!Number.isFinite(n)) {
          throw new Error(`Enter a valid number for "${f}".`);
        }
        parsed[f] = n;
      }
      setPredOutput(predictSingleRow(activeModel, parsed));
    } catch (err) {
      setPredOutput(null);
      setPredError(err instanceof Error ? err.message : 'Prediction failed.');
    }
  };

  const availableNumericFeatures = useMemo(
    () =>
      profile.columns.filter(
        (c) => c.name !== targetColumn && c.inferredType === 'numeric' && !c.isConstant,
      ),
    [profile, targetColumn],
  );

  const scatterDomain = useMemo(() => {
    if (!activeModel || activeModel.task !== 'regression') return null;
    const vals: number[] = [];
    for (const s of activeModel.predictionSamples) {
      vals.push(Number(s.actual), Number(s.predicted));
    }
    if (vals.length === 0) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const pad = (max - min) * 0.08 || 1;
    return { min: Number((min - pad).toFixed(2)), max: Number((max + pad).toFixed(2)) };
  }, [activeModel]);

  if (candidateTargets.length === 0 || profile.numericColumns.length < 2) {
    return (
      <div className="bg-white border border-[#E2E8F0] rounded-xl p-8 text-center space-y-2">
        <h2 className="text-lg font-semibold text-[#0F172A]">Not enough numeric columns yet</h2>
        <p className="text-sm text-[#64748B] max-w-lg mx-auto">
          Basic model training requires a target column and at least one separate numeric feature column with 15+ valid rows.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header summary */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-[#0F172A]">Models &amp; Predictions</h1>
          <p className="text-sm text-[#64748B] mt-1">
            Pick a column to predict, compare beginner-friendly algorithms on a real 80/20 holdout split, and test live predictions locally without altering <span className="font-mono text-[#334155]">raw_dataset</span>.
          </p>
        </div>
        <div className="text-xs font-mono text-[#64748B] tabular-nums">
          {trainedModels.length} trained in session
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Training Configuration Rail */}
        <section className="lg:col-span-4 bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-5">
          <div>
            <label
              htmlFor="ml-target-select"
              className="block text-xs font-semibold text-[#0F172A] mb-1.5"
            >
              1. What do you want to predict?
            </label>
            <select
              id="ml-target-select"
              value={targetColumn}
              onChange={(e) => setTargetColumn(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/20 focus:border-[#1D4ED8]"
            >
              {candidateTargets.map((col) => (
                <option key={col.name} value={col.name}>
                  {col.name} ({col.inferredType})
                </option>
              ))}
            </select>
            {recommendation && (
              <p className="text-xs text-[#64748B] mt-1.5">
                Detected task: <span className="text-[#0F172A] font-medium">{formatTaskLabel(recommendation.task)}</span>
              </p>
            )}
          </div>

          {recommendation && (
            <div className="space-y-2.5">
              <p className="text-xs font-semibold text-[#0F172A]">2. Suggested algorithm</p>
              {recommendation.suggestions.map((sug) => {
                const isSelected = selectedModelKind === sug.modelKind;
                return (
                  <button
                    key={sug.modelKind}
                    type="button"
                    onClick={() => setSelectedModelKind(sug.modelKind)}
                    className={`w-full text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                      isSelected
                        ? 'border-[#1D4ED8] bg-[#EFF6FF]/60'
                        : 'border-[#E2E8F0] bg-[#F8FAFC] hover:border-[#94A3B8]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-[#0F172A]">{sug.label}</span>
                      {sug.recommended && (
                        <span className="text-[11px] font-medium text-[#1D4ED8]">Recommended</span>
                      )}
                    </div>
                    <p className="text-xs text-[#475569] mt-1 leading-relaxed">{sug.whyGoodFit}</p>
                    <p className="text-[11px] text-[#64748B] mt-1">{sug.beginnerTip}</p>
                  </button>
                );
              })}
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-[#0F172A]">3. Input features (numeric)</p>
              <span className="text-[11px] font-mono text-[#64748B] tabular-nums">
                {selectedFeatures.length} selected
              </span>
            </div>
            <div className="max-h-[190px] overflow-y-auto border border-[#E2E8F0] rounded-lg divide-y divide-[#F1F5F9]">
              {availableNumericFeatures.map((col) => {
                const checked = selectedFeatures.includes(col.name);
                return (
                  <label
                    key={col.name}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-[#F8FAFC] cursor-pointer"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleFeature(col.name)}
                        className="rounded border-[#CBD5E1] text-[#1D4ED8] focus:ring-[#1D4ED8]"
                      />
                      <span className="font-mono text-[#0F172A] truncate">{col.name}</span>
                    </span>
                    <span className="text-[#94A3B8] font-mono tabular-nums shrink-0">
                      {col.missingPercent.toFixed(0)}% null
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          {trainError && (
            <div
              role="alert"
              className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#991B1B] flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{trainError}</span>
            </div>
          )}

          <button
            type="button"
            onClick={handleTrain}
            disabled={!targetColumn || selectedFeatures.length === 0}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-[#1D4ED8] text-white text-sm font-medium hover:bg-[#1E40AF] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <Play className="w-4 h-4" />
            Train Model (80/20 Split)
          </button>

          {trainedModels.length > 0 && (
            <div className="pt-4 border-t border-[#E2E8F0] space-y-2">
              <p className="text-xs font-semibold text-[#0F172A]">Compare Session Runs</p>
              <div className="space-y-1.5">
                {trainedModels.map((m) => {
                  const selected = activeModel?.id === m.id;
                  const metricLabel =
                    m.task === 'regression'
                      ? `R² ${(m.metrics.r2 ?? 0).toFixed(3)}`
                      : `Acc ${((m.metrics.accuracy ?? 0) * 100).toFixed(1)}%`;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setActiveModelId(m.id)}
                      className={`w-full text-left px-3 py-2 rounded-lg border text-xs transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                        selected
                          ? 'border-[#1D4ED8] bg-[#EFF6FF]/60 text-[#0F172A]'
                          : 'border-[#E2E8F0] bg-white hover:bg-[#F8FAFC] text-[#475569]'
                      }`}
                    >
                      <span className="truncate">
                        <span className="font-medium text-[#0F172A]">{m.modelLabel}</span>
                        <span className="text-[#64748B]"> · {m.targetColumn}</span>
                      </span>
                      <span className="font-mono tabular-nums text-[#1D4ED8] shrink-0">
                        {metricLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Results & Live Prediction Panel */}
        <section className="lg:col-span-8 space-y-6">
          {!activeModel ? (
            <div className="bg-white border border-[#E2E8F0] rounded-xl p-10 text-center space-y-3">
              <SlidersHorizontal className="w-6 h-6 text-[#94A3B8] mx-auto" />
              <h2 className="text-base font-semibold text-[#0F172A]">Ready to train your first model</h2>
              <p className="text-sm text-[#64748B] max-w-md mx-auto">
                Click <span className="font-medium text-[#0F172A]">Train Model</span> on the left, or ask the Chat agent to predict <span className="font-mono text-[#334155]">{targetColumn}</span> automatically. Missing feature values are imputed using training medians only to prevent data leakage.
              </p>
            </div>
          ) : (
            <>
              {/* Plain-English Summary + Metrics Strip */}
              <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-[#0F172A]">
                      {activeModel.modelLabel} → <span className="font-mono">{activeModel.targetColumn}</span>
                    </h2>
                    <p className="text-xs text-[#64748B] mt-0.5 font-mono tabular-nums">
                      Train {activeModel.trainRowCount} rows · Test {activeModel.testRowCount} rows
                      {activeModel.droppedRowCount > 0
                        ? ` · Skipped ${activeModel.droppedRowCount} incomplete rows`
                        : ''}
                    </p>
                  </div>
                </div>

                <p className="text-sm leading-relaxed text-[#334155]">
                  {activeModel.plainEnglishSummary}
                </p>

                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-3 border-t border-[#E2E8F0] font-mono tabular-nums">
                  {activeModel.task === 'regression' ? (
                    <>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">R² Score (higher = better)</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {(activeModel.metrics.r2 ?? 0).toFixed(3)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">Avg Error (MAE)</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {(activeModel.metrics.mae ?? 0).toFixed(2)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">RMSE</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {(activeModel.metrics.rmse ?? 0).toFixed(2)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">Features Used</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {activeModel.featureColumns.length}
                        </dd>
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">Accuracy</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {((activeModel.metrics.accuracy ?? 0) * 100).toFixed(1)}%
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">Precision</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {activeModel.metrics.precision !== undefined
                            ? `${(activeModel.metrics.precision * 100).toFixed(1)}%`
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">Recall</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {activeModel.metrics.recall !== undefined
                            ? `${(activeModel.metrics.recall * 100).toFixed(1)}%`
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-sans text-[#64748B]">F1 Score</dt>
                        <dd className="text-xl font-semibold text-[#0F172A] mt-0.5">
                          {activeModel.metrics.f1 !== undefined
                            ? `${(activeModel.metrics.f1 * 100).toFixed(1)}%`
                            : '—'}
                        </dd>
                      </div>
                    </>
                  )}
                </dl>
              </div>

              {/* Visualizations Grid */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
                {activeModel.featureImportances.length > 0 && (
                  <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-3">
                    <div>
                      <h3 className="text-sm font-semibold text-[#0F172A]">Feature Influence</h3>
                      <p className="text-xs text-[#64748B] mt-0.5">
                        Standardized model weights. Blue pushes predictions up; slate pushes down.
                      </p>
                    </div>
                    <div className="h-[240px]">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart
                          data={activeModel.featureImportances.slice(0, 8)}
                          layout="vertical"
                          margin={{ top: 4, right: 16, left: 10, bottom: 4 }}
                        >
                          <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" horizontal={false} />
                          <XAxis
                            type="number"
                            tick={{ fontSize: 11, fill: '#64748B' }}
                            axisLine={{ stroke: '#CBD5E1' }}
                          />
                          <YAxis
                            type="category"
                            dataKey="feature"
                            width={100}
                            tick={{ fontSize: 11, fill: '#0F172A' }}
                            axisLine={{ stroke: '#CBD5E1' }}
                          />
                          <ReferenceLine x={0} stroke="#64748B" />
                          <Tooltip
                            formatter={(val: unknown) => [Number(val).toFixed(3), 'Weight']}
                            contentStyle={{
                              backgroundColor: '#FFFFFF',
                              borderColor: '#E2E8F0',
                              borderRadius: '8px',
                              fontSize: '12px',
                            }}
                          />
                          <Bar dataKey="weight" radius={[0, 4, 4, 0]}>
                            {activeModel.featureImportances.slice(0, 8).map((entry) => (
                              <Cell
                                key={entry.feature}
                                fill={entry.weight >= 0 ? '#1D4ED8' : '#64748B'}
                              />
                            ))}
                          </Bar>
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}

                {activeModel.task === 'regression' && scatterDomain && (
                  <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-3">
                    <div>
                      <h3 className="text-sm font-semibold text-[#0F172A]">Actual vs. Predicted</h3>
                      <p className="text-xs text-[#64748B] mt-0.5">
                        Holdout test rows. Points near the diagonal indicate tighter predictions.
                      </p>
                    </div>
                    <div className="h-[240px]">
                      <ResponsiveContainer width="100%" height="100%">
                        <ScatterChart margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                          <XAxis
                            type="number"
                            dataKey="actual"
                            name="Actual"
                            domain={[scatterDomain.min, scatterDomain.max]}
                            tick={{ fontSize: 11, fill: '#64748B' }}
                          />
                          <YAxis
                            type="number"
                            dataKey="predicted"
                            name="Predicted"
                            domain={[scatterDomain.min, scatterDomain.max]}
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
                          <ReferenceLine
                            segment={[
                              { x: scatterDomain.min, y: scatterDomain.min },
                              { x: scatterDomain.max, y: scatterDomain.max },
                            ]}
                            stroke="#94A3B8"
                            strokeDasharray="4 4"
                          />
                          <Scatter
                            data={activeModel.predictionSamples}
                            fill="#1D4ED8"
                            fillOpacity={0.75}
                          />
                        </ScatterChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}

                {activeModel.confusionMatrix && (
                  <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-3">
                    <div>
                      <h3 className="text-sm font-semibold text-[#0F172A]">Confusion Matrix</h3>
                      <p className="text-xs text-[#64748B] mt-0.5">
                        Rows show true labels; columns show model predictions on unseen test rows.
                      </p>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs font-mono border-collapse tabular-nums">
                        <thead>
                          <tr className="border-b border-[#E2E8F0] text-[#64748B]">
                            <th className="py-2 px-3 text-left font-sans">Actual \ Pred</th>
                            {activeModel.confusionMatrix.labels.map((label) => (
                              <th key={label} className="py-2 px-3 text-right">
                                {label}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F1F5F9]">
                          {activeModel.confusionMatrix.matrix.map((row, rIdx) => (
                            <tr key={activeModel.confusionMatrix!.labels[rIdx]}>
                              <td className="py-2 px-3 font-semibold text-[#0F172A]">
                                {activeModel.confusionMatrix!.labels[rIdx]}
                              </td>
                              {row.map((count, cIdx) => (
                                <td
                                  key={cIdx}
                                  className={`py-2 px-3 text-right ${
                                    rIdx === cIdx
                                      ? 'font-semibold text-[#1D4ED8] bg-[#EFF6FF]/60'
                                      : 'text-[#475569]'
                                  }`}
                                >
                                  {count}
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

              {/* Live Prediction Playground */}
              <div className="bg-white border border-[#E2E8F0] rounded-xl p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-[#0F172A]">Try a Live Prediction</h3>
                  <p className="text-xs text-[#64748B] mt-0.5">
                    Values default to each column&apos;s training median. Adjust them to see how <span className="font-mono text-[#334155]">{activeModel.targetColumn}</span> changes.
                  </p>
                </div>

                <form onSubmit={handlePredict} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                    {activeModel.featureColumns.map((col) => (
                      <div key={col}>
                        <label
                          htmlFor={`pred_${col}`}
                          className="block text-[11px] font-mono text-[#475569] mb-1 truncate"
                        >
                          {col}
                        </label>
                        <input
                          id={`pred_${col}`}
                          type="number"
                          step="any"
                          value={predInputs[col] ?? ''}
                          onChange={(e) =>
                            setPredInputs((prev) => ({ ...prev, [col]: e.target.value }))
                          }
                          className="w-full px-3 py-1.5 text-sm font-mono tabular-nums bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/20 focus:border-[#1D4ED8]"
                        />
                      </div>
                    ))}
                  </div>

                  {predError && (
                    <div className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2">
                      {predError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-[#F1F5F9]">
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0F172A] text-white text-xs font-medium hover:bg-[#1E293B] transition-colors cursor-pointer"
                    >
                      Predict {activeModel.targetColumn}
                    </button>

                    {predOutput && (
                      <div className="flex items-center gap-3 text-sm">
                        <span className="inline-flex items-center gap-1 text-[#15803D] text-xs font-medium">
                          <Check className="w-3.5 h-3.5" />
                          Predicted:
                        </span>
                        <span className="font-mono font-semibold text-base text-[#0F172A] tabular-nums">
                          {String(predOutput.value)}
                        </span>
                        <span className="text-xs text-[#64748B]">{predOutput.note}</span>
                      </div>
                    )}
                  </div>
                </form>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
