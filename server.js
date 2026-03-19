import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { generateNextSteps, answerQuestion, generateMeetingSummary } from './services/claudeAssistant.js';
import { storeMeeting, getMeetingHistory } from './utils/meetingMemory.js';
import { subscribeToTranscripts, fetchMeetingTranscript, isConfigured } from './services/graphService.js';

dotenv.config();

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

// ── Teams tab configuration page ──────────────────────────────────────────────
app.get('/teams-config', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>Meeting Assistant — Configure</title>
  <script src="https://res.cdn.office.net/teams-js/2.0.0/js/MicrosoftTeams.min.js"></script>
</head>
<body style="font-family:Arial,sans-serif;padding:24px;background:#f5f5f5">
  <h2 style="color:#10a37f">Meeting Assistant</h2>
  <p>Click <strong>Save</strong> in Teams to add this assistant to your meeting.</p>
  <script>
    microsoftTeams.initialize();
    microsoftTeams.settings.registerOnSaveHandler(function(saveEvent) {
      microsoftTeams.settings.setSettings({
        websiteUrl: window.location.origin,
        contentUrl: window.location.origin + '/',
        entityId: 'meeting-assistant',
        suggestedDisplayName: 'Meeting Assistant'
      });
      saveEvent.notifySuccess();
    });
    microsoftTeams.settings.setValidityState(true);
  </script>
</body>
</html>`);
});

// ── Microsoft Graph webhook (auto-transcript after meeting) ───────────────────

// Graph sends a validation token on first subscription — must echo it back
app.post('/webhook/graph-transcript', express.text({ type: '*/*' }), async (req, res) => {
  // Validation handshake
  if (req.query.validationToken) {
    return res.status(200).type('text/plain').send(req.query.validationToken);
  }

  res.status(202).send(); // Acknowledge immediately

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const notifications = body?.value || [];

    for (const notification of notifications) {
      // Verify client state matches our secret
      const expectedSecret = process.env.GRAPH_WEBHOOK_SECRET || 'meeting-assistant-secret';
      if (notification.clientState !== expectedSecret) continue;

      const resourceData = notification.resourceData || {};
      console.log('Graph notification received, callRecord ID:', resourceData.id);

      // The notification gives us a call record — we need the join URL to look up transcript.
      // Store the call record ID for the user to manually associate if needed.
      broadcastEvent({ type: 'call-record', callRecordId: resourceData.id });
    }
  } catch (err) {
    console.error('Graph webhook error:', err.message);
  }
});

// Manually fetch transcript for a Teams meeting by its join URL
app.post('/api/fetch-teams-transcript', async (req, res) => {
  const { joinWebUrl, customerId } = req.body;
  if (!joinWebUrl || !customerId) {
    return res.status(400).json({ error: 'joinWebUrl and customerId are required' });
  }
  if (!isConfigured()) {
    return res.status(400).json({ error: 'Azure credentials not configured. See .env.example.' });
  }
  try {
    const transcript = await fetchMeetingTranscript(joinWebUrl);
    if (!transcript) {
      return res.status(404).json({ error: 'No transcript found. Make sure transcription was enabled in Teams.' });
    }
    const meetingId = `teams-${Date.now()}`;
    const summary = await generateMeetingSummary(transcript);
    storeMeeting(customerId, meetingId, transcript, summary);
    res.json({ success: true, summary, meetingId });
  } catch (err) {
    console.error('fetch-teams-transcript error:', err.message);
    res.status(500).json({ error: err.message });
  }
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
    storeMeeting(customerId, meetingId, transcript, summary);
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

// Placeholder routes Teams manifest references
app.get('/privacy', (_req, res) => res.send('<h2>Privacy Policy</h2><p>This app stores meeting transcripts locally on your machine only.</p>'));
app.get('/terms', (_req, res) => res.send('<h2>Terms of Use</h2><p>Use this app responsibly and in accordance with your organisation\'s policies.</p>'));

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Meeting Assistant running → http://localhost:${PORT}`);
  if (!process.env.CLAUDE_API_KEY) {
    console.warn('WARNING: CLAUDE_API_KEY not set.');
  }
  // If Azure is configured, subscribe to Graph transcript notifications
  if (isConfigured() && process.env.WEBHOOK_BASE_URL) {
    await subscribeToTranscripts(process.env.WEBHOOK_BASE_URL);
  } else if (isConfigured()) {
    console.log('Azure configured but WEBHOOK_BASE_URL not set — Graph subscriptions skipped.');
  }
});
