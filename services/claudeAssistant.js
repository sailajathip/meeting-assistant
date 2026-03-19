import Anthropic from '@anthropic-ai/sdk';
import { retrieveRelevantContext } from '../utils/meetingMemory.js';
import dotenv from 'dotenv';

dotenv.config();

const anthropic = new Anthropic({ apiKey: process.env.CLAUDE_API_KEY });

function formatPastContext(contexts) {
  if (!contexts.length) return 'No past meetings on record for this customer.';
  return contexts
    .map(c => `[Meeting ${c.meetingId} — ${c.timestamp}]:\n${c.text}`)
    .join('\n\n');
}

async function claudeText(prompt, maxTokens = 4096) {
  const response = await anthropic.messages.create({
    model: 'claude-opus-4-6',
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    messages: [{ role: 'user', content: prompt }],
  });
  const block = response.content.find(b => b.type === 'text');
  return block?.text ?? '';
}

// Generate 3 suggested next steps based on live transcript + memory
export async function generateNextSteps(customerId, recentTranscript, customerName = 'Customer') {
  const pastContext = retrieveRelevantContext(customerId, recentTranscript, 3);
  const pastContextText = formatPastContext(pastContext);

  const prompt = `You are an AI sales assistant in a live customer meeting with ${customerName}.

RECENT CONVERSATION:
${recentTranscript}

RELEVANT PAST CONVERSATIONS WITH THIS CUSTOMER:
${pastContextText}

Suggest exactly 3 specific discussion points for right now. Consider:
- What follows naturally from the current conversation
- Any unresolved items from past meetings
- Questions that would help advance the opportunity

Respond ONLY with a valid JSON array. Each item must have "point" and "reason" fields.
Example: [{"point":"Ask about budget","reason":"No budget mentioned yet"}]`;

  try {
    const text = await claudeText(prompt);
    const match = text.match(/\[[\s\S]*?\]/);
    if (match) return JSON.parse(match[0]);
  } catch (err) {
    console.error('generateNextSteps error:', err.message);
  }

  return [
    { point: 'Ask about their timeline', reason: 'Understanding urgency helps prioritise next steps' },
    { point: 'Address any concerns from previous meetings', reason: 'Builds trust and shows follow-through' },
    { point: 'Propose a concrete next action', reason: 'Keeps momentum going' },
  ];
}

// Answer a question using live context + memory
export async function answerQuestion(customerId, question, recentTranscript) {
  const pastContext = retrieveRelevantContext(customerId, question, 5);
  const pastContextText = formatPastContext(pastContext);

  const prompt = `You are helping a sales person answer a question during a live customer meeting.

CURRENT MEETING CONTEXT:
${recentTranscript}

QUESTION:
${question}

RELEVANT PAST MEETINGS:
${pastContextText}

Give a concise, practical answer. Note if this topic came up before, or flag anything to follow up on after the meeting.`;

  try {
    return await claudeText(prompt);
  } catch (err) {
    console.error('answerQuestion error:', err.message);
    return "I'm having trouble answering that right now. Please try again.";
  }
}

// Summarise a completed meeting transcript
export async function generateMeetingSummary(fullTranscript) {
  const prompt = `Summarise this meeting transcript with these sections:
- Key decisions made
- Action items (who, what, by when)
- Open questions or unresolved topics
- Agreed next steps

TRANSCRIPT:
${fullTranscript}`;

  try {
    return await claudeText(prompt, 8192);
  } catch (err) {
    console.error('generateMeetingSummary error:', err.message);
    return '';
  }
}
