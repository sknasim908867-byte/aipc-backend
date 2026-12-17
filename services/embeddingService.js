/**
 * Text embeddings for PYQ RAG + semantic dedup (Gemini text-embedding-004).
 * Falls back gracefully when keys are missing — regex RAG still works.
 */
import crypto from 'crypto';
import { collectEnvKeysForText, getGeminiImageOnlyKeys, tryKeys } from './ApiKeyRotator.js';

let GoogleGenerativeAIClass = null;
async function loadGoogleGenerativeAI() {
  if (GoogleGenerativeAIClass) return GoogleGenerativeAIClass;
  const mod = await import('@google/generative-ai');
  GoogleGenerativeAIClass = mod.GoogleGenerativeAI;
  return GoogleGenerativeAIClass;
}

const ENV_GEMINI = 'GEMINI_KEY';
/** text-embedding-004 often 404 on v1beta embedContent — use gemini-embedding-001. */
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || 'gemini-embedding-001';
const EMBED_BATCH_SIZE = Math.min(16, Math.max(1, Number(process.env.EMBED_BATCH_SIZE) || 8));

export function normalizeQuestionText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function hashQuestionText(text) {
  const norm = normalizeQuestionText(text).normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '');
  return crypto.createHash('md5').update(norm.slice(0, 400)).digest('hex');
}

export function buildMcqEmbedText({ text, topic, subject, examName } = {}) {
  const parts = [
    examName ? `Exam: ${examName}` : '',
    subject ? `Subject: ${subject}` : '',
    topic ? `Topic: ${topic}` : '',
    String(text || '').trim(),
  ].filter(Boolean);
  return parts.join('\n').slice(0, 2048);
}

function getGeminiKeys() {
  const keys = collectEnvKeysForText(ENV_GEMINI);
  if (keys.length) return keys;
  const legacy = process.env.GEMINI_API_KEY?.trim();
  const imageKeys = new Set(getGeminiImageOnlyKeys());
  if (legacy && !imageKeys.has(legacy)) return [legacy];
  return [];
}

export function isEmbeddingEnabled() {
  if (String(process.env.EMBEDDING_DISABLE || '').trim() === '1') return false;
  return getGeminiKeys().length > 0;
}

async function embedSingleWithKey(apiKey, text) {
  const GoogleGenerativeAI = await loadGoogleGenerativeAI();
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({ model: EMBEDDING_MODEL });
  const result = await model.embedContent(String(text || '').slice(0, 2048));
  const values = result?.embedding?.values;
  if (!Array.isArray(values) || !values.length) {
    throw new Error('Embedding API returned empty vector');
  }
  return values;
}

/**
 * @param {string} text
 * @returns {Promise<number[]|null>}
 */
export async function embedText(text) {
  if (!String(text || '').trim()) return null;
  if (!isEmbeddingEnabled()) return null;

  try {
    return await tryKeys(getGeminiKeys(), (key) => embedSingleWithKey(key, text));
  } catch (err) {
    console.warn('[embeddingService] embed failed:', err?.message);
    return null;
  }
}

/**
 * @param {string[]} texts
 * @returns {Promise<(number[]|null)[]>}
 */
export async function embedTextBatch(texts) {
  const list = Array.isArray(texts) ? texts : [];
  if (!list.length) return [];
  if (!isEmbeddingEnabled()) return list.map(() => null);

  const out = [];
  for (let i = 0; i < list.length; i += EMBED_BATCH_SIZE) {
    const slice = list.slice(i, i + EMBED_BATCH_SIZE);
    const batch = await Promise.all(slice.map((t) => embedText(t)));
    out.push(...batch);
  }
  return out;
}

/** Cosine similarity in [-1, 1]. */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

export function findBestSimilarity(queryVec, candidates = []) {
  let best = { score: 0, item: null };
  for (const c of candidates) {
    if (!Array.isArray(c?.embedding) || !c.embedding.length) continue;
    const score = cosineSimilarity(queryVec, c.embedding);
    if (score > best.score) best = { score, item: c };
  }
  return best;
}
