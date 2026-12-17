/**
 * PYQ data lake ingest + embedding backfill for real-exam RAG.
 */
import crypto from 'crypto';
import PyqItem from '../models/PyqItem.js';
import { normalizeExamKey, refreshExamIntelligenceRecord } from './examIntelligenceService.js';
import { indexPyqItemEmbedding } from './semanticSearchService.js';
import { hashQuestionText } from './embeddingService.js';

function fingerprint(text, examKey, year) {
  const norm = String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 200);
  return crypto.createHash('sha256').update(`${examKey}|${year}|${norm}`).digest('hex').slice(0, 40);
}

/**
 * @param {object[]} rows
 * @param {{ embed?: boolean }} opts
 */
export async function bulkImportPyqRows(rows, opts = {}) {
  const embed = opts.embed !== false;
  const list = Array.isArray(rows) ? rows : [];
  let inserted = 0;
  let updated = 0;
  let embedded = 0;
  const examKeys = new Set();

  for (const raw of list) {
    const examName = String(raw.examName || raw.exam || '').trim();
    const subject = String(raw.subject || '').trim();
    if (!examName) continue;

    const examKey = normalizeExamKey(examName, subject);
    examKeys.add(examKey);

    const year = parseInt(String(raw.year), 10);
    if (!Number.isFinite(year)) continue;

    const questionText = String(raw.questionText || raw.text || raw.question || '').trim();
    if (!questionText) continue;

    const fp = raw.questionFingerprint || fingerprint(questionText, examKey, year);
    const payload = {
      examKey,
      examName,
      subject,
      board: String(raw.board || '').trim(),
      year,
      topic: String(raw.topic || raw.chapter || 'General').trim(),
      chapter: String(raw.chapter || '').trim(),
      questionText,
      questionType: raw.questionType || 'single',
      source: String(raw.source || 'admin-import').trim(),
      paperCode: String(raw.paperCode || '').trim(),
      questionFingerprint: fp,
    };

    const existing = await PyqItem.findOne({ examKey, questionFingerprint: fp }).lean();
    let doc;
    if (existing) {
      doc = await PyqItem.findByIdAndUpdate(existing._id, { $set: payload }, { new: true }).lean();
      updated += 1;
    } else {
      doc = (await PyqItem.create(payload)).toObject();
      inserted += 1;
    }

    if (embed && doc) {
      try {
        const vec = await indexPyqItemEmbedding(doc);
        if (vec?.length) embedded += 1;
      } catch (e) {
        console.warn('[pyqIngest] embed failed:', e?.message);
      }
    }
  }

  for (const examKey of examKeys) {
    const sample = await PyqItem.findOne({ examKey }).lean();
    if (sample) {
      await refreshExamIntelligenceRecord(sample.examName, sample.subject, sample.board);
    }
  }

  return { inserted, updated, embedded, examKeys: [...examKeys] };
}

/** Backfill embeddings for PYQ rows missing vectors. */
export async function backfillPyqEmbeddings(limit = 40) {
  const cap = Math.min(200, Math.max(1, limit));
  const rows = await PyqItem.find({
    questionText: { $exists: true, $ne: '' },
    $or: [{ embedding: { $exists: false } }, { embedding: { $size: 0 } }],
  })
    .limit(cap)
    .lean();

  let embedded = 0;
  for (const row of rows) {
    try {
      const vec = await indexPyqItemEmbedding(row);
      if (vec?.length) embedded += 1;
    } catch (e) {
      console.warn('[pyqIngest] backfill embed failed:', e?.message);
    }
  }

  return { scanned: rows.length, embedded };
}

export { hashQuestionText, fingerprint };
