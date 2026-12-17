/**
 * Semantic search + indexing for PYQ RAG and question-bank near-duplicate detection.
 * Uses Atlas $vectorSearch when VECTOR_SEARCH_ENABLED=true; otherwise in-process cosine over indexed docs.
 */
import PyqItem from '../models/PyqItem.js';
import SemanticIndex from '../models/SemanticIndex.js';
import {
  buildMcqEmbedText,
  cosineSimilarity,
  embedText,
  embedTextBatch,
  hashQuestionText,
  isEmbeddingEnabled,
} from './embeddingService.js';

const VECTOR_SEARCH_ENABLED = String(process.env.VECTOR_SEARCH_ENABLED || '').toLowerCase() === 'true';
const ATLAS_PYQ_VECTOR_INDEX = process.env.ATLAS_PYQ_VECTOR_INDEX || 'pyq_vector_index';
const ATLAS_SEMANTIC_VECTOR_INDEX = process.env.ATLAS_SEMANTIC_VECTOR_INDEX || 'semantic_vector_index';
const SEMANTIC_DEDUP_THRESHOLD = Number(process.env.SEMANTIC_DEDUP_THRESHOLD) || 0.92;
const SEMANTIC_RAG_CANDIDATE_LIMIT = Math.min(400, Math.max(50, Number(process.env.SEMANTIC_RAG_CANDIDATE_LIMIT) || 180));
const SEMANTIC_USER_INDEX_LIMIT = Math.min(500, Math.max(50, Number(process.env.SEMANTIC_USER_INDEX_LIMIT) || 250));

function buildRagQueryText(examName, subject, topics = []) {
  const topicList = (topics || []).map((t) => String(t).trim()).filter(Boolean);
  return [
    examName ? `Target exam: ${examName}` : '',
    subject ? `Subject: ${subject}` : '',
    topicList.length ? `Topics: ${topicList.join(', ')}` : 'Full syllabus coverage',
    'Previous year competitive exam MCQ style and difficulty',
  ].filter(Boolean).join('\n');
}

async function atlasVectorSearchPyq(examKey, queryVector, limit) {
  if (!VECTOR_SEARCH_ENABLED || !queryVector?.length) return null;
  try {
    const pipeline = [
      {
        $vectorSearch: {
          index: ATLAS_PYQ_VECTOR_INDEX,
          path: 'embedding',
          queryVector,
          numCandidates: Math.min(limit * 4, 200),
          limit,
          filter: { examKey: { $eq: examKey } },
        },
      },
      {
        $project: {
          year: 1,
          topic: 1,
          chapter: 1,
          questionText: 1,
          questionType: 1,
          score: { $meta: 'vectorSearchScore' },
        },
      },
    ];
    return await PyqItem.aggregate(pipeline);
  } catch (err) {
    console.warn('[semanticSearch] Atlas PYQ vector search unavailable:', err?.message);
    return null;
  }
}

async function localCosineSearchPyq(examKey, queryVector, limit, topicFilter = []) {
  const query = { examKey, questionText: { $exists: true, $ne: '' } };
  const candidates = await PyqItem.find(query)
    .select('year topic chapter questionText questionType embedding')
    .sort({ year: -1 })
    .limit(SEMANTIC_RAG_CANDIDATE_LIMIT)
    .lean();

  const withVec = candidates.filter((r) => Array.isArray(r.embedding) && r.embedding.length);
  let pool = withVec;

  if (!pool.length) return candidates.slice(0, limit);

  if (topicFilter.length) {
    const lowerTopics = topicFilter.map((t) => t.toLowerCase());
    const topicMatched = pool.filter((r) => {
      const hay = `${r.topic || ''} ${r.chapter || ''}`.toLowerCase();
      return lowerTopics.some((t) => hay.includes(t));
    });
    if (topicMatched.length >= Math.min(5, limit)) pool = topicMatched;
  }

  return pool
    .map((r) => ({ ...r, _score: cosineSimilarity(queryVector, r.embedding) }))
    .sort((a, b) => b._score - a._score)
    .slice(0, limit);
}

function formatPyqSnippet(row) {
  const stem = String(row.questionText || '').trim().slice(0, 280);
  if (!stem) return null;
  return `[PYQ ${row.year}] ${row.topic || row.chapter || 'General'} (${row.questionType || 'single'}): ${stem}`;
}

/**
 * Semantic PYQ retrieval for Chief Examiner prompt (replaces regex-only RAG when embeddings exist).
 */
export async function semanticSearchPyqSnippets({
  examKey,
  examName = '',
  subject = '',
  topics = [],
  limit = 12,
}) {
  const key = String(examKey || '').trim();
  if (!key) return { snippets: [], mode: 'none' };

  const topicList = (topics || []).map((t) => String(t).trim()).filter(Boolean);
  const queryText = buildRagQueryText(examName, subject, topicList);
  const queryVector = await embedText(queryText);

  if (queryVector?.length) {
    let rows = await atlasVectorSearchPyq(key, queryVector, limit);
    let mode = 'atlas-vector';

    if (!rows?.length) {
      rows = await localCosineSearchPyq(key, queryVector, limit, topicList);
      mode = 'local-cosine';
    }

    const snippets = (rows || []).map(formatPyqSnippet).filter(Boolean);
    if (snippets.length) return { snippets, mode };
  }

  return { snippets: [], mode: 'fallback-regex' };
}

/**
 * Index PYQ rows into SemanticIndex + optional PyqItem.embedding field.
 */
export async function indexPyqItemEmbedding(pyqDoc) {
  if (!pyqDoc?._id || !pyqDoc.questionText?.trim()) return null;

  const embedInput = buildMcqEmbedText({
    text: pyqDoc.questionText,
    topic: pyqDoc.topic || pyqDoc.chapter,
    subject: pyqDoc.subject,
    examName: pyqDoc.examName,
  });
  const embedding = await embedText(embedInput);
  if (!embedding?.length) return null;

  const textHash = hashQuestionText(pyqDoc.questionText);

  await SemanticIndex.findOneAndUpdate(
    { refType: 'pyq', refId: pyqDoc._id, textHash },
    {
      refType: 'pyq',
      refId: pyqDoc._id,
      examKey: pyqDoc.examKey,
      topic: pyqDoc.topic || pyqDoc.chapter || 'General',
      textHash,
      textPreview: String(pyqDoc.questionText).slice(0, 400),
      embedding,
      embeddingModel: process.env.EMBEDDING_MODEL || 'text-embedding-004',
      embeddingDims: embedding.length,
      embeddedAt: new Date(),
    },
    { upsert: true, new: true },
  );

  await PyqItem.updateOne(
    { _id: pyqDoc._id },
    {
      $set: {
        embedding,
        embeddingModel: process.env.EMBEDDING_MODEL || 'text-embedding-004',
        embeddedAt: new Date(),
      },
    },
  );

  return embedding;
}

/**
 * Index bank questions for per-user semantic dedup (async after upload).
 */
export async function indexBankQuestionsEmbeddings({
  userId,
  bankId,
  examKey,
  questions = [],
}) {
  if (!userId || !bankId || !Array.isArray(questions) || !questions.length) return { indexed: 0 };
  if (!isEmbeddingEnabled()) return { indexed: 0, skipped: 'embeddings-disabled' };

  const texts = questions.map((q) =>
    buildMcqEmbedText({
      text: q.text || q.question,
      topic: q.topic,
      subject: q.subject,
    }),
  );
  const vectors = await embedTextBatch(texts);
  let indexed = 0;

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const text = String(q.text || q.question || '').trim();
    const vec = vectors[i];
    if (!text || !vec?.length) continue;

    const textHash = hashQuestionText(text);
    await SemanticIndex.findOneAndUpdate(
      { refType: 'bank', refId: bankId, textHash },
      {
        refType: 'bank',
        refId: bankId,
        userId,
        examKey: examKey || 'general',
        topic: q.topic || 'General',
        textHash,
        textPreview: text.slice(0, 400),
        embedding: vec,
        embeddingModel: process.env.EMBEDDING_MODEL || 'text-embedding-004',
        embeddingDims: vec.length,
        embeddedAt: new Date(),
      },
      { upsert: true },
    );
    indexed += 1;
  }

  return { indexed };
}

/**
 * Reject near-duplicate stems against user's indexed banks (semantic, not just MD5).
 */
export async function findSemanticDuplicatesForUser(userId, questionTexts = [], threshold = SEMANTIC_DEDUP_THRESHOLD) {
  if (!userId || !questionTexts?.length || !isEmbeddingEnabled()) {
    return { duplicates: [], mode: 'skipped' };
  }

  const existing = await SemanticIndex.find({
    userId,
    refType: 'bank',
    embedding: { $exists: true, $ne: [] },
  })
    .select('textPreview textHash embedding topic')
    .limit(SEMANTIC_USER_INDEX_LIMIT)
    .lean();

  if (!existing.length) return { duplicates: [], mode: 'no-index' };

  const embedInputs = questionTexts.map((t) => buildMcqEmbedText({ text: t }));
  const vectors = await embedTextBatch(embedInputs);
  const duplicates = [];

  for (let i = 0; i < questionTexts.length; i += 1) {
    const vec = vectors[i];
    if (!vec?.length) continue;
    for (const row of existing) {
      const score = cosineSimilarity(vec, row.embedding);
      if (score >= threshold) {
        duplicates.push({
          incoming: String(questionTexts[i]).slice(0, 120),
          matchedPreview: row.textPreview,
          similarity: Math.round(score * 1000) / 1000,
        });
        break;
      }
    }
  }

  return { duplicates, mode: 'semantic', threshold };
}

/**
 * Remove semantically similar questions within a generated batch + against PYQ corpus.
 */
export async function dedupeGeneratedQuestionsSemantically(questions, { examKey, examName, subject, threshold = 0.94 } = {}) {
  if (!Array.isArray(questions) || questions.length <= 1 || !isEmbeddingEnabled()) {
    return { unique: questions, removedCount: 0 };
  }

  const texts = questions.map((q) =>
    buildMcqEmbedText({
      text: q.question || q.text,
      topic: q.topic,
      subject,
      examName,
    }),
  );
  const vectors = await embedTextBatch(texts);

  let pyqPool = [];
  if (examKey) {
    pyqPool = await PyqItem.find({ examKey, embedding: { $exists: true, $ne: [] } })
      .select('embedding questionText')
      .limit(120)
      .lean();
  }

  const kept = [];
  const keptVecs = [];
  let removedCount = 0;

  for (let i = 0; i < questions.length; i += 1) {
    const vec = vectors[i];
    if (!vec?.length) {
      kept.push(questions[i]);
      keptVecs.push(null);
      continue;
    }

    let tooSimilar = false;

    for (const kv of keptVecs) {
      if (kv && cosineSimilarity(vec, kv) >= threshold) {
        tooSimilar = true;
        break;
      }
    }

    if (!tooSimilar) {
      for (const pyq of pyqPool) {
        if (cosineSimilarity(vec, pyq.embedding) >= 0.97) {
          tooSimilar = true;
          break;
        }
      }
    }

    if (tooSimilar) {
      removedCount += 1;
    } else {
      kept.push(questions[i]);
      keptVecs.push(vec);
    }
  }

  return { unique: kept, removedCount };
}

export { SEMANTIC_DEDUP_THRESHOLD, buildRagQueryText };
