import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.ELECTRON_DATA_PATH
  ? path.join(process.env.ELECTRON_DATA_PATH, 'data')
  : path.join(__dirname, '..', 'data');
const MEETINGS_FILE = path.join(DATA_DIR, 'meetings.json');

// Ensure data directory and file exist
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

// Split transcript into ~200-word chunks for retrieval
function chunkTranscript(transcript) {
  const words = transcript.split(/\s+/);
  const chunks = [];
  for (let i = 0; i < words.length; i += 200) {
    chunks.push(words.slice(i, i + 200).join(' '));
  }
  return chunks.length > 0 ? chunks : [transcript];
}

// Simple keyword overlap score (0–1) between two strings
function keywordScore(a, b) {
  const tokenise = str =>
    new Set(str.toLowerCase().match(/\b\w{3,}\b/g) || []);
  const setA = tokenise(a);
  const setB = tokenise(b);
  if (!setA.size || !setB.size) return 0;
  let overlap = 0;
  for (const w of setA) if (setB.has(w)) overlap++;
  return overlap / Math.sqrt(setA.size * setB.size);
}

// Persist a completed meeting to disk
export function storeMeeting(customerId, meetingId, transcript, summary) {
  const meetings = loadMeetings();
  const chunks = chunkTranscript(transcript).map((text, i) => ({ index: i, text }));
  meetings.push({
    meetingId,
    customerId,
    timestamp: new Date().toISOString(),
    summary,
    chunks,
  });
  saveMeetings(meetings);
  console.log(`Stored meeting ${meetingId} (${chunks.length} chunks)`);
}

// Return the top-k most relevant chunks for a query, filtered by customerId
export function retrieveRelevantContext(customerId, query, topK = 5) {
  const meetings = loadMeetings();
  const scored = [];

  for (const meeting of meetings) {
    if (meeting.customerId !== customerId) continue;
    for (const chunk of meeting.chunks) {
      const score = keywordScore(query, chunk.text);
      if (score > 0) {
        scored.push({
          text: chunk.text,
          meetingId: meeting.meetingId,
          timestamp: meeting.timestamp,
          score,
        });
      }
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

// List all past meeting summaries for a customer (for display purposes)
export function getMeetingHistory(customerId) {
  return loadMeetings()
    .filter(m => m.customerId === customerId)
    .map(({ meetingId, timestamp, summary }) => ({ meetingId, timestamp, summary }))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
}
