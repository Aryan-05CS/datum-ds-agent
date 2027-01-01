import type { DatasetProfile, RawDataset } from '../types';
import { isMissingValue } from './analytics';

export type MlTaskType = 'regression' | 'binary_classification' | 'multiclass_classification';

export type MlModelKind =
  | 'ridge_linear_regression'
  | 'logistic_regression'
  | 'knn_regressor'
  | 'knn_classifier';

export interface MlModelSuggestion {
  modelKind: MlModelKind;
  label: string;
  task: MlTaskType;
  whyGoodFit: string;
  beginnerTip: string;
  recommended: boolean;
}

export interface MlFeatureImportance {
  feature: string;
  weight: number;
  absWeight: number;
}

export interface MlPredictionSample {
  actual: number | string;
  predicted: number | string;
  correct?: boolean;
}

export interface MlConfusionMatrix {
  labels: string[];
  matrix: number[][];
}

export interface TrainedMlModel {
  id: string;
  modelKind: MlModelKind;
  modelLabel: string;
  task: MlTaskType;
  targetColumn: string;
  featureColumns: string[];
  trainRowCount: number;
  testRowCount: number;
  droppedRowCount: number;
  metrics: {
    r2?: number;
    mae?: number;
    rmse?: number;
    accuracy?: number;
    precision?: number;
    recall?: number;
    f1?: number;
  };
  featureImportances: MlFeatureImportance[];
  confusionMatrix?: MlConfusionMatrix;
  predictionSamples: MlPredictionSample[];
  plainEnglishSummary: string;
  trainedAt: string;
  featureDefaults: Record<string, number>;
  featureStats: Record<string, { mean: number; std: number; min: number; max: number }>;
  classLabels?: string[];
  // Learned parameters kept in memory for live predictions
  _weights?: number[];
  _bias?: number;
  _knnPoints?: Array<{ features: number[]; target: number | string }>;
}

function parseNum(raw: string | undefined): number | null {
  if (raw === undefined || isMissingValue(raw)) return null;
  const cleaned = raw.trim().replace(/^[$€£¥₹]/, '').replace(/,/g, '').replace(/%$/, '').trim();
  if (!cleaned || !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function seededShuffle<T>(items: T[], seed = 2026): T[] {
  const arr = [...items];
  let state = seed >>> 0;
  for (let i = arr.length - 1; i > 0; i--) {
    state = (1664525 * state + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

export function inferTargetTask(profile: DatasetProfile, targetColumn: string): MlTaskType {
  const col = profile.columns.find((c) => c.name === targetColumn);
  if (!col) return 'regression';
  if (col.inferredType === 'boolean') return 'binary_classification';
  if (col.inferredType === 'numeric') {
    if (col.uniqueCount === 2) return 'binary_classification';
    return 'regression';
  }
  return col.uniqueCount <= 2 ? 'binary_classification' : 'multiclass_classification';
}

export function suggestModelsForTarget(
  profile: DatasetProfile,
  targetColumn: string,
): { task: MlTaskType; suggestions: MlModelSuggestion[]; suggestedFeatures: string[] } {
  const task = inferTargetTask(profile, targetColumn);
  const suggestedFeatures = profile.columns
    .filter(
      (c) =>
        c.name !== targetColumn &&
        c.inferredType === 'numeric' &&
        !c.isConstant &&
        c.missingPercent < 60,
    )
    .map((c) => c.name)
    .slice(0, 8);

  if (task === 'regression') {
    return {
      task,
      suggestedFeatures,
      suggestions: [
        {
          modelKind: 'ridge_linear_regression',
          label: 'Ridge Linear Regression',
          task,
          whyGoodFit: 'Fits a straight-line relationship between numeric features and your target with gentle regularization so weights stay stable.',
          beginnerTip: 'Best starting baseline for predicting numbers like price, revenue, or ratings. Easy to explain using feature weights.',
          recommended: true,
        },
        {
          modelKind: 'knn_regressor',
          label: 'k-Nearest Neighbors Regressor (k=5)',
          task,
          whyGoodFit: 'Predicts by averaging the 5 most similar historical rows in your dataset without assuming a straight line.',
          beginnerTip: 'Helpful when patterns curve or cluster instead of rising smoothly.',
          recommended: false,
        },
      ],
    };
  }

  if (task === 'binary_classification') {
    return {
      task,
      suggestedFeatures,
      suggestions: [
        {
          modelKind: 'logistic_regression',
          label: 'Logistic Regression',
          task,
          whyGoodFit: 'Outputs clean probability estimates (0%–100%) for yes/no outcomes and highlights which columns increase or decrease risk.',
          beginnerTip: 'The classic first model for churn, fraud, or pass/fail questions.',
          recommended: true,
        },
        {
          modelKind: 'knn_classifier',
          label: 'k-Nearest Neighbors Classifier (k=5)',
          task,
          whyGoodFit: 'Looks at the 5 closest similar rows and votes on the most common class label.',
          beginnerTip: 'Good non-linear comparison model to check if similar records share the same outcome.',
          recommended: false,
        },
      ],
    };
  }

  return {
    task,
    suggestedFeatures,
    suggestions: [
      {
        modelKind: 'knn_classifier',
        label: 'k-Nearest Neighbors Classifier (k=5)',
        task,
        whyGoodFit: 'Handles 3 or more category labels naturally by voting among the 5 closest historical rows.',
        beginnerTip: 'Simple, interpretable baseline for multi-category classification.',
        recommended: true,
      },
    ],
  };
}

/**
 * Solves Ax = b via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > maxAbs) {
        maxAbs = Math.abs(M[r][col]);
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    if (Math.abs(diag) < 1e-12) continue;
    for (let j = col; j <= n; j++) {
      M[col][j] /= diag;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => (Number.isFinite(row[n]) ? row[n] : 0));
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function standardizeValue(val: number, mean: number, std: number): number {
  return std > 1e-9 ? (val - mean) / std : 0;
}

function euclideanDistance(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function buildConfusionMatrix(
  labels: string[],
  actuals: string[],
  preds: string[],
): MlConfusionMatrix {
  const idxMap = new Map(labels.map((l, i) => [l, i]));
  const matrix = Array.from({ length: labels.length }, () =>
    Array.from({ length: labels.length }, () => 0),
  );
  for (let i = 0; i < actuals.length; i++) {
    const r = idxMap.get(actuals[i]);
    const c = idxMap.get(preds[i]);
    if (r !== undefined && c !== undefined) {
      matrix[r][c] += 1;
    }
  }
  return { labels, matrix };
}

export function trainModelOnDataset(params: {
  dataset: RawDataset;
  profile: DatasetProfile;
  targetColumn: string;
  featureColumns: string[];
  modelKind: MlModelKind;
  testFraction?: number;
}): TrainedMlModel {
  const { dataset, profile, targetColumn, featureColumns, modelKind } = params;
  const testFraction = Math.min(0.4, Math.max(0.15, params.testFraction ?? 0.2));

  const cleanFeatures = featureColumns.filter((f) => f !== targetColumn);
  if (cleanFeatures.length === 0) {
    throw new Error('Select at least one numeric feature column to train a model.');
  }

  const task = inferTargetTask(profile, targetColumn);

  // Extract rows with valid target values (features imputed strictly from train split!)
  const rawRecords: Array<{ features: Array<number | null>; targetRaw: string; targetNum: number | null }> = [];
  let droppedRowCount = 0;

  for (const row of dataset.rows) {
    const tRaw = (row[targetColumn] ?? '').trim();
    if (isMissingValue(tRaw)) {
      droppedRowCount += 1;
      continue;
    }
    const tNum = parseNum(tRaw);
    if (task === 'regression' && tNum === null) {
      droppedRowCount += 1;
      continue;
    }
    const feats = cleanFeatures.map((col) => parseNum(row[col]));
    if (feats.every((v) => v === null)) {
      droppedRowCount += 1;
      continue;
    }
    rawRecords.push({ features: feats, targetRaw: tRaw, targetNum: tNum });
  }

  if (rawRecords.length < 15) {
    throw new Error(
      `Need at least 15 valid rows with a non-empty target "${targetColumn}" (found ${rawRecords.length}).`,
    );
  }

  // Deterministic 80/20 split
  const shuffled = seededShuffle(rawRecords, 2026);
  const testSize = Math.max(3, Math.round(shuffled.length * testFraction));
  const trainRaw = shuffled.slice(0, shuffled.length - testSize);
  const testRaw = shuffled.slice(shuffled.length - testSize);

  // Fit imputers & scalers STRICTLY on training split (no test leakage)
  const featureStats: Record<string, { mean: number; std: number; min: number; max: number }> = {};
  const featureDefaults: Record<string, number> = {};

  cleanFeatures.forEach((col, j) => {
    const trainVals = trainRaw
      .map((r) => r.features[j])
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const med = trainVals.length > 0 ? median(trainVals) : 0;
    const mean =
      trainVals.length > 0 ? trainVals.reduce((a, b) => a + b, 0) / trainVals.length : 0;
    const variance =
      trainVals.length > 1
        ? trainVals.reduce((a, b) => a + (b - mean) ** 2, 0) / trainVals.length
        : 0;
    const std = Math.sqrt(variance);
    const min = trainVals.length > 0 ? Math.min(...trainVals) : 0;
    const max = trainVals.length > 0 ? Math.max(...trainVals) : 1;

    featureDefaults[col] = Number(med.toFixed(4));
    featureStats[col] = { mean, std, min, max };
  });

  const encodeFeatures = (rawFeats: Array<number | null>): number[] =>
    cleanFeatures.map((col, j) => {
      const val = rawFeats[j] ?? featureDefaults[col];
      const st = featureStats[col];
      return standardizeValue(val, st.mean, st.std);
    });

  const XTrain = trainRaw.map((r) => encodeFeatures(r.features));
  const XTest = testRaw.map((r) => encodeFeatures(r.features));

  const trainedAt = new Date().toISOString();

  // ---------------- REGRESSION ----------------
  if (modelKind === 'ridge_linear_regression') {
    const yTrain = trainRaw.map((r) => r.targetNum!);
    const yTest = testRaw.map((r) => r.targetNum!);
    const p = cleanFeatures.length;
    const n = XTrain.length;

    // Normal equations with bias term and L2 penalty lambda=0.5 (not applied to bias)
    const A = Array.from({ length: p + 1 }, () => Array.from({ length: p + 1 }, () => 0));
    const b = Array.from({ length: p + 1 }, () => 0);

    for (let i = 0; i < n; i++) {
      const x = [1, ...XTrain[i]];
      for (let r = 0; r <= p; r++) {
        b[r] += x[r] * yTrain[i];
        for (let c = 0; c <= p; c++) {
          A[r][c] += x[r] * x[c];
        }
      }
    }
    const lambda = 0.5;
    for (let r = 1; r <= p; r++) {
      A[r][r] += lambda;
    }
    const solved = solveLinearSystem(A, b);
    const bias = solved[0];
    const weights = solved.slice(1);

    const preds = XTest.map((x) => {
      let sum = bias;
      for (let j = 0; j < p; j++) sum += weights[j] * x[j];
      return sum;
    });

    const meanY = yTest.reduce((a, c) => a + c, 0) / yTest.length;
    let ssRes = 0;
    let ssTot = 0;
    let absErr = 0;
    for (let i = 0; i < yTest.length; i++) {
      const err = yTest[i] - preds[i];
      ssRes += err * err;
      ssTot += (yTest[i] - meanY) ** 2;
      absErr += Math.abs(err);
    }
    const mae = absErr / yTest.length;
    const rmse = Math.sqrt(ssRes / yTest.length);
    const r2 = ssTot > 1e-12 ? 1 - ssRes / ssTot : 0;

    const featureImportances: MlFeatureImportance[] = cleanFeatures
      .map((feature, j) => ({
        feature,
        weight: weights[j],
        absWeight: Math.abs(weights[j]),
      }))
      .sort((a, b2) => b2.absWeight - a.absWeight);

    const topFeat = featureImportances[0];
    const qualityWord =
      r2 >= 0.75 ? 'strong' : r2 >= 0.45 ? 'moderate' : r2 >= 0.15 ? 'fair' : 'weak';

    return {
      id: `mdl_${Date.now()}`,
      modelKind,
      modelLabel: 'Ridge Linear Regression',
      task: 'regression',
      targetColumn,
      featureColumns: cleanFeatures,
      trainRowCount: trainRaw.length,
      testRowCount: testRaw.length,
      droppedRowCount,
      metrics: { r2, mae, rmse },
      featureImportances,
      predictionSamples: yTest.slice(0, 60).map((actual, i) => ({
        actual: Number(actual.toFixed(3)),
        predicted: Number(preds[i].toFixed(3)),
      })),
      plainEnglishSummary: `Trained on ${trainRaw.length} rows and tested on ${testRaw.length} unseen rows, Ridge Linear Regression shows a ${qualityWord} fit (R² = ${r2.toFixed(3)}). On average, predictions miss "${targetColumn}" by ${mae.toFixed(2)} units (MAE). "${topFeat.feature}" has the strongest standardized influence (${topFeat.weight >= 0 ? 'increases' : 'decreases'} the prediction).`,
      trainedAt,
      featureDefaults,
      featureStats,
      _weights: weights,
      _bias: bias,
    };
  }

  if (modelKind === 'knn_regressor') {
    const yTrain = trainRaw.map((r) => r.targetNum!);
    const yTest = testRaw.map((r) => r.targetNum!);
    const k = Math.min(5, trainRaw.length);
    const knnPoints = XTrain.map((features, i) => ({ features, target: yTrain[i] }));

    const preds = XTest.map((x) => {
      const nearest = knnPoints
        .map((pt) => ({ dist: euclideanDistance(x, pt.features), t: Number(pt.target) }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, k);
      return nearest.reduce((acc, item) => acc + item.t, 0) / nearest.length;
    });

    const meanY = yTest.reduce((a, c) => a + c, 0) / yTest.length;
    let ssRes = 0;
    let ssTot = 0;
    let absErr = 0;
    for (let i = 0; i < yTest.length; i++) {
      const err = yTest[i] - preds[i];
      ssRes += err * err;
      ssTot += (yTest[i] - meanY) ** 2;
      absErr += Math.abs(err);
    }
    const mae = absErr / yTest.length;
    const rmse = Math.sqrt(ssRes / yTest.length);
    const r2 = ssTot > 1e-12 ? 1 - ssRes / ssTot : 0;

    return {
      id: `mdl_${Date.now()}`,
      modelKind,
      modelLabel: 'k-Nearest Neighbors Regressor (k=5)',
      task: 'regression',
      targetColumn,
      featureColumns: cleanFeatures,
      trainRowCount: trainRaw.length,
      testRowCount: testRaw.length,
      droppedRowCount,
      metrics: { r2, mae, rmse },
      featureImportances: [],
      predictionSamples: yTest.slice(0, 60).map((actual, i) => ({
        actual: Number(actual.toFixed(3)),
        predicted: Number(preds[i].toFixed(3)),
      })),
      plainEnglishSummary: `k-NN (k=${k}) compares each new row to its ${k} most similar training rows. On ${testRaw.length} unseen rows, it achieved R² = ${r2.toFixed(3)} with an average error of ${mae.toFixed(2)} units (MAE) on "${targetColumn}".`,
      trainedAt,
      featureDefaults,
      featureStats,
      _knnPoints: knnPoints,
    };
  }

  // ---------------- CLASSIFICATION ----------------
  const classSet = Array.from(new Set(trainRaw.map((r) => r.targetRaw))).sort();
  if (classSet.length < 2) {
    throw new Error(`Target "${targetColumn}" only has 1 class in the training split.`);
  }

  if (modelKind === 'logistic_regression') {
    const posLabel = classSet[1];
    const negLabel = classSet[0];
    const yTrainBin = trainRaw.map((r) => (r.targetRaw === posLabel ? 1 : 0));
    const p = cleanFeatures.length;
    const n = XTrain.length;

    const weights = Array.from({ length: p }, () => 0);
    let bias = 0;
    const lr = 0.12;
    const reg = 0.05;
    const epochs = 450;

    for (let ep = 0; ep < epochs; ep++) {
      const gradW = Array.from({ length: p }, () => 0);
      let gradB = 0;
      for (let i = 0; i < n; i++) {
        let z = bias;
        for (let j = 0; j < p; j++) z += weights[j] * XTrain[i][j];
        const err = sigmoid(z) - yTrainBin[i];
        gradB += err;
        for (let j = 0; j < p; j++) gradW[j] += err * XTrain[i][j];
      }
      bias -= (lr * gradB) / n;
      for (let j = 0; j < p; j++) {
        weights[j] -= lr * (gradW[j] / n + (reg * weights[j]) / n);
      }
    }

    const actuals = testRaw.map((r) => r.targetRaw);
    const preds = XTest.map((x) => {
      let z = bias;
      for (let j = 0; j < p; j++) z += weights[j] * x[j];
      return sigmoid(z) >= 0.5 ? posLabel : negLabel;
    });

    let correct = 0;
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (let i = 0; i < actuals.length; i++) {
      if (preds[i] === actuals[i]) correct += 1;
      if (preds[i] === posLabel && actuals[i] === posLabel) tp += 1;
      if (preds[i] === posLabel && actuals[i] !== posLabel) fp += 1;
      if (preds[i] !== posLabel && actuals[i] === posLabel) fn += 1;
    }
    const accuracy = correct / actuals.length;
    const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

    const featureImportances = cleanFeatures
      .map((feature, j) => ({ feature, weight: weights[j], absWeight: Math.abs(weights[j]) }))
      .sort((a, b) => b.absWeight - a.absWeight);

    const topFeat = featureImportances[0];

    return {
      id: `mdl_${Date.now()}`,
      modelKind,
      modelLabel: 'Logistic Regression',
      task: 'binary_classification',
      targetColumn,
      featureColumns: cleanFeatures,
      trainRowCount: trainRaw.length,
      testRowCount: testRaw.length,
      droppedRowCount,
      metrics: { accuracy, precision, recall, f1 },
      featureImportances,
      confusionMatrix: buildConfusionMatrix([negLabel, posLabel], actuals, preds),
      predictionSamples: actuals.slice(0, 60).map((actual, i) => ({
        actual,
        predicted: preds[i],
        correct: actual === preds[i],
      })),
      plainEnglishSummary: `Logistic Regression correctly classified ${(accuracy * 100).toFixed(1)}% of ${testRaw.length} unseen rows for "${targetColumn}" (positive class: "${posLabel}", F1 = ${(f1 * 100).toFixed(1)}%). "${topFeat.feature}" has the biggest effect (${topFeat.weight >= 0 ? 'raises' : 'lowers'} odds of "${posLabel}").`,
      trainedAt,
      featureDefaults,
      featureStats,
      classLabels: [negLabel, posLabel],
      _weights: weights,
      _bias: bias,
    };
  }

  // k-NN Classifier
  const k = Math.min(5, trainRaw.length);
  const knnPoints = XTrain.map((features, i) => ({ features, target: trainRaw[i].targetRaw }));
  const actuals = testRaw.map((r) => r.targetRaw);
  const preds = XTest.map((x) => {
    const nearest = knnPoints
      .map((pt) => ({ dist: euclideanDistance(x, pt.features), label: String(pt.target) }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, k);
    const votes = new Map<string, number>();
    for (const item of nearest) {
      votes.set(item.label, (votes.get(item.label) ?? 0) + 1);
    }
    return Array.from(votes.entries()).sort((a, b) => b[1] - a[1])[0][0];
  });

  const correct = actuals.filter((a, i) => a === preds[i]).length;
  const accuracy = correct / actuals.length;

  return {
    id: `mdl_${Date.now()}`,
    modelKind,
    modelLabel: 'k-Nearest Neighbors Classifier (k=5)',
    task,
    targetColumn,
    featureColumns: cleanFeatures,
    trainRowCount: trainRaw.length,
    testRowCount: testRaw.length,
    droppedRowCount,
    metrics: { accuracy },
    featureImportances: [],
    confusionMatrix: buildConfusionMatrix(classSet, actuals, preds),
    predictionSamples: actuals.slice(0, 60).map((actual, i) => ({
      actual,
      predicted: preds[i],
      correct: actual === preds[i],
    })),
    plainEnglishSummary: `k-NN Classifier (k=${k}) achieved ${(accuracy * 100).toFixed(1)}% accuracy on ${testRaw.length} unseen rows for "${targetColumn}" across ${classSet.length} classes.`,
    trainedAt,
    featureDefaults,
    featureStats,
    classLabels: classSet,
    _knnPoints: knnPoints,
  };
}

export function predictSingleRow(
  model: TrainedMlModel,
  inputValues: Record<string, number>,
): { value: string | number; probability?: number; note: string } {
  const x = model.featureColumns.map((col) => {
    const raw = inputValues[col] ?? model.featureDefaults[col] ?? 0;
    const st = model.featureStats[col];
    return standardizeValue(raw, st.mean, st.std);
  });

  if (model.modelKind === 'ridge_linear_regression' && model._weights) {
    let pred = model._bias ?? 0;
    for (let j = 0; j < model._weights.length; j++) pred += model._weights[j] * x[j];
    return {
      value: Number(pred.toFixed(3)),
      note: `Estimated "${model.targetColumn}" based on linear weights (test MAE: ${model.metrics.mae?.toFixed(2) ?? '—'}).`,
    };
  }

  if (model.modelKind === 'logistic_regression' && model._weights && model.classLabels) {
    let z = model._bias ?? 0;
    for (let j = 0; j < model._weights.length; j++) z += model._weights[j] * x[j];
    const probPos = sigmoid(z);
    const label = probPos >= 0.5 ? model.classLabels[1] : model.classLabels[0];
    const conf = probPos >= 0.5 ? probPos : 1 - probPos;
    return {
      value: label,
      probability: conf,
      note: `${(conf * 100).toFixed(1)}% estimated confidence for "${label}".`,
    };
  }

  if (model._knnPoints) {
    const k = Math.min(5, model._knnPoints.length);
    const nearest = model._knnPoints
      .map((pt) => ({ dist: euclideanDistance(x, pt.features), target: pt.target }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, k);

    if (model.task === 'regression') {
      const avg = nearest.reduce((s, item) => s + Number(item.target), 0) / nearest.length;
      return {
        value: Number(avg.toFixed(3)),
        note: `Average of the ${k} closest matching rows.`,
      };
    }

    const votes = new Map<string, number>();
    for (const item of nearest) {
      const kLabel = String(item.target);
      votes.set(kLabel, (votes.get(kLabel) ?? 0) + 1);
    }
    const [topLabel, topCount] = Array.from(votes.entries()).sort((a, b) => b[1] - a[1])[0];
    return {
      value: topLabel,
      probability: topCount / k,
      note: `${topCount} of ${k} nearest rows matched "${topLabel}".`,
    };
  }

  throw new Error('Model parameters are unavailable for prediction.');
}
