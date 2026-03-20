import Anthropic from '@anthropic-ai/sdk';
import { retrieveRelevantContext } from '../utils/meetingMemory.mjs';
import dotenv from 'dotenv';

dotenv.config();

const anthropic = new Anthropic({ apiKey: process.env.CLAUDE_API_KEY || 'no-key' });
const OLLAMA_BASE = process.env.OLLAMA_HOST || 'http://localhost:11434';

// ── Ollama (free, local) ───────────────────────────────────────────────────────

let _ollamaModel = null;

export async function getOllamaStatus() {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { available: false };
    const data = await res.json();
    const models = (data.models || []).map(m => m.name);
    const preferred = ['llama3.2', 'llama3.1', 'llama3', 'mistral', 'gemma2', 'qwen2.5'];
    _ollamaModel = models.find(m => preferred.some(p => m.startsWith(p))) || models[0] || null;
    return { available: !!_ollamaModel, model: _ollamaModel, models };
  } catch {
    return { available: false };
  }
}

async function ollamaText(systemPrompt, userPrompt, temperature = 0.3) {
  const status = await getOllamaStatus();
  if (!status.available) throw new Error('Ollama not running');
  const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: status.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      stream: false,
      options: { temperature },
    }),
  });
  if (!res.ok) throw new Error(`Ollama error: ${res.status}`);
  const data = await res.json();
  return data.message?.content || '';
}

// ── Unified LLM — tries Claude first, falls back to Ollama ───────────────────

async function llmText(systemPrompt, userPrompt, maxTokens = 1024, temperature = 0.3) {
  // Ollama first — free, local
  try {
    const text = await ollamaText(systemPrompt, userPrompt, temperature);
    if (text) return { text, provider: 'ollama' };
  } catch (err) {
    console.warn('[ai] Ollama unavailable, trying Claude:', err.message);
  }
  // Claude fallback — only if API key configured
  if (process.env.CLAUDE_API_KEY) {
    try {
      const response = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: maxTokens,
        temperature,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      });
      const block = response.content.find(b => b.type === 'text');
      if (block?.text) return { text: block.text, provider: 'claude' };
    } catch (err) {
      console.warn('[ai] Claude also failed:', err.message);
    }
  }
  throw new Error('No AI backend available. Start Ollama with: ollama serve');
}

// Bracket-depth aware JSON array extractor — regex fails when nested brackets exist
function extractJsonArray(text) {
  const start = text.indexOf('[');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']') { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}

// Sanitize loose JSON that LLMs (esp. Ollama) commonly produce:
// - Unquoted keys:   {point: "x"}  →  {"point": "x"}
// - Trailing commas: [{"a":1},]    →  [{"a":1}]
function sanitizeJson(str) {
  return str
    .replace(/([{,]\s*)(?!")([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g, '$1"$2"$3')  // quote bare keys
    .replace(/,(\s*[}\]])/g, '$1');                                            // strip trailing commas
}

function formatPastContext(contexts) {
  if (!contexts.length) return 'No past meetings on record for this customer.';
  return contexts
    .map(c => `[${new Date(c.timestamp).toLocaleDateString()} — meeting ${c.meetingId}]:\n${c.text}`)
    .join('\n\n---\n\n');
}

// ── Pass 1: Extract structured signals from the transcript ────────────────────
// This forces the model to read carefully before suggesting, grounding all output
// in specific utterances rather than generating generic advice.

async function extractSignals(transcript) {
  // Truncate to last 1200 chars — enough signal without bloating the prompt
  const excerpt = transcript.slice(-1200);

  const system = `Extract structured signals from a meeting transcript. Respond with ONLY compact valid JSON, no markdown.`;

  const user = `TRANSCRIPT:
${excerpt}

Reply with ONLY this JSON (empty arrays if nothing found, no extra keys):
{"topics":[],"customerQuestions":[],"painPoints":[],"objections":[],"commitments":[],"unresolved":[],"phase":"discovery"}`;

  try {
    const { text, provider } = await llmText(system, user, 1000, 0.1);
    console.log(`[ai] signal extraction via ${provider}`);
    const start = text.indexOf('{');
    const end   = text.lastIndexOf('}');
    if (start !== -1 && end > start) return JSON.parse(sanitizeJson(text.slice(start, end + 1)));
  } catch (err) {
    console.warn('[ai] signal extraction failed, continuing without:', err.message);
  }
  return null;
}

// ── Public functions ───────────────────────────────────────────────────────────

export async function generateNextSteps(customerId, recentTranscript, customerName = 'Customer') {
  // Run signal extraction in parallel with a first-pass retrieval on the raw transcript
  const [signals, pastContext] = await Promise.all([
    extractSignals(recentTranscript),
    retrieveRelevantContext(customerId, recentTranscript, 4),
  ]);

  // Build a focused query from the richest signals: unresolved items + customer questions + pain points
  // This is the "focus vector" for the second RAG retrieval pass
  const focusQuery = signals
    ? [
        ...(signals.unresolved || []),
        ...(signals.customerQuestions || []),
        ...(signals.painPoints || []),
      ].join(' ')
    : null;

  // Second retrieval pass using the focused signal query — finds semantically related
  // past context even when exact keywords differ (RAG two-query merge)
  const extraContext = focusQuery
    ? await retrieveRelevantContext(customerId, recentTranscript, 5, focusQuery)
    : pastContext;

  // Merge and deduplicate, keep top 5 by score
  const seen = new Set();
  const allContext = [...pastContext, ...extraContext]
    .filter(c => { if (seen.has(c.text)) return false; seen.add(c.text); return true; })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  const mergedPastText = formatPastContext(allContext);

  const signalBlock = signals
    ? `MEETING SIGNALS (phase: ${signals.phase || 'unknown'}):
- Topics: ${(signals.topics || []).join('; ') || 'none'}
- Customer questions: ${(signals.customerQuestions || []).join(' | ') || 'none'}
- Pain points: ${(signals.painPoints || []).join(' | ') || 'none'}
- Objections: ${(signals.objections || []).join(' | ') || 'none'}
- Unresolved: ${(signals.unresolved || []).join(' | ') || 'none'}`
    : `RECENT TRANSCRIPT:\n${recentTranscript.slice(-800)}`;

  const system = `You are a sales advisor in a live customer meeting. Respond with ONLY a JSON array, no markdown, no prose.`;

  const user = `Meeting with ${customerName}.

${signalBlock}

PAST MEETING CONTEXT:
${mergedPastText}

Suggest 3 specific things to say or ask RIGHT NOW. Each must be grounded in the transcript above, not generic.
If past context is relevant, mention the date it was discussed.

Respond with ONLY: [{"point":"...","reason":"..."},{"point":"...","reason":"..."},{"point":"...","reason":"..."}]`;

  try {
    const { text, provider } = await llmText(system, user, 1024, 0.4);
    console.log(`[ai] suggestions via ${provider}`);
    const raw = extractJsonArray(text);
    if (raw) return JSON.parse(sanitizeJson(raw));
  } catch (err) {
    console.error('generateNextSteps error:', err.message);
  }
  return [];
}

export async function answerQuestion(customerId, question, recentTranscript) {
  // RAG: embed the question AND the recent transcript as a secondary signal,
  // then merge so we surface both question-specific and conversation-context chunks
  const [pastContext, transcriptContext] = await Promise.all([
    retrieveRelevantContext(customerId, question, 5),
    recentTranscript
      ? retrieveRelevantContext(customerId, recentTranscript.slice(-1000), 3, question)
      : Promise.resolve([]),
  ]);

  const seen = new Set();
  const merged = [...pastContext, ...transcriptContext]
    .filter(c => { if (seen.has(c.text)) return false; seen.add(c.text); return true; })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  const pastContextText = formatPastContext(merged);

  const system = `You are a knowledgeable advisor supporting someone in a live customer meeting.
Be direct and concise. Always ground your answer in specifics — quote from context when you can.
If this topic came up in a past meeting, say so explicitly with the date.`;

  const user = `CURRENT MEETING TRANSCRIPT (recent):
${recentTranscript || '(no transcript yet)'}

QUESTION:
${question}

RELEVANT CONTEXT FROM PAST MEETINGS:
${pastContextText}

Answer the question concisely. Structure:
1. Direct answer (1-2 sentences)
2. If past context is relevant: "In your [date] meeting, [what was discussed]"
3. Suggested follow-up action if applicable`;

  try {
    const { text, provider } = await llmText(system, user, 800, 0.3);
    console.log(`[ai] answer via ${provider}`);
    return text;
  } catch (err) {
    console.error('answerQuestion error:', err.message);
    return 'Could not generate an answer. Make sure Ollama is running or add Claude API credits.';
  }
}

export async function generateMeetingSummary(fullTranscript) {
  // Extract signals first to guide a more structured summary
  const signals = await extractSignals(fullTranscript.slice(-6000));

  const signalHint = signals
    ? `(Detected phase: ${signals.phase}. Key topics: ${(signals.topics || []).join(', ')})`
    : '';

  const system = `You are an expert meeting analyst. Be structured, specific, and concise. ${signalHint}`;

  const user = `Summarise this meeting transcript. Use these exact sections:

**Key Decisions Made**
(list decisions with context)

**Action Items**
(format: [Owner] — [Action] — [Deadline if mentioned])

**Customer Questions & Answers**
(list questions raised and how/whether they were answered)

**Open Issues & Unresolved Topics**
(things brought up but not fully resolved)

**Agreed Next Steps**
(concrete next steps both sides committed to)

TRANSCRIPT:
${fullTranscript}`;

  try {
    const { text, provider } = await llmText(system, user, 2048, 0.2);
    console.log(`[ai] summary via ${provider}`);
    return text;
  } catch (err) {
    console.error('generateMeetingSummary error:', err.message);
    return '';
  }
}
