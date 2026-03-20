import dotenv from 'dotenv';
dotenv.config();

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

// ── Auth ──────────────────────────────────────────────────────────────────────

let cachedToken = null;
let tokenExpiry = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const url = `https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.AZURE_CLIENT_ID,
    client_secret: process.env.AZURE_CLIENT_SECRET,
    scope: 'https://graph.microsoft.com/.default',
  });

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Failed to get Graph token: ${err}`);
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  return cachedToken;
}

async function graphGet(path) {
  const token = await getAccessToken();
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Graph GET ${path} failed: ${res.status}`);
  return res.json();
}

async function graphGetText(path) {
  const token = await getAccessToken();
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/vtt' },
  });
  if (!res.ok) throw new Error(`Graph GET ${path} failed: ${res.status}`);
  return res.text();
}

// ── Webhook subscription ───────────────────────────────────────────────────────

// Call once on startup to subscribe to all Teams meeting transcript events.
// Requires admin consent for OnlineMeetings.Read.All + Calls.Read.All.
export async function subscribeToTranscripts(webhookBaseUrl) {
  if (!isConfigured()) return;
  try {
    const token = await getAccessToken();
    // Subscription expires after 1 hour max for this resource; you'd renew it in prod
    const expiry = new Date(Date.now() + 3600 * 1000).toISOString();

    const body = JSON.stringify({
      changeType: 'created',
      notificationUrl: `${webhookBaseUrl}/webhook/graph-transcript`,
      resource: `/communications/callRecords`,
      expirationDateTime: expiry,
      clientState: process.env.GRAPH_WEBHOOK_SECRET || 'meeting-assistant-secret',
    });

    const res = await fetch(`${GRAPH_BASE}/subscriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('Graph subscription failed:', err);
    } else {
      const sub = await res.json();
      console.log('Graph transcript subscription active:', sub.id);
    }
  } catch (err) {
    console.error('subscribeToTranscripts error:', err.message);
  }
}

// ── Fetch transcript for a completed meeting ──────────────────────────────────

// Given a Teams meeting join URL, find the transcript and return it as plain text.
// userId = the organiser's Azure AD object ID (set AZURE_USER_ID in .env)
export async function fetchMeetingTranscript(joinWebUrl) {
  if (!isConfigured()) return null;

  const userId = process.env.AZURE_USER_ID;
  if (!userId) throw new Error('AZURE_USER_ID not set in .env');

  // 1. Find the online meeting by join URL
  const encoded = encodeURIComponent(`joinWebUrl eq '${joinWebUrl}'`);
  const meetings = await graphGet(`/users/${userId}/onlineMeetings?$filter=${encoded}`);
  const meeting = meetings.value?.[0];
  if (!meeting) throw new Error(`No meeting found for URL: ${joinWebUrl}`);

  // 2. List transcripts
  const transcripts = await graphGet(`/users/${userId}/onlineMeetings/${meeting.id}/transcripts`);
  if (!transcripts.value?.length) return null;

  // 3. Download the most recent transcript (VTT format)
  const latest = transcripts.value[transcripts.value.length - 1];
  const vttContent = await graphGetText(`/users/${userId}/onlineMeetings/${meeting.id}/transcripts/${latest.id}/content`);

  return parseVtt(vttContent);
}

// ── VTT parser → plain text ───────────────────────────────────────────────────

function parseVtt(vtt) {
  // Extract speaker + text from each VTT cue
  const lines = vtt.split('\n');
  const output = [];
  let speaker = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === 'WEBVTT' || trimmed.match(/^\d+$/) || trimmed.includes('-->')) continue;
    // Speaker lines look like: "<v Speaker Name>text" or just plain text
    const speakerMatch = trimmed.match(/^<v ([^>]+)>(.*)/);
    if (speakerMatch) {
      speaker = speakerMatch[1];
      const text = speakerMatch[2].trim();
      if (text) output.push(`[${speaker}] ${text}`);
    } else if (trimmed) {
      output.push(speaker ? `[${speaker}] ${trimmed}` : trimmed);
    }
  }

  return output.join('\n');
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function isConfigured() {
  return !!(process.env.AZURE_TENANT_ID && process.env.AZURE_CLIENT_ID && process.env.AZURE_CLIENT_SECRET);
}
