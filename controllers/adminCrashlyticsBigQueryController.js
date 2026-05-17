import {
  getCrashlyticsBigQueryStatus,
  listCrashlyticsEvents,
  getCrashlyticsEventDetail,
} from "../services/crashlyticsBigQueryService.js";

/**
 * GET /admin/crashlytics/bq/status
 */
export async function adminCrashlyticsBqStatus(_req, res) {
  try {
    const status = await getCrashlyticsBigQueryStatus();
    return res.json({ success: status.ok, ...status });
  } catch (e) {
    return res.status(500).json({ success: false, message: e?.message || String(e) });
  }
}

/**
 * GET /admin/crashlytics/bq/events?page=1&limit=20&platform=ANDROID|IOS&q=
 */
export async function adminCrashlyticsBqList(req, res) {
  try {
    const result = await listCrashlyticsEvents({
      page: req.query.page,
      limit: req.query.limit,
      platform: req.query.platform,
      q: req.query.q,
    });
    return res.json({ success: true, ...result });
  } catch (e) {
    return res.status(500).json({ success: false, message: e?.message || String(e) });
  }
}

/**
 * GET /admin/crashlytics/bq/events/:eventId
 * Full row as parsed JSON (all Crashlytics fields BigQuery exported).
 */
export async function adminCrashlyticsBqDetail(req, res) {
  try {
    const detail = await getCrashlyticsEventDetail(req.params.eventId);
    if (!detail) {
      return res.status(404).json({ success: false, message: "Event not found" });
    }
    return res.json({ success: true, ...detail });
  } catch (e) {
    return res.status(500).json({ success: false, message: e?.message || String(e) });
  }
}
