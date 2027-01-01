import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  ALLOWED_AGENT_TOOLS,
  validateAgentPlan,
  type AgentPlan,
} from './src/agents/agentPlan.ts';
import {
  summarizeExecutedEvidence,
  validateOrchestrationDecision,
  type ToolExecutionRecord,
} from './src/agents/dynamicOrchestrator.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MODEL_NAME = 'gemini-helium';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your key in Settings > Secrets.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return { status: 503, message: raw };
  }
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      status: 403,
      message: 'API key error or permission denied. Please check your key in Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit or quota reached for the Gemini API. Please wait briefly and try again.',
    };
  }
  return {
    status: 500,
    message: raw || 'Failed to complete AI analysis request.',
  };
}

function safeParseJson<T>(rawText: string | undefined, label: string): T {
  if (!rawText || !rawText.trim()) {
    throw new Error(`Model returned empty output for ${label}.`);
  }
  const trimmed = rawText.trim();
  const stripped = trimmed
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '');
  return JSON.parse(stripped) as T;
}

const app = express();
app.use(express.json({ limit: '4mb' }));

app.post('/api/agent/pipeline', async (req, res) => {
  try {
    const context = req.body?.context;
    if (!context || !Array.isArray(context.columns)) {
      res.status(400).json({ error: 'Invalid dataset profile payload.' });
      return;
    }

    const ai = getGeminiClient();

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: [
        'You are a senior staff data scientist running a rigorous, read-only exploratory data analysis (EDA) pipeline on a tabular CSV dataset.',
        'Ground EVERY statement, metric, threshold, and cleaning step strictly in the exact profile JSON provided.',
        'Never invent columns, rows, or numbers that are not present in the provided JSON.',
        'Propose practical, non-destructive cleaning steps (with concise pandas Python and DuckDB SQL snippets) for real issues found: missing values, outliers, duplicates, constant columns, or heavy skew. If a column has no issue, do not invent one.',
        'CRITICAL for sqlSnippet: emit a SINGLE valid DuckDB SQL SELECT or WITH ... SELECT statement reading strictly from table `active_dataset`. NEVER emit UPDATE, DELETE, DROP, ALTER, ATTACH, COPY, PRAGMA, external file reads, or multi-statement scripts. Double-quote column names if needed. Example deduplication: `SELECT DISTINCT * FROM active_dataset`. Example median imputation: `SELECT * REPLACE (COALESCE("col", (SELECT MEDIAN("col") FROM active_dataset)) AS "col") FROM active_dataset`.',
        'For correlationInsights, cite exact column names and exact Pearson r values from topCorrelations.',
        'For chartRecommendations, choose 3 to 5 high-signal charts referencing real column names from columns.',
        'For suggestedQuestions, write 4 concise, analytical questions a user could ask next about this specific dataset.',
        'Keep writing crisp, factual, executive-ready, and free of hype.',
      ].join(' '),
      input: `Analyze this computed dataset profile and return the complete structured EDA pipeline JSON:\n\n${JSON.stringify(context)}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            executiveSummary: { type: 'string' },
            qualityVerdict: { type: 'string' },
            cleaningProposals: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  column: { type: 'string' },
                  issue: { type: 'string' },
                  strategy: { type: 'string' },
                  rationale: { type: 'string' },
                  estimatedImpact: { type: 'string' },
                  riskLevel: { type: 'string', enum: ['low', 'medium', 'high'] },
                  pythonSnippet: { type: 'string' },
                  sqlSnippet: { type: 'string' },
                },
                required: [
                  'id',
                  'column',
                  'issue',
                  'strategy',
                  'rationale',
                  'estimatedImpact',
                  'riskLevel',
                  'pythonSnippet',
                  'sqlSnippet',
                ],
              },
            },
            keyFindings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  headline: { type: 'string' },
                  metric: { type: 'string' },
                  columns: { type: 'array', items: { type: 'string' } },
                  explanation: { type: 'string' },
                },
                required: ['headline', 'metric', 'columns', 'explanation'],
              },
            },
            correlationInsights: {
              type: 'array',
              items: { type: 'string' },
            },
            chartRecommendations: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  chartType: {
                    type: 'string',
                    enum: ['histogram', 'scatter', 'bar', 'missingness', 'boxplot'],
                  },
                  xColumn: { type: 'string' },
                  yColumn: { type: 'string' },
                  caption: { type: 'string' },
                },
                required: ['title', 'chartType', 'xColumn', 'caption'],
              },
            },
            suggestedQuestions: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          required: [
            'executiveSummary',
            'qualityVerdict',
            'cleaningProposals',
            'keyFindings',
            'correlationInsights',
            'chartRecommendations',
            'suggestedQuestions',
          ],
        },
      },
    });

    const parsed = safeParseJson<Record<string, unknown>>(
      interaction.output_text,
      'EDA pipeline',
    );

    const rawProposals = Array.isArray(parsed.cleaningProposals)
      ? parsed.cleaningProposals
      : [];

    res.json({
      ...parsed,
      cleaningProposals: rawProposals.map((p: Record<string, unknown>, idx: number) => ({
        ...p,
        id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `prop_${idx + 1}`,
        accepted: false,
      })),
      generatedAt: new Date().toISOString(),
      modelUsed: MODEL_NAME,
    });
  } catch (err) {
    console.error('Pipeline error:', err);
    const { status, message } = formatGeminiError(err);
    res.status(status).json({ error: message });
  }
});

app.post('/api/agent/sql-qa', async (req, res) => {
  try {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    const schema = Array.isArray(req.body?.schema) ? req.body.schema : [];

    if (!question) {
      res.status(400).json({ error: 'Question cannot be empty.' });
      return;
    }
    if (schema.length === 0) {
      res.status(400).json({ error: 'DuckDB schema metadata is required.' });
      return;
    }

    const ai = getGeminiClient();

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: [
        'You generate a single read-only DuckDB SQL query to help answer a data science question against table `active_dataset`.',
        'Rules: output ONLY a single SELECT or WITH ... SELECT statement.',
        'Use exact column names from the provided schema, double-quoted if they contain spaces or special characters.',
        'Never emit INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, ATTACH, COPY, PRAGMA, SET, external reads, or semicolons separating statements.',
        'Include an explicit LIMIT (<= 200) for row-level queries. Prefer aggregations (COUNT, AVG, MEDIAN, MIN, MAX, CORR, GROUP BY) when summarizing.',
      ].join(' '),
      input: `Table: active_dataset\nSchema:\n${JSON.stringify(schema)}\n\nQuestion: ${question}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            sql: { type: 'string' },
            reasoning: { type: 'string' },
          },
          required: ['sql', 'reasoning'],
        },
      },
    });

    const parsed = safeParseJson<{ sql: string; reasoning: string }>(
      interaction.output_text,
      'SQL Q&A generation',
    );
    res.json(parsed);
  } catch (err) {
    console.error('SQL Q&A generation error:', err);
    const { status, message } = formatGeminiError(err);
    res.status(status).json({ error: message });
  }
});

const AGENT_TOOLS = [
  {
    type: 'function' as const,
    name: 'profile_dataset',
    description:
      'Inspect the uploaded dataset schema, column names, inferred types, row count, missing percentages, unique counts, and sample values.',
    parameters: {
      type: 'object',
      properties: {
        focus_columns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of columns to focus on; leave empty for full dataset.',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'inspect_data_quality',
    description:
      'Detect missing values, duplicate rows, IQR/Z-score outliers, constant columns, high-cardinality IDs, and skewed distributions.',
    parameters: {
      type: 'object',
      properties: {
        severity_filter: {
          type: 'string',
          enum: ['all', 'high', 'medium'],
          description: 'Filter flagged data-quality issues by minimum severity.',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'propose_cleaning',
    description:
      'Generate safe, non-destructive cleaning SQL recommendations (without modifying the original dataset) for detected quality issues.',
    parameters: {
      type: 'object',
      properties: {
        issue_focus: {
          type: 'string',
          description: 'Short description of what to clean, e.g. duplicates, missing values, or outliers.',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'run_eda_and_chart',
    description:
      'Compute real summary statistics/correlations and generate a chart (histogram, scatter, bar, or missingness) from the active dataset.',
    parameters: {
      type: 'object',
      properties: {
        chart_type: {
          type: 'string',
          enum: ['histogram', 'scatter', 'bar', 'missingness'],
          description: 'Chart type to generate.',
        },
        x_column: {
          type: 'string',
          description: 'Primary column name from the dataset.',
        },
        y_column: {
          type: 'string',
          description: 'Optional secondary numeric column name for scatter plots.',
        },
      },
      required: ['chart_type'],
    },
  },
  {
    type: 'function' as const,
    name: 'train_ml_model',
    description:
      'Suggest the best machine learning algorithm and train a real model with an 80/20 train/test split on the uploaded dataset to make predictions.',
    parameters: {
      type: 'object',
      properties: {
        target_column: {
          type: 'string',
          description: 'Exact column name to predict.',
        },
        model_kind: {
          type: 'string',
          enum: [
            'auto',
            'ridge_linear_regression',
            'logistic_regression',
            'knn_regressor',
            'knn_classifier',
          ],
          description: 'Use "auto" to pick the recommended model based on target type.',
        },
      },
      required: ['target_column'],
    },
  },
];

app.post('/api/agent/plan', async (req, res) => {
  try {
    const userMessage =
      typeof req.body?.userMessage === 'string' ? req.body.userMessage.trim() : '';
    const schemaSummary = (req.body?.schemaSummary ?? {}) as {
      datasetName?: string;
      rowCount?: number;
      columnCount?: number;
      missingPercent?: number;
      duplicateRowCount?: number;
      columns?: Array<{ name?: string; type?: string; missingPercent?: number; uniqueCount?: number }>;
    };

    if (!userMessage) {
      res.status(400).json({ error: 'userMessage is required.' });
      return;
    }

    const schemaColumns = Array.isArray(schemaSummary.columns)
      ? schemaSummary.columns
          .map((c) => (typeof c?.name === 'string' ? c.name : ''))
          .filter(Boolean)
      : [];

    const ai = getGeminiClient();

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: [
        'You are the planning module for Datum, a beginner-friendly AI Data Science Assistant.',
        'Decide whether the user request needs a multi-step analysis plan before tool execution.',
        'Set needsPlan = false for simple greetings, single fact lookups, or basic schema listing questions.',
        'Set needsPlan = true for complex, multi-step, analytical, cleaning, plotting, auditing, or ML prediction requests.',
        `CRITICAL: Only reference tools from this exact allowlist: ${ALLOWED_AGENT_TOOLS.join(', ')}. Never invent any other tool name.`,
        'CRITICAL: Ground every targetColumns reference strictly in the provided dataset schema columns. Never invent column names that are not in the schema.',
        'Return 1 to 6 concise, ordered steps explaining what each step does and why it is needed.',
        `Dataset schema overview: ${JSON.stringify(schemaSummary)}`,
      ].join(' '),
      input: `Create a structured JSON analysis plan for this user request:\n\n${userMessage}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            planId: { type: 'string' },
            needsPlan: { type: 'boolean' },
            objective: { type: 'string' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  description: { type: 'string' },
                  toolName: {
                    type: 'string',
                    enum: [...ALLOWED_AGENT_TOOLS],
                  },
                  reason: { type: 'string' },
                  targetColumns: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                },
                required: ['description', 'toolName', 'reason'],
              },
            },
          },
          required: ['planId', 'needsPlan', 'objective', 'steps'],
        },
      },
    });

    const parsed = safeParseJson<Record<string, unknown>>(
      interaction.output_text,
      'agent analysis plan',
    );
    const validated = validateAgentPlan(parsed, schemaColumns, userMessage);

    if (!validated.valid || !validated.plan) {
      res.status(422).json({
        valid: false,
        error: validated.error || 'Generated plan failed validation.',
        warnings: validated.warnings,
      });
      return;
    }

    res.json({
      valid: true,
      needsPlan: validated.plan.needsPlan,
      plan: validated.plan,
      warnings: validated.warnings,
    });
  } catch (err) {
    console.error('Plan error:', err);
    const { status, message } = formatGeminiError(err);
    res.status(status).json({ error: message });
  }
});

app.post('/api/agent/decide', async (req, res) => {
  try {
    const userMessage =
      typeof req.body?.userMessage === 'string' ? req.body.userMessage.trim() : '';
    const schemaSummary = (req.body?.schemaSummary ?? {}) as {
      datasetName?: string;
      rowCount?: number;
      columnCount?: number;
      missingPercent?: number;
      duplicateRowCount?: number;
      columns?: Array<{ name?: string; type?: string; missingPercent?: number; uniqueCount?: number }>;
    };
    const plan = req.body?.plan as AgentPlan | undefined;
    const executedHistory = Array.isArray(req.body?.executedHistory)
      ? (req.body.executedHistory as ToolExecutionRecord[])
      : [];
    const replaySteps = Array.isArray(req.body?.replaySteps) ? req.body.replaySteps : [];
    const round = typeof req.body?.round === 'number' ? req.body.round : 1;
    const remainingCalls =
      typeof req.body?.remainingCalls === 'number' ? req.body.remainingCalls : 1;

    if (!userMessage) {
      res.status(400).json({ error: 'userMessage is required.' });
      return;
    }

    const schemaColumns = Array.isArray(schemaSummary.columns)
      ? schemaSummary.columns
          .map((c) => (typeof c?.name === 'string' ? c.name : ''))
          .filter(Boolean)
      : [];

    const ai = getGeminiClient();

    const planSummaryText =
      plan && plan.steps.length > 0
        ? plan.steps
            .map(
              (s) =>
                `${s.id} (${s.order}. [${s.status}${s.adaptive ? ', adaptive' : ''}] ${s.toolName}): ${s.description}${
                  s.targetColumns?.length ? ` [cols: ${s.targetColumns.join(', ')}]` : ''
                }${s.outcomeSummary ? ` -> ${s.outcomeSummary}` : ''}`,
            )
            .join('\n')
        : 'No planned steps.';

    const evidenceText = summarizeExecutedEvidence(executedHistory);

    const compactReplay = replaySteps
      .filter((s: Record<string, unknown>) => s?.type === 'function_result')
      .slice(-6)
      .map((s: Record<string, unknown>) => ({
        tool: s.name,
        result:
          typeof s.result === 'string' ? s.result.slice(0, 1200) : JSON.stringify(s.result ?? {}).slice(0, 1200),
      }));

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: [
        'You are the dynamic tool orchestrator for Datum, an AI Data Science Assistant.',
        'Evaluate the ACTUAL intermediate tool results and decide the SINGLE best next action. Do NOT blindly follow the original plan order.',
        'Choose one action:',
        '- "execute": run ONE existing tool next (may reorder planned steps or add a bounded adaptive step if intermediate findings justify it).',
        '- "skip": skip one or more PENDING planned step IDs that are no longer necessary based on actual findings.',
        '- "finish": stop calling tools when enough real evidence exists to answer the user accurately.',
        `CRITICAL: Only use tool names from this exact allowlist: ${ALLOWED_AGENT_TOOLS.join(', ')}.`,
        'CRITICAL: Only reference real column names from schemaSummary.columns.',
        'Avoid repeating any tool that already succeeded with identical arguments.',
        'Avoid calling train_ml_model when rowCount < 15 or there are fewer than 2 numeric columns.',
        'Always provide a concise plain-English reason explaining why this decision makes sense given the actual intermediate results.',
        `Round ${round}. Remaining tool-call budget: ${remainingCalls}.`,
        `Dataset schema: ${JSON.stringify(schemaSummary)}`,
      ].join(' '),
      input: [
        `User objective: ${userMessage}`,
        `Current plan state:\n${planSummaryText}`,
        `Executed tool history:\n${evidenceText}`,
        compactReplay.length > 0
          ? `Recent tool outputs JSON:\n${JSON.stringify(compactReplay)}`
          : 'No tool outputs yet.',
        'Return the next orchestration decision JSON.',
      ].join('\n\n'),
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['execute', 'skip', 'finish'] },
            reason: { type: 'string' },
            toolName: { type: 'string', enum: [...ALLOWED_AGENT_TOOLS] },
            argumentsJson: { type: 'string' },
            targetStepId: { type: 'string' },
            skipStepIds: { type: 'array', items: { type: 'string' } },
            skipReason: { type: 'string' },
            adaptive: { type: 'boolean' },
            evidenceSummary: { type: 'string' },
          },
          required: ['action', 'reason'],
        },
      },
    });

    const parsed = safeParseJson<Record<string, unknown>>(
      interaction.output_text,
      'dynamic orchestration decision',
    );

    let parsedArgs: Record<string, unknown> | undefined;
    if (typeof parsed.argumentsJson === 'string' && parsed.argumentsJson.trim()) {
      try {
        const obj = JSON.parse(parsed.argumentsJson);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsedArgs = obj as Record<string, unknown>;
        } else {
          res.status(422).json({
            valid: false,
            error: 'argumentsJson must decode to a JSON object.',
            warnings: [],
          });
          return;
        }
      } catch {
        res.status(422).json({
          valid: false,
          error: 'argumentsJson contained invalid JSON.',
          warnings: [],
        });
        return;
      }
    }

    const decisionCandidate = {
      ...parsed,
      ...(parsedArgs !== undefined ? { arguments: parsedArgs } : {}),
    };

    const validated = validateOrchestrationDecision(decisionCandidate, {
      schemaColumns,
      plan,
      executedHistory,
      round,
    });

    if (!validated.valid || !validated.decision) {
      res.status(422).json({
        valid: false,
        error: validated.error || 'Orchestration decision failed validation.',
        warnings: validated.warnings,
      });
      return;
    }

    res.json({
      valid: true,
      decision: validated.decision,
      warnings: validated.warnings,
    });
  } catch (err) {
    console.error('Decide error:', err);
    const { status, message } = formatGeminiError(err);
    res.status(status).json({ error: message });
  }
});

app.post('/api/agent/orchestrate', async (req, res) => {
  try {
    const userMessage =
      typeof req.body?.userMessage === 'string' ? req.body.userMessage.trim() : '';
    const schemaSummary = req.body?.schemaSummary;
    const replaySteps = Array.isArray(req.body?.replaySteps) ? req.body.replaySteps : null;
    const plan = req.body?.plan as AgentPlan | undefined;
    const forceFinalSummary = Boolean(req.body?.forceFinalSummary);
    const limitReached = Boolean(req.body?.limitReached);

    if (!userMessage) {
      res.status(400).json({ error: 'userMessage is required.' });
      return;
    }

    const ai = getGeminiClient();
    const planContext =
      plan && plan.needsPlan && Array.isArray(plan.steps) && plan.steps.length > 0
        ? `Current analysis plan (${plan.planId}) — Objective: "${plan.objective}". Steps: ${plan.steps
            .map((s) => `${s.order}. [${s.status}] ${s.toolName}: ${s.description}`)
            .join(' | ')}. You may adjust or skip subsequent tool calls based on actual results from earlier steps.`
        : '';

    const summaryConstraint = forceFinalSummary
      ? `IMPORTANT: ${
          limitReached ? 'The maximum tool execution limit has been reached. ' : ''
        }Do NOT request any more tools. Write a clear, plain-English final answer strictly summarizing the ACTUAL tool outputs observed so far. Explicitly mention any tool failures and note that the execution limit was reached with remaining steps skipped if applicable.`
      : '';

    const systemInstruction = [
      'You are Datum, a friendly beginner-focused AI Data Science Assistant Agent.',
      'You have real tools for profiling datasets, inspecting data quality, proposing non-destructive cleaning steps, running EDA & generating charts, and training real machine learning models.',
      `Only use tools from this allowlist: ${ALLOWED_AGENT_TOOLS.join(', ')}.`,
      'Decide which tool(s) to call based on the user request and prior tool results. Never fabricate numbers or claim a step succeeded if a tool returned an error.',
      'Never modify or delete the original uploaded dataset — cleaning is always proposed for user confirmation.',
      'When you give your final answer, explain EVERY actual result in clear, simple English that a student or beginner can easily understand, citing the exact column names and exact metrics returned by the tools — not merely repeating the proposed plan.',
      planContext,
      summaryConstraint,
      `Current dataset schema overview: ${JSON.stringify(schemaSummary ?? {})}`,
    ]
      .filter(Boolean)
      .join(' ');

    // Stateless multi-turn tool loop (store: false) so raw user inputs stay ephemeral
    const input = replaySteps
      ? replaySteps
      : [{ type: 'user_input', content: [{ type: 'text', text: userMessage }] }];

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: systemInstruction,
      input,
      ...(forceFinalSummary ? {} : { tools: AGENT_TOOLS }),
    });

    if (!forceFinalSummary) {
      const functionCalls = (interaction.steps ?? []).filter(
        (step): step is Extract<typeof step, { type: 'function_call' }> =>
          step.type === 'function_call',
      );

      if (functionCalls.length > 0) {
        res.json({
          status: 'tool_calls',
          calls: functionCalls.map((c) => ({
            id: c.id,
            name: c.name,
            arguments: c.arguments ?? {},
          })),
          steps: interaction.steps ?? [],
        });
        return;
      }
    }

    res.json({
      status: 'final',
      answer:
        interaction.output_text?.trim() ||
        'I finished analyzing the dataset, but did not generate a summary message.',
      steps: interaction.steps ?? [],
    });
  } catch (err) {
    console.error('Orchestrate error:', err);
    const { status, message } = formatGeminiError(err);
    res.status(status).json({ error: message });
  }
});

app.post('/api/agent/qa', async (req, res) => {
  try {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    const context = req.body?.context;
    const queryResult = req.body?.queryResult;
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];

    if (!question) {
      res.status(400).json({ error: 'Question cannot be empty.' });
      return;
    }
    if (!context || !Array.isArray(context.columns)) {
      res.status(400).json({ error: 'Dataset profile context is required.' });
      return;
    }

    const ai = getGeminiClient();

    const conversationText = history
      .filter(
        (m: { role?: string; content?: string }) =>
          (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string',
      )
      .map((m: { role: string; content: string }) => `${m.role === 'user' ? 'User' : 'Analyst'}: ${m.content}`)
      .join('\n');

    const prompt = [
      `Dataset profile JSON (summary baseline):\n${JSON.stringify(context)}`,
      queryResult
        ? `Live local DuckDB query executed against active_dataset:\nSQL: ${queryResult.sql}\nRows returned: ${queryResult.rowCount} (execution ${queryResult.executionMs}ms)\nSample output JSON:\n${JSON.stringify((queryResult.rows ?? []).slice(0, 40))}`
        : '',
      conversationText ? `Recent conversation:\n${conversationText}` : '',
      `User question: ${question}`,
      'Answer concisely using exact metrics from the live DuckDB query output (when present) and the dataset profile. Populate citations with exact column names, metric names, and exact formatted values used in your answer. Note any truncation or data quality caveats clearly.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: [
        'You are a grounded data science Q&A analyst.',
        'Every numeric claim MUST come strictly from the provided live DuckDB query output or dataset profile JSON.',
        'Always cite exact column names, exact metric names (e.g., mean, median, missingPercent, iqrOutlierCount, Pearson r, SQL COUNT), and exact values.',
        'Never fabricate statistics or causal claims from correlation alone.',
      ].join(' '),
      input: prompt,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
            citations: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  column: { type: 'string' },
                  metric: { type: 'string' },
                  value: { type: 'string' },
                },
                required: ['column', 'metric', 'value'],
              },
            },
            caveats: {
              type: 'array',
              items: { type: 'string' },
            },
            followUpQuestions: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          required: ['answer', 'citations', 'caveats', 'followUpQuestions'],
        },
      },
    });

    const parsed = safeParseJson<{
      answer: string;
      citations: Array<{ column: string; metric: string; value: string }>;
      caveats: string[];
      followUpQuestions: string[];
    }>(interaction.output_text, 'Q&A response');

    res.json(parsed);
  } catch (err) {
    console.error('Q&A error:', err);
    const { status, message } = formatGeminiError(err);
    res.status(status).json({ error: message });
  }
});

async function startServer() {
  const PORT = Number(process.env.PORT || 3000);
  const distDir = path.resolve(__dirname, 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distDir);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Datum server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
