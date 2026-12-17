/**
 * Admin PYQ lake ingest — feeds semantic RAG + weightage engine.
 */
import { bulkImportPyqRows, backfillPyqEmbeddings } from '../services/pyqIngestService.js';

export async function postAdminPyqBulkImport(req, res) {
  try {
    const rows = req.body?.rows || req.body?.items || req.body;
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ success: false, message: 'rows array is required.' });
    }

    const embed = req.body?.embed !== false;
    const result = await bulkImportPyqRows(rows, { embed });

    return res.json({
      success: true,
      message: `PYQ import complete — ${result.inserted} new, ${result.updated} updated, ${result.embedded} embedded.`,
      ...result,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || 'Import failed.' });
  }
}

export async function postAdminPyqBackfillEmbeddings(req, res) {
  try {
    const limit = parseInt(String(req.body?.limit || req.query?.limit || 40), 10) || 40;
    const result = await backfillPyqEmbeddings(limit);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || 'Backfill failed.' });
  }
}
