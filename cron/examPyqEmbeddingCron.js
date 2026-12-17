/**
 * Nightly PYQ embedding backfill — keeps semantic RAG corpus warm for real-exam generation.
 */
import cron from 'node-cron';
import { backfillPyqEmbeddings } from '../services/pyqIngestService.js';

/** @type {import('node-cron').ScheduledTask | null} */
let embedTask = null;

export async function runPyqEmbeddingBackfillJob(limit = 60) {
  const result = await backfillPyqEmbeddings(limit);
  console.log(
    `[cron/pyqEmbeddings] scanned ${result.scanned} · embedded ${result.embedded} PYQ rows.`,
  );
  return result;
}

export function startPyqEmbeddingCron() {
  if (embedTask) return;
  embedTask = cron.schedule(
    '0 3 * * *',
    () => {
      runPyqEmbeddingBackfillJob(60).catch((e) => {
        console.error('[cron/pyqEmbeddings] job failed:', e?.message || e);
      });
    },
    { timezone: 'Asia/Kolkata' },
  );
  console.log('[cron/pyqEmbeddings] scheduled daily 03:00 IST (vector backfill)');
}

export function stopPyqEmbeddingCron() {
  if (embedTask) {
    embedTask.stop();
    embedTask = null;
  }
}
