import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createServer } from 'http';
import fs, { writeFileSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import multer from 'multer';
import { generateNextSteps, answerQuestion, generateMeetingSummary, getOllamaStatus } from './services/claudeAssistant.mjs';
import { storeMeeting, getMeetingHistory, getMeeting } from './utils/meetingMemory.mjs';

dotenv.config();

// ── Shared setup ──────────────────────────────────────────────────────────────
const require   = createRequire(import.meta.url);
const ffmpegBin = require('ffmpeg-static');
const upload    = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// Language name → ISO 639-1 (for whisper.cpp -l flag)
const LANG_TO_ISO = {
  english: 'en', hindi: 'hi', spanish: 'es', french: 'fr', german: 'de',
  arabic: 'ar', chinese: 'zh', japanese: 'ja', korean: 'ko', portuguese: 'pt',
  russian: 'ru', italian: 'it', dutch: 'nl', turkish: 'tr', tamil: 'ta',
  telugu: 'te', marathi: 'mr', bengali: 'bn', gujarati: 'gu', punjabi: 'pa',
  urdu: 'ur',
};

// ── Primary: nodejs-whisper (whisper.cpp, Metal GPU, whisper-medium) ──────────
let _nodewhisper = null; // false = unavailable, fn = ready

async function getNodeWhisper() {
  if (_nodewhisper !== null) return _nodewhisper;
  try {
    const mod = await import('nodejs-whisper');
    _nodewhisper = mod.nodewhisper;
    console.log('[whisper.cpp] native engine ready (Metal GPU + whisper-medium)');
  } catch (e) {
    _nodewhisper = false;
    console.warn('[whisper.cpp] not available, using @xenova fallback:', e.message);
  }
  return _nodewhisper;
}

// Convert audio buffer → 16 kHz mono WAV file for whisper.cpp
function audioBufToWav(inputBuf, inputExt) {
  const tmpIn  = path.join(tmpdir(), `ma-in-${Date.now()}.${inputExt}`);
  const tmpOut = path.join(tmpdir(), `ma-wav-${Date.now()}.wav`);
  writeFileSync(tmpIn, inputBuf);
  try {
    execFileSync(ffmpegBin, ['-y', '-i', tmpIn, '-ar', '16000', '-ac', '1', tmpOut], { stdio: 'pipe' });
  } finally {
    try { unlinkSync(tmpIn); } catch {}
  }
  return tmpOut; // caller must delete
}

// Strip [HH:MM:SS.mmm --> HH:MM:SS.mmm] timestamp markers from whisper.cpp output
function stripTimestamps(text) {
  return (text || '')
    .replace(/\[\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}\]\s*/g, '')
    .replace(/\n+/g, ' ')
    .trim();
}

// Warmup: load native engine on server start
getNodeWhisper().catch(() => {});

// ── Fallback: @xenova/transformers whisper-base (pure JS, offline) ────────────
let _transcriber = null;
let _modelLoading = false;

async function getTranscriber() {
  if (_transcriber) return _transcriber;
  if (_modelLoading) {
    while (_modelLoading) await new Promise(r => setTimeout(r, 200));
    return _transcriber;
  }
  _modelLoading = true;
  try {
    console.log('[whisper-js] Loading fallback model…');
    const { pipeline } = await import('@xenova/transformers');
    _transcriber = await pipeline('automatic-speech-recognition', 'Xenova/whisper-base', { quantized: true });
    console.log('[whisper-js] Fallback model ready.');
  } finally {
    _modelLoading = false;
  }
  return _transcriber;
}

// Only warm up JS fallback if native engine fails
getNodeWhisper().then(fn => { if (!fn) getTranscriber().catch(() => {}); });

// Convert audio buffer → Float32 PCM (for @xenova fallback)
function audioBufToFloat32(inputBuf, inputExt) {
  const tmpIn  = path.join(tmpdir(), `ma-in-${Date.now()}.${inputExt}`);
  const tmpOut = path.join(tmpdir(), `ma-out-${Date.now()}.raw`);
  try {
    writeFileSync(tmpIn, inputBuf);
    execFileSync(ffmpegBin, ['-y', '-i', tmpIn, '-ar', '16000', '-ac', '1', '-f', 'f32le', tmpOut], { stdio: 'pipe' });
    const raw = readFileSync(tmpOut);
    return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  } finally {
    try { unlinkSync(tmpIn); } catch {}
    try { unlinkSync(tmpOut); } catch {}
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── SSE clients ───────────────────────────────────────────────────────────────
const sseClients = [];

function broadcastEvent(data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) client.write(payload);
}

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 30000);
  sseClients.push(res);
  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.splice(sseClients.indexOf(res), 1);
  });
});


// ── Model status ──────────────────────────────────────────────────────────────
app.get('/api/model-status', async (_req, res) => {
  const native = await getNodeWhisper();
  res.json({
    ready: !!native || !!_transcriber,
    loading: !native && _modelLoading,
    engine: native ? 'whisper.cpp/medium' : (_transcriber ? 'whisper-base' : null),
  });
});

// ── Transcribe — whisper.cpp (Metal GPU) first, @xenova fallback ──────────────
app.post('/api/transcribe', upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file' });
  const langName = req.body.language && req.body.language !== 'auto' ? req.body.language : null;
  const iso      = langName ? (LANG_TO_ISO[langName] || langName) : 'auto';
  const ext      = (req.file.mimetype || '').includes('ogg') ? 'ogg' : 'webm';

  // 1. nodejs-whisper (whisper.cpp, Metal GPU, whisper-medium) — fast + accurate
  const nodeWhisper = await getNodeWhisper();
  if (nodeWhisper) {
    let wavPath = null;
    try {
      wavPath = audioBufToWav(req.file.buffer, ext);
      const raw = await nodeWhisper(wavPath, {
        modelName: 'medium',
        autoDownloadModelName: 'medium',
        removeWavFileAfterTranscription: true,
        whisperOptions: { outputInText: true, wordTimestamps: false, language: iso },
      });
      wavPath = null; // already removed by the option above
      const text = stripTimestamps(raw);
      console.log(`[whisper.cpp] "${text}"`);
      return res.json({ transcript: text, provider: 'whisper.cpp/medium' });
    } catch (err) {
      console.warn('[whisper.cpp] failed, falling back to @xenova:', err.message);
    } finally {
      // Clean up if removeWavFileAfterTranscription didn't fire
      if (wavPath) {
        try { unlinkSync(wavPath); } catch {}
        for (const s of ['.txt', '.srt', '.vtt']) try { unlinkSync(wavPath.replace('.wav', s)); } catch {}
      }
    }
  }

  // 2. @xenova/transformers whisper-base (pure JS, offline fallback)
  try {
    const t       = await getTranscriber();
    const float32 = audioBufToFloat32(req.file.buffer, ext);
    if (float32.length < 1600) return res.json({ transcript: '' });
    const opts = { return_timestamps: false, task: 'transcribe', chunk_length_s: 30 };
    if (langName) opts.language = langName;
    console.log(`[whisper-js] transcribing, samples: ${float32.length}`);
    const result = await t(float32, opts);
    console.log(`[whisper-js] "${result.text}"`);
    res.json({ transcript: result.text || '', provider: 'whisper-base' });
  } catch (err) {
    console.error('[transcribe] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── AI backend status ────────────────────────────────────────────────────────
app.get('/api/ai-status', async (_req, res) => {
  const ollama = await getOllamaStatus();
  const claudeKey = !!process.env.CLAUDE_API_KEY;
  res.json({ ollama, claudeKey });
});

// ── Core API routes ───────────────────────────────────────────────────────────

app.post('/api/suggestions', async (req, res) => {
  const { customerId, customerName, recentTranscript } = req.body;
  if (!customerId || !recentTranscript) {
    return res.status(400).json({ error: 'customerId and recentTranscript are required' });
  }
  try {
    const suggestions = await generateNextSteps(customerId, recentTranscript, customerName);
    res.json({ suggestions });
  } catch (err) {
    console.error('suggestions error:', err.message);
    res.status(500).json({ error: 'Failed to generate suggestions' });
  }
});

app.post('/api/ask', async (req, res) => {
  const { customerId, question, recentTranscript = '' } = req.body;
  if (!customerId || !question) {
    return res.status(400).json({ error: 'customerId and question are required' });
  }
  try {
    const answer = await answerQuestion(customerId, question, recentTranscript);
    res.json({ answer });
  } catch (err) {
    console.error('ask error:', err.message);
    res.status(500).json({ error: 'Failed to answer question' });
  }
});

app.post('/api/save-meeting', async (req, res) => {
  const { customerId, meetingId, transcript } = req.body;
  if (!customerId || !meetingId || !transcript) {
    return res.status(400).json({ error: 'customerId, meetingId, and transcript are required' });
  }
  try {
    const summary = await generateMeetingSummary(transcript);
    await storeMeeting(customerId, meetingId, transcript, summary);
    broadcastEvent({ type: 'meeting-saved', meetingId, summary });
    res.json({ success: true, summary });
  } catch (err) {
    console.error('save-meeting error:', err.message);
    res.status(500).json({ error: 'Failed to save meeting' });
  }
});

app.get('/api/history/:customerId', (req, res) => {
  const history = getMeetingHistory(req.params.customerId);
  res.json({ history });
});

app.get('/api/meeting/:meetingId', (req, res) => {
  const meeting = getMeeting(req.params.meetingId);
  if (!meeting) return res.status(404).json({ error: 'Meeting not found' });
  // Reconstruct transcript from chunks if full transcript wasn't stored (older meetings)
  if (!meeting.transcript && meeting.chunks) {
    meeting.transcript = meeting.chunks.map(c => c.text).join(' ');
  }
  res.json(meeting);
});

// ── Web settings page (used when not running in Electron) ────────────────────
app.get('/web-settings', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Meeting Assistant — Settings</title>
  <style>
    *{box-sizing:border-box} body{font-family:Arial,sans-serif;background:#f5f5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;margin:0}
    .card{background:#fff;border-radius:10px;padding:32px;max-width:440px;width:100%;box-shadow:0 4px 20px rgba(0,0,0,.1)}
    h2{margin:0 0 6px} p{color:#555;font-size:.9rem;margin:0 0 20px}
    label{display:block;font-size:.85rem;font-weight:bold;margin-bottom:5px;color:#333}
    input{width:100%;padding:9px 11px;border:1px solid #ddd;border-radius:6px;font-size:.9rem;margin-bottom:14px}
    input:focus{outline:none;border-color:#10a37f}
    .hint{font-size:.78rem;color:#888;margin-top:-10px;margin-bottom:14px}
    button{width:100%;background:#10a37f;color:#fff;border:none;padding:11px;border-radius:6px;cursor:pointer;font-size:.95rem;font-weight:bold}
    button:hover{background:#0e8c6d} .msg{margin-top:10px;font-size:.85rem;text-align:center}
  </style>
</head>
<body>
<div class="card">
  <h2>Meeting Assistant — Settings</h2>
  <p>Configure API keys. These are saved on the server in your <code>.env</code> file.</p>
  <label>Anthropic API Key (for AI suggestions)</label>
  <input type="password" id="claudeKey" placeholder="sk-ant-api03-…"/>
  <div class="hint">Get free at console.anthropic.com</div>
  <button onclick="save()">Save &amp; Reload</button>
  <div class="msg" id="msg"></div>
</div>
<script>
  fetch('/api/web-settings').then(r=>r.json()).then(d=>{
    if(d.claudeKeySet) document.getElementById('claudeKey').placeholder='sk-ant-… (already set)';
  }).catch(()=>{});
  async function save(){
    const key=document.getElementById('claudeKey').value.trim();
    if(!key){document.getElementById('msg').textContent='Enter a key first.';return;}
    const r=await fetch('/api/web-settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({claudeApiKey:key})});
    const d=await r.json();
    document.getElementById('msg').style.color=d.ok?'#276749':'#e53e3e';
    document.getElementById('msg').textContent=d.ok?'✅ Saved — reload the app.':'❌ '+d.error;
  }
</script>
</body>
</html>`);
});

app.get('/api/web-settings', (_req, res) => {
  res.json({ claudeKeySet: !!process.env.CLAUDE_API_KEY });
});

app.post('/api/web-settings', express.json(), (req, res) => {
  const { claudeApiKey } = req.body || {};
  if (!claudeApiKey || !claudeApiKey.startsWith('sk-ant-')) {
    return res.json({ ok: false, error: 'Invalid key — must start with sk-ant-' });
  }
  // Write to .env in the project root
  const envPath = path.join(__dirname, '.env');
  let existing = '';
  try { existing = readFileSync(envPath, 'utf8'); } catch {}
  if (existing.includes('CLAUDE_API_KEY=')) {
    existing = existing.replace(/^CLAUDE_API_KEY=.*/m, `CLAUDE_API_KEY=${claudeApiKey}`);
  } else {
    existing += `\nCLAUDE_API_KEY=${claudeApiKey}\n`;
  }
  writeFileSync(envPath, existing.trim() + '\n');
  process.env.CLAUDE_API_KEY = claudeApiKey;
  res.json({ ok: true });
});

// ── Desktop transcript folder watcher ─────────────────────────────────────────
// Drop any .txt file into ~/Desktop/MeetingTranscripts/ and it auto-imports.
// Naming convention:  acme-corp_jan-meeting.txt  → customerId = "acme-corp"
//                     acme-corp.txt              → customerId = "acme-corp"
// Or the file can contain a "Customer: acme-corp" header (our own export format).

const WATCH_DIR     = path.join(homedir(), 'Desktop', 'MeetingTranscripts');
const PROCESSED_DIR = path.join(WATCH_DIR, 'imported');

function ensureWatchDir() {
  if (!fs.existsSync(WATCH_DIR))     fs.mkdirSync(WATCH_DIR,     { recursive: true });
  if (!fs.existsSync(PROCESSED_DIR)) fs.mkdirSync(PROCESSED_DIR, { recursive: true });
}

function parseCustomerId(filename, content) {
  // 1. Header in file: "Customer : acme-corp"
  const headerMatch = content.match(/^Customer\s*:\s*(.+)/im);
  if (headerMatch) return headerMatch[1].trim();
  // 2. Filename before first underscore: "acme-corp_jan.txt" → "acme-corp"
  const base = path.basename(filename, path.extname(filename));
  return base.includes('_') ? base.split('_')[0] : base;
}

function extractTranscript(content) {
  // If file uses our export format (has a TRANSCRIPT section), extract that part
  const match = content.match(/TRANSCRIPT\s*[-]+\s*([\s\S]*)/i);
  return match ? match[1].trim() : content.trim();
}

async function processTranscriptFile(filePath) {
  const filename = path.basename(filePath);
  if (!filename.endsWith('.txt')) return;

  try {
    const content    = fs.readFileSync(filePath, 'utf8');
    const customerId = parseCustomerId(filename, content);
    const transcript = extractTranscript(content);

    if (!transcript || transcript.length < 30) {
      console.log(`[watch] Skipping ${filename} — too short`);
      return;
    }

    console.log(`[watch] Importing ${filename} for customer "${customerId}"…`);
    const meetingId = `file-${Date.now()}`;
    const summary   = await generateMeetingSummary(transcript);
    await storeMeeting(customerId, meetingId, transcript, summary);

    // Move to imported/ so it isn't re-processed on restart
    fs.renameSync(filePath, path.join(PROCESSED_DIR, filename));

    broadcastEvent({ type: 'file-imported', filename, customerId, meetingId, summary });
    console.log(`[watch] ✅ Imported ${filename} → customer "${customerId}" (${meetingId})`);
  } catch (err) {
    console.error(`[watch] Failed to import ${filename}:`, err.message);
  }
}

function startWatcher() {
  ensureWatchDir();
  console.log(`[watch] Watching for transcripts in: ${WATCH_DIR}`);

  // activeImports stays true for the FULL duration of async processing (incl. LLM + rename)
  // This blocks any fs.watch re-fires that happen while the import is in progress
  const activeImports = new Set();

  const handleFile = (name) => {
    if (!name || !name.endsWith('.txt')) return;
    if (activeImports.has(name)) return;
    const filePath = path.join(WATCH_DIR, name);
    if (!fs.existsSync(filePath)) return;

    activeImports.add(name);
    setTimeout(async () => {
      try {
        if (fs.existsSync(filePath)) await processTranscriptFile(filePath);
      } finally {
        activeImports.delete(name);
      }
    }, 500);
  };

  // Process any files already sitting in the folder on startup
  for (const name of fs.readdirSync(WATCH_DIR)) handleFile(name);

  // Watch for new files dropped in
  fs.watch(WATCH_DIR, (_event, name) => handleFile(name));
}

app.get('/api/watch-dir', (_req, res) => {
  res.json({ path: WATCH_DIR });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const httpServer = createServer(app);

httpServer.listen(PORT, () => {
  console.log(`Meeting Assistant running → http://localhost:${PORT}`);
  if (!process.env.CLAUDE_API_KEY) console.warn('WARNING: CLAUDE_API_KEY not set.');
  startWatcher();
});
