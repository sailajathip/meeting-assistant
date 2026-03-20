// Semantic embedding using all-MiniLM-L6-v2 (local, ~25 MB, no API key needed)
// Used for RAG retrieval: converts text chunks and queries into dense vectors,
// then cosine similarity finds semantically related content even when exact
// keywords differ (e.g. "budget" matches "cost", "pricing", "spend").

let _embedder = null;
let _loading = false;

export async function getEmbedder() {
  if (_embedder) return _embedder;
  if (_loading) {
    while (_loading) await new Promise(r => setTimeout(r, 100));
    return _embedder;
  }
  _loading = true;
  try {
    console.log('[embeddings] Loading all-MiniLM-L6-v2 (one-time ~25 MB download)…');
    const { pipeline } = await import('@xenova/transformers');
    _embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { quantized: true });
    console.log('[embeddings] Embedding model ready.');
  } catch (err) {
    console.warn('[embeddings] Could not load embedding model, will fall back to TF-IDF:', err.message);
    _embedder = null;
  } finally {
    _loading = false;
  }
  return _embedder;
}

// Returns a normalised 384-dim vector as a plain JS array (JSON-serialisable)
export async function embed(text) {
  const embedder = await getEmbedder();
  if (!embedder) return null;
  try {
    const output = await embedder(text.slice(0, 512), { pooling: 'mean', normalize: true });
    return Array.from(output.data);
  } catch (err) {
    console.warn('[embeddings] embed() failed:', err.message);
    return null;
  }
}

// Cosine similarity between two normalised vectors — since both are L2-normalised
// this reduces to a simple dot product (range 0–1 after normalisation)
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return Math.max(0, dot); // clamp to 0 (cosine ≥ 0 for meaningful text pairs)
}

// Warm up the model in the background so first retrieval is fast
getEmbedder().catch(() => {});
