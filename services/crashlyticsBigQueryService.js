/**
 * Read Firebase Crashlytics events from BigQuery (official export path).
 * Requires: Firebase Console → Crashlytics → BigQuery export enabled for the app.
 * Auth: same FIREBASE_SERVICE_ACCOUNT JSON as firebase-admin; grant the service account
 *       roles BigQuery Data Viewer + BigQuery Job User on the GCP project.
 */
import { BigQuery } from "@google-cloud/bigquery";

let bqClient = null;
let bqProjectId = null;

function parseServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!raw) return null;
  const cleaned = raw.replace(/^['"]|['"]$/g, "");
  let creds;
  try {
    creds = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (creds.private_key) {
    creds.private_key = String(creds.private_key).replace(/\\n/g, "\n");
  }
  if (!creds.project_id || !creds.client_email || !creds.private_key) return null;
  return creds;
}

export function isCrashlyticsBigQueryConfigured() {
  return Boolean(parseServiceAccount());
}

export function getBigQueryClient() {
  if (bqClient) return { client: bqClient, projectId: bqProjectId };
  const creds = parseServiceAccount();
  if (!creds) return { client: null, projectId: null };
  bqClient = new BigQuery({ projectId: creds.project_id, credentials: creds });
  bqProjectId = creds.project_id;
  return { client: bqClient, projectId: bqProjectId };
}

export function getCrashlyticsDatasetId() {
  return (process.env.CRASHLYTICS_BIGQUERY_DATASET || "firebase_crashlytics").trim();
}

function sanitizeTableId(tableId) {
  const t = String(tableId).replace(/[^a-zA-Z0-9_]/g, "");
  if (!t) throw new Error("Invalid Crashlytics table id");
  return t;
}

/** `project`.`dataset`.`table` for SQL */
function qualifiedToBackticks(qualifiedRef) {
  const parts = String(qualifiedRef).split(".");
  if (parts.length !== 3) throw new Error("Expected project.dataset.table");
  for (const p of parts) {
    if (!/^[a-zA-Z0-9_-]+$/.test(p)) throw new Error("Invalid BigQuery identifier");
  }
  return parts.map((p) => `\`${p}\``).join(".");
}

/**
 * @returns {string[]} fully qualified refs `project.dataset.table`
 */
export async function resolveCrashlyticsTableRefs() {
  const { client, projectId } = getBigQueryClient();
  if (!client || !projectId) return [];

  const datasetId = getCrashlyticsDatasetId();
  const rawExplicit = process.env.CRASHLYTICS_BIGQUERY_TABLES?.trim();
  if (rawExplicit) {
    const explicit = rawExplicit
      .split(",")
      .map((s) => sanitizeTableId(s.trim()))
      .filter(Boolean);
    return explicit.map((t) => `${projectId}.${datasetId}.${t}`);
  }

  const ds = client.dataset(datasetId);
  const [exists] = await ds.exists();
  if (!exists) return [];

  const prefix = (process.env.CRASHLYTICS_TABLE_PREFIX || "in_aipcportal_app").toLowerCase();
  const [tables] = await ds.getTables();
  return tables
    .map((t) => t.id)
    .filter((id) => id.toLowerCase().startsWith(prefix))
    .sort()
    .map((id) => `${projectId}.${datasetId}.${sanitizeTableId(id)}`);
}

export async function getCrashlyticsBigQueryStatus() {
  const { client, projectId } = getBigQueryClient();
  if (!client || !projectId) {
    return {
      ok: false,
      configured: false,
      message:
        "FIREBASE_SERVICE_ACCOUNT is missing — set it (same JSON as Firebase Admin) so the backend can run BigQuery jobs.",
      tables: [],
    };
  }

  const datasetId = getCrashlyticsDatasetId();
  try {
    const ds = client.dataset(datasetId);
    const [exists] = await ds.exists();
    if (!exists) {
      return {
        ok: false,
        configured: true,
        projectId,
        datasetId,
        message: `BigQuery dataset "${datasetId}" not found. In Firebase Console open Crashlytics → "Integrations" (or Project settings) and enable BigQuery export.`,
        tables: [],
      };
    }

    const refs = await resolveCrashlyticsTableRefs();
    const prefix = process.env.CRASHLYTICS_TABLE_PREFIX || "in_aipcportal_app";
    return {
      ok: refs.length > 0,
      configured: true,
      projectId,
      datasetId,
      tablePrefix: prefix,
      tables: refs.map((r) => r.split(".").pop()),
      message: refs.length
        ? null
        : `No tables match prefix "${prefix}". Set CRASHLYTICS_BIGQUERY_TABLES to explicit table ids (comma-separated), or fix CRASHLYTICS_TABLE_PREFIX to match your app id (dots → underscores, + _ANDROID / _IOS / _REALTIME).`,
    };
  } catch (e) {
    return {
      ok: false,
      configured: true,
      projectId,
      datasetId,
      message: e?.message || String(e),
      tables: [],
    };
  }
}

/**
 * @param {{ page?: number, limit?: number, platform?: string, q?: string }} opts
 */
export async function listCrashlyticsEvents(opts = {}) {
  const refs = await resolveCrashlyticsTableRefs();
  if (!refs.length) {
    return { events: [], total: 0, page: 1, limit: 20, totalPages: 0, tables: [] };
  }

  const { client } = getBigQueryClient();
  const safeLimit = Math.min(Math.max(parseInt(String(opts.limit), 10) || 20, 1), 50);
  const safePage = Math.max(parseInt(String(opts.page), 10) || 1, 1);
  const offset = (safePage - 1) * safeLimit;

  const qualified = refs.map(qualifiedToBackticks);
  const unionInner = qualified
    .map(
      (ref) => `
    SELECT
      event_id,
      issue_id,
      event_timestamp,
      platform,
      error_type,
      bundle_identifier,
      application.display_version AS app_display_version,
      application.build_version AS app_build_version,
      device.manufacturer AS device_manufacturer,
      device.model AS device_model,
      operating_system.name AS os_name,
      operating_system.display_version AS os_version,
      installation_uuid,
      firebase_session_id,
      process_state,
      COALESCE(
        (SELECT e.exception_message FROM UNNEST(IFNULL(exceptions, [])) AS e WHERE e.blamed LIMIT 1),
        (SELECT e.exception_message FROM UNNEST(IFNULL(exceptions, [])) AS e LIMIT 1)
      ) AS exception_message,
      (SELECT e.type FROM UNNEST(IFNULL(exceptions, [])) AS e LIMIT 1) AS exception_type,
      (SELECT t.title FROM UNNEST(IFNULL(threads, [])) AS t WHERE t.crashed LIMIT 1) AS crash_thread_title
    FROM ${ref}
`,
    )
    .join(" UNION ALL ");

  const plat =
    opts.platform === "ANDROID" || opts.platform === "IOS" ? opts.platform : null;
  const searchQ = typeof opts.q === "string" ? opts.q.trim() : "";

  const filterSql = `
    WHERE (@plat IS NULL OR platform = @plat)
    AND (
      @search = ''
      OR LOWER(COALESCE(exception_message, '')) LIKE LOWER(CONCAT('%', @search, '%'))
      OR LOWER(COALESCE(issue_id, '')) LIKE LOWER(CONCAT('%', @search, '%'))
      OR LOWER(COALESCE(event_id, '')) LIKE LOWER(CONCAT('%', @search, '%'))
      OR LOWER(COALESCE(crash_thread_title, '')) LIKE LOWER(CONCAT('%', @search, '%'))
    )
  `;

  const countSql = `
    SELECT COUNT(*) AS c FROM (
      SELECT platform, exception_message, issue_id, event_id, crash_thread_title
      FROM (${unionInner}) u
      ${filterSql}
    ) x
  `;

  const listSql = `
    SELECT * FROM (
      SELECT * FROM (${unionInner}) u
      ${filterSql}
    ) v
    ORDER BY event_timestamp DESC
    LIMIT @lim OFFSET @off
  `;

  const params = { plat, search: searchQ, lim: safeLimit, off: offset };
  const location = process.env.CRASHLYTICS_BIGQUERY_LOCATION?.trim() || undefined;

  const [countRows] = await client.query({ query: countSql, params, location });
  const total = Number(countRows[0]?.c || 0);
  const [rows] = await client.query({ query: listSql, params, location });

  return {
    events: rows,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
    tables: refs.map((r) => r.split(".").pop()),
  };
}

export async function getCrashlyticsEventDetail(eventId) {
  const id = String(eventId || "").trim();
  if (!id) return null;
  const refs = await resolveCrashlyticsTableRefs();
  const { client } = getBigQueryClient();
  const location = process.env.CRASHLYTICS_BIGQUERY_LOCATION?.trim() || undefined;

  for (const ref of refs) {
    const qualified = qualifiedToBackticks(ref);
    const sql = `SELECT TO_JSON_STRING(t) AS j FROM ${qualified} AS t WHERE t.event_id = @eventId LIMIT 1`;
    const [rows] = await client.query({ query: sql, params: { eventId: id }, location });
    const j = rows[0]?.j;
    if (j) {
      try {
        return { sourceTable: ref.split(".").pop(), data: JSON.parse(j) };
      } catch {
        return { sourceTable: ref.split(".").pop(), data: { _raw: j } };
      }
    }
  }
  return null;
}
