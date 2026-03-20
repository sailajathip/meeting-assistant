import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { embed, cosineSimilarity } from './embeddings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.ELECTRON_DATA_PATH
  ? path.join(process.env.ELECTRON_DATA_PATH, 'data')
  : path.join(__dirname, '..', 'data');
const MEETINGS_FILE = path.join(DATA_DIR, 'meetings.json');

function ensureStorage() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(MEETINGS_FILE)) fs.writeFileSync(MEETINGS_FILE, JSON.stringify([]));
}

function loadMeetings() {
  ensureStorage();
  try {
    return JSON.parse(fs.readFileSync(MEETINGS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveMeetings(meetings) {
  ensureStorage();
  fs.writeFileSync(MEETINGS_FILE, JSON.stringify(meetings, null, 2));
}

// Overlapping chunks: 150-word windows with 50-word step so context at
// boundaries is not lost between adjacent chunks
function chunkTranscript(transcript) {
  const words = transcript.split(/\s+/);
  const chunks = [];
  const SIZE = 150;
  const STEP = 100;
  for (let i = 0; i < words.length; i += STEP) {
    const chunk = words.slice(i, i + SIZE).join(' ');
    if (chunk.trim()) chunks.push(chunk);
  }
  return chunks.length > 0 ? chunks : [transcript];
}

// ── TF-IDF fallback (used when embeddings not yet computed) ──────────────────
const STOP_WORDS = new Set([
  'the','and','for','are','but','not','you','all','can','had','her','was','one',
  'our','out','day','get','has','him','his','how','its','may','new','now','old',
  'see','two','way','who','did','man','she','too','use','that','this','with',
  'have','from','they','will','been','said','each','which','their','there',
  'were','about','would','these','other','into','also','just','like','more',
  'some','what','when','your','then','than','them','well','going',
]);

function tokenise(text) {
  return (text.toLowerCase().match(/\b[a-z][a-z0-9]{2,}\b/g) || [])
    .filter(t => !STOP_WORDS.has(t));
}

function buildIdf(corpusTokenArrays) {
  const N = corpusTokenArrays.length;
  const df = new Map();
  for (const tokens of corpusTokenArrays) {
    for (const term of new Set(tokens)) df.set(term, (df.get(term) || 0) + 1);
  }
  const idf = new Map();
  for (const [term, count] of df) {
    idf.set(term, Math.log((1 + N) / (1 + count)) + 1);
  }
  return idf;
}

function tfidfScore(queryTokens, docTokens, idf) {
  if (!queryTokens.length || !docTokens.length) return 0;
  let score = 0;
  for (const term of new Set(queryTokens)) {
    const termIdf = idf.get(term) || 0;
    if (!termIdf) continue;
    const count = docTokens.filter(t => t === term).length;
    if (!count) continue;
    score += termIdf * (count / docTokens.length);
  }
  return score;
}

// ── Store meeting with embeddings ─────────────────────────────────────────────
export async function storeMeeting(customerId, meetingId, transcript, summary) {
  const meetings = loadMeetings();
  const rawChunks = chunkTranscript(transcript);

  console.log(`[memory] Computing embeddings for ${rawChunks.length} chunks…`);
  const chunks = await Promise.all(
    rawChunks.map(async (text, i) => {
      const embedding = await embed(text); // null if model unavailable
      return { index: i, text, embedding };
    })
  );

  meetings.push({
    meetingId,
    customerId,
    timestamp: new Date().toISOString(),
    summary,
    transcript,
    chunks,
  });
  saveMeetings(meetings);
  console.log(`[memory] Stored meeting ${meetingId} (${chunks.length} chunks, embeddings: ${chunks[0]?.embedding ? 'yes' : 'no — TF-IDF fallback active'})`);
}

export function getMeeting(meetingId) {
  return loadMeetings().find(m => m.meetingId === meetingId) || null;
}

// ── RAG retrieval ─────────────────────────────────────────────────────────────
// Primary path: embed the query → cosine similarity against stored chunk embeddings
// Fallback:     TF-IDF for chunks that don't have embeddings (older meetings)
//
// Two-query strategy: if an extra focusQuery is provided (e.g. extracted signals),
// run a second retrieval targeted at it and merge results — this surfaces chunks
// that are topically relevant even if the main transcript query misses them.

export async function retrieveRelevantContext(customerId, query, topK = 5, focusQuery = null) {
  const meetings = loadMeetings();
  const customerMeetings = meetings.filter(m => m.customerId === customerId);
  if (!customerMeetings.length) return [];

  // Embed the query (and optional focus query) in parallel
  const [queryVec, focusVec] = await Promise.all([
    embed(query),
    focusQuery ? embed(focusQuery) : Promise.resolve(null),
  ]);

  // Build TF-IDF corpus as fallback for chunks without embeddings
  const allChunks = customerMeetings.flatMap(m => m.chunks);
  const hasAnyEmbedding = allChunks.some(c => c.embedding);
  let idf = null;
  let corpusTokenArrays = null;
  if (!hasAnyEmbedding || !queryVec) {
    corpusTokenArrays = allChunks.map(c => tokenise(c.text));
    idf = buildIdf(corpusTokenArrays);
  }

  const queryTokens = tokenise(query);
  const focusTokens = focusQuery ? tokenise(focusQuery) : [];
  let chunkIndex = 0;
  const scored = [];

  for (const meeting of customerMeetings) {
    for (const chunk of meeting.chunks) {
      let score = 0;

      if (chunk.embedding && queryVec) {
        // Primary: cosine similarity on dense embeddings
        const primaryScore = cosineSimilarity(queryVec, chunk.embedding);
        const focusScore   = focusVec ? cosineSimilarity(focusVec, chunk.embedding) : 0;
        // Weight: 60% primary query, 40% focus query (if provided)
        score = focusVec
          ? 0.6 * primaryScore + 0.4 * focusScore
          : primaryScore;
      } else {
        // Fallback: TF-IDF
        const docTokens = corpusTokenArrays?.[chunkIndex] || tokenise(chunk.text);
        const primaryScore = tfidfScore(queryTokens, docTokens, idf);
        const focusScore   = focusTokens.length ? tfidfScore(focusTokens, docTokens, idf) : 0;
        score = focusTokens.length
          ? 0.6 * primaryScore + 0.4 * focusScore
          : primaryScore;
      }

      if (score > 0) {
        scored.push({
          text: chunk.text,
          meetingId: meeting.meetingId,
          timestamp: meeting.timestamp,
          score,
        });
      }

      chunkIndex++;
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}

export function getMeetingHistory(customerId) {
  return loadMeetings()
    .filter(m => m.customerId === customerId)
    .map(({ meetingId, timestamp, summary }) => ({ meetingId, timestamp, summary }))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
}
