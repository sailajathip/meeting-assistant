// Meeting Assistant Caption Bridge — content script
// Runs inside Google Meet and Microsoft Teams Web pages.
// Every 3 seconds it reads the live caption DOM, collects any new lines,
// and writes them to the clipboard so the Meeting Assistant clipboard monitor
// can pick them up automatically.

(function () {
  'use strict';

  // ── Caption DOM selectors for each platform ──────────────────────────────
  // These are the elements that contain rendered live caption text.
  // They may need updating if the platforms change their DOM structure.
  const SELECTORS = {
    // Google Meet: each caption line sits in a <span> inside the caption overlay
    'meet.google.com': [
      '[data-message-text]',           // newer Meet (2024+)
      '.a4cQT',                        // caption line container (legacy)
      '[jsname="tgaKEf"] span',        // inner text spans
    ],
    // Microsoft Teams Web
    'teams.microsoft.com': [
      '.ts-caption-item-text',         // Teams transcript panel
      '[data-tid="closed-caption-text"]',
      '.caption-text',
    ],
    'teams.live.com': [
      '.ts-caption-item-text',
      '[data-tid="closed-caption-text"]',
    ],
  };

  // Pick selectors for the current host
  const host = location.hostname;
  const selectors = Object.keys(SELECTORS).find(k => host.includes(k));
  if (!selectors) return; // not on a supported page

  const captionSelectors = SELECTORS[selectors];

  // ── State ─────────────────────────────────────────────────────────────────
  let accumulated = '';  // full text copied to clipboard so far this session
  let lastCopied  = '';  // what we last wrote to clipboard

  // ── Collect visible caption text ──────────────────────────────────────────
  function readCaptions() {
    const lines = [];
    for (const sel of captionSelectors) {
      const els = document.querySelectorAll(sel);
      if (els.length) {
        els.forEach(el => {
          const t = el.innerText?.trim();
          if (t) lines.push(t);
        });
        break; // stop at first selector that matched
      }
    }
    return lines.join(' ');
  }

  // ── Write new text to clipboard ───────────────────────────────────────────
  async function tick() {
    const current = readCaptions();
    if (!current || current === lastCopied) return;

    // Only append genuinely new content (avoid re-copying corrected words endlessly)
    // Strategy: if current starts with accumulated, extend; otherwise reset
    if (current.startsWith(accumulated)) {
      const newPart = current.slice(accumulated.length).trim();
      if (newPart.length < 5) return; // wait for a few more words
      accumulated = current;
    } else {
      // Caption panel cleared / scrolled — treat whole visible text as new
      accumulated = current;
    }

    try {
      await navigator.clipboard.writeText(accumulated);
      lastCopied = accumulated;
    } catch {
      // Clipboard write can fail if page doesn't have focus — silently skip
    }
  }

  // ── Run every 3 seconds ───────────────────────────────────────────────────
  setInterval(tick, 3000);

  console.log('[Meeting Assistant] Caption bridge active on', host);
})();
