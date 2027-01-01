import type {
  AgentPlan,
  AgentPlanStatus,
  AgentPlanStep,
  AgentToolName,
  PlanStepStatus,
} from './agents/agentPlan';
import type {
  RecoveryAction,
  RecoveryDecision,
  ReflectionCategory,
  ReflectionRecord,
  ReflectionSeverity,
} from './agents/selfReflection';
import type {
  VerificationCategory,
  VerificationEvidence,
  VerificationRecord,
  VerificationSeverity,
  VerificationStatus,
  VerificationSummary,
} from './agents/resultVerification';
export type {
  AgentPlan,
  AgentPlanStatus,
  AgentPlanStep,
  AgentToolName,
  PlanStepStatus,
  RecoveryAction,
  RecoveryDecision,
  ReflectionCategory,
  ReflectionRecord,
  ReflectionSeverity,
  VerificationCategory,
  VerificationEvidence,
  VerificationRecord,
  VerificationSeverity,
  VerificationStatus,
  VerificationSummary,
};

export type ColumnType = 'numeric' | 'categorical' | 'datetime' | 'boolean' | 'text';

export type ActiveTab = 'schema' | 'pipeline' | 'charts' | 'models' | 'ask' | 'history';

export interface RawDataset {
  id: string;
  name: string;
  sizeBytes: number;
  uploadedAt: string;
  delimiter: string;
  columns: readonly string[];
  rows: ReadonlyArray<Readonly<Record<string, string>>>;
  sourceKind: 'upload' | 'sample';
  parseWarnings: string[];
}

export interface NumericStats {
  count: number;
  mean: number;
  median: number;
  stdDev: number;
  variance: number;
  min: number;
  q1: number;
  q3: number;
  iqr: number;
  max: number;
  skewness: number;
  sum: number;
}

export interface OutlierSummary {
  iqrLowerFence: number;
  iqrUpperFence: number;
  iqrOutlierCount: number;
  iqrOutlierPercent: number;
  zScoreOutlierCount: number;
  minExtreme: number | null;
  maxExtreme: number | null;
  sampleIndices: number[];
  sampleValues: number[];
}

export interface CategoryValue {
  value: string;
  count: number;
  percent: number;
}

export interface HistogramBin {
  label: string;
  start: number;
  end: number;
  count: number;
}

export interface ColumnProfile {
  name: string;
  inferredType: ColumnType;
  totalRows: number;
  nonNullCount: number;
  missingCount: number;
  missingPercent: number;
  uniqueCount: number;
  uniquePercent: number;
  isConstant: boolean;
  isHighCardinality: boolean;
  sampleValues: string[];
  numericStats?: NumericStats;
  outliers?: OutlierSummary;
  topCategories?: CategoryValue[];
  histogram?: HistogramBin[];
  dateRange?: { min: string; max: string };
}

export interface CorrelationPair {
  x: string;
  y: string;
  r: number;
  n: number;
  strength: 'strong' | 'moderate' | 'weak' | 'negligible';
  direction: 'positive' | 'negative' | 'none';
}

export interface QualityIssue {
  id: string;
  severity: 'high' | 'medium' | 'low';
  category: 'missing' | 'outlier' | 'duplicate' | 'constant' | 'cardinality' | 'skew';
  column: string | null;
  title: string;
  metric: string;
  detail: string;
}

export interface DatasetProfile {
  rowCount: number;
  columnCount: number;
  totalCells: number;
  missingCells: number;
  missingPercent: number;
  duplicateRowCount: number;
  duplicatePercent: number;
  completeRowCount: number;
  numericColumns: string[];
  categoricalColumns: string[];
  datetimeColumns: string[];
  booleanColumns: string[];
  textColumns: string[];
  columns: ColumnProfile[];
  correlationColumns: string[];
  correlationMatrix: number[][];
  topCorrelations: CorrelationPair[];
  issues: QualityIssue[];
}

export interface CleaningProposal {
  id: string;
  column: string;
  issue: string;
  strategy: string;
  rationale: string;
  estimatedImpact: string;
  riskLevel: 'low' | 'medium' | 'high';
  pythonSnippet: string;
  sqlSnippet: string;
  accepted: boolean;
}

export interface ChartRecommendation {
  title: string;
  chartType: 'histogram' | 'scatter' | 'bar' | 'missingness' | 'boxplot';
  xColumn: string;
  yColumn?: string;
  caption: string;
}

export interface PipelineFinding {
  headline: string;
  metric: string;
  columns: string[];
  explanation: string;
}

export interface AgentPipelineResult {
  executiveSummary: string;
  qualityVerdict: string;
  cleaningProposals: CleaningProposal[];
  keyFindings: PipelineFinding[];
  correlationInsights: string[];
  chartRecommendations: ChartRecommendation[];
  suggestedQuestions: string[];
  generatedAt: string;
  modelUsed: string;
}

export interface QaCitation {
  column: string;
  metric: string;
  value: string;
}

export interface AgentToolTrace {
  id: string;
  toolName:
    | 'profile_dataset'
    | 'inspect_data_quality'
    | 'propose_cleaning'
    | 'run_eda_and_chart'
    | 'train_ml_model';
  argsSummary: string;
  outcomeSummary: string;
}

export interface InlineChatChart {
  title: string;
  chartType: 'histogram' | 'scatter' | 'bar' | 'missingness';
  xLabel: string;
  yLabel: string;
  data: Array<Record<string, string | number>>;
  caption: string;
}

export interface InlineMlSummary {
  modelLabel: string;
  task: string;
  targetColumn: string;
  primaryMetricLabel: string;
  primaryMetricValue: string;
  summary: string;
}

export interface QaMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  plan?: AgentPlan;
  citations?: QaCitation[];
  caveats?: string[];
  followUpQuestions?: string[];
  toolTraces?: AgentToolTrace[];
  verification?: VerificationSummary;
  inlineChart?: InlineChatChart;
  inlineMl?: InlineMlSummary;
  sqlExecuted?: string;
  queryRowCount?: number;
  queryExecutionMs?: number;
  queryTruncated?: boolean;
  createdAt: string;
  error?: boolean;
}

export interface SavedRunRecord {
  id: string;
  ownerId: string;
  datasetName: string;
  rowCount: number;
  columnCount: number;
  missingPercent: number;
  duplicateRowCount: number;
  outlierColumnsCount: number;
  acceptedProposalsCount: number;
  acceptedCleaningSqlSteps: string[];
  executiveSummary: string;
  qualityVerdict: string;
  topCorrelationLabel: string;
  markdownReport: string;
  createdAt: string;
}
