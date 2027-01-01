import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import type { SavedRunRecord } from '../types';
import { auth, db, handleFirestoreError, OperationType } from './firebase';

// Synchronized verbatim with firebase-blueprint.json & firestore.rules
export const RUN_CONSTRAINTS = {
  ID_PATTERN: /^[a-zA-Z0-9_-]+$/,
  OWNER_ID_MAX: 128,
  DATASET_NAME_MAX: 160,
  EXECUTIVE_SUMMARY_MAX: 4000,
  QUALITY_VERDICT_MAX: 1000,
  TOP_CORRELATION_LABEL_MAX: 240,
  MARKDOWN_REPORT_MAX: 120000,
  SQL_STEPS_MAX_COUNT: 50,
  SQL_STEP_MAX_LENGTH: 4000,
};

function sanitizeString(value: string, maxLen: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export async function listSavedRuns(uid: string): Promise<SavedRunRecord[]> {
  if (!uid || !RUN_CONSTRAINTS.ID_PATTERN.test(uid)) {
    throw new Error('Invalid user identifier.');
  }
  const path = `users/${uid}/runs`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid), limit(30));
    const snap = await getDocs(q);
    const items: SavedRunRecord[] = snap.docs.map((d) => {
      const data = d.data();
      const ts = data.createdAt as Timestamp | undefined;
      const iso =
        ts && typeof ts.toDate === 'function' ? ts.toDate().toISOString() : new Date().toISOString();
      const rawSteps = Array.isArray(data.acceptedCleaningSqlSteps)
        ? data.acceptedCleaningSqlSteps.map((s) => String(s))
        : [];
      return {
        id: d.id,
        ownerId: String(data.ownerId ?? uid),
        datasetName: String(data.datasetName ?? 'untitled.csv'),
        rowCount: Number(data.rowCount ?? 0),
        columnCount: Number(data.columnCount ?? 0),
        missingPercent: Number(data.missingPercent ?? 0),
        duplicateRowCount: Number(data.duplicateRowCount ?? 0),
        outlierColumnsCount: Number(data.outlierColumnsCount ?? 0),
        acceptedProposalsCount: Number(data.acceptedProposalsCount ?? rawSteps.length),
        acceptedCleaningSqlSteps: rawSteps,
        executiveSummary: String(data.executiveSummary ?? ''),
        qualityVerdict: String(data.qualityVerdict ?? ''),
        topCorrelationLabel: String(data.topCorrelationLabel ?? ''),
        markdownReport: String(data.markdownReport ?? ''),
        createdAt: iso,
      };
    });
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface CreateRunPayload {
  datasetName: string;
  rowCount: number;
  columnCount: number;
  missingPercent: number;
  duplicateRowCount: number;
  outlierColumnsCount: number;
  acceptedCleaningSqlSteps: string[];
  executiveSummary: string;
  qualityVerdict: string;
  topCorrelationLabel: string;
  markdownReport: string;
}

export async function saveAnalysisRun(payload: CreateRunPayload): Promise<SavedRunRecord> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Sign in with Google to save run history.');
  }
  const uid = user.uid;
  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const path = `users/${uid}/runs/${runId}`;

  const datasetName = sanitizeString(
    payload.datasetName || 'dataset.csv',
    RUN_CONSTRAINTS.DATASET_NAME_MAX,
  );
  const executiveSummary = sanitizeString(
    payload.executiveSummary,
    RUN_CONSTRAINTS.EXECUTIVE_SUMMARY_MAX,
  );
  const qualityVerdict = sanitizeString(
    payload.qualityVerdict,
    RUN_CONSTRAINTS.QUALITY_VERDICT_MAX,
  );
  const topCorrelationLabel = sanitizeString(
    payload.topCorrelationLabel,
    RUN_CONSTRAINTS.TOP_CORRELATION_LABEL_MAX,
  );
  const markdownReport = sanitizeString(
    payload.markdownReport,
    RUN_CONSTRAINTS.MARKDOWN_REPORT_MAX,
  );
  const acceptedCleaningSqlSteps = payload.acceptedCleaningSqlSteps
    .slice(0, RUN_CONSTRAINTS.SQL_STEPS_MAX_COUNT)
    .map((s) => sanitizeString(s, RUN_CONSTRAINTS.SQL_STEP_MAX_LENGTH))
    .filter((s) => s.length > 0);

  const rowCount = Math.max(0, Math.floor(payload.rowCount));
  const columnCount = Math.max(0, Math.floor(payload.columnCount));
  const missingPercent = Math.min(100, Math.max(0, Number(payload.missingPercent.toFixed(2))));
  const duplicateRowCount = Math.max(0, Math.floor(payload.duplicateRowCount));
  const outlierColumnsCount = Math.max(0, Math.floor(payload.outlierColumnsCount));
  const acceptedProposalsCount = acceptedCleaningSqlSteps.length;

  if (!markdownReport) {
    throw new Error('Cannot save an empty report.');
  }

  try {
    await setDoc(doc(db, 'users', uid, 'runs', runId), {
      ownerId: uid,
      datasetName,
      rowCount,
      columnCount,
      missingPercent,
      duplicateRowCount,
      outlierColumnsCount,
      acceptedProposalsCount,
      acceptedCleaningSqlSteps,
      executiveSummary,
      qualityVerdict,
      topCorrelationLabel,
      markdownReport,
      createdAt: serverTimestamp(),
    });

    return {
      id: runId,
      ownerId: uid,
      datasetName,
      rowCount,
      columnCount,
      missingPercent,
      duplicateRowCount,
      outlierColumnsCount,
      acceptedProposalsCount,
      acceptedCleaningSqlSteps,
      executiveSummary,
      qualityVerdict,
      topCorrelationLabel,
      markdownReport,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteSavedRun(uid: string, runId: string): Promise<void> {
  if (!RUN_CONSTRAINTS.ID_PATTERN.test(uid) || !RUN_CONSTRAINTS.ID_PATTERN.test(runId)) {
    throw new Error('Invalid run identifier.');
  }
  const path = `users/${uid}/runs/${runId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'runs', runId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
