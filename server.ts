import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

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
        'Propose practical, non-destructive cleaning steps (with concise pandas Python and SQL snippets) for real issues found: missing values, outliers, duplicates, constant columns, or heavy skew. If a column has no issue, do not invent one.',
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
        accepted: p.riskLevel === 'low',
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

app.post('/api/agent/qa', async (req, res) => {
  try {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    const context = req.body?.context;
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
      `Dataset profile JSON (single source of truth):\n${JSON.stringify(context)}`,
      conversationText ? `Recent conversation:\n${conversationText}` : '',
      `User question: ${question}`,
      'Answer concisely using exact metrics from the dataset profile. Populate citations with exact column names, metric names, and exact formatted values used in your answer. If a question cannot be answered strictly from the summary profile (for example, requiring unaggregated row-level filtering not present), state that clearly in caveats.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      store: false,
      system_instruction: [
        'You are a grounded data science Q&A analyst.',
        'Every numeric claim MUST come strictly from the provided dataset profile JSON.',
        'Always cite exact column names, exact metric names (e.g., mean, median, missingPercent, iqrOutlierCount, Pearson r), and exact values.',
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
