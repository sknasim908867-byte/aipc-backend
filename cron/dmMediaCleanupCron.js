import cron from "node-cron";
import { listR2ObjectsWithPrefix } from "../services/r2Storage.js";
import { deleteFromR2, isR2Url } from "../config/storage.js";

const DM_PREFIX = "dm/";
const CLEANUP_AGE_MS = 25 * 60 * 60 * 1000;

/** @type {import("node-cron").ScheduledTask | null} */
let dmMediaCleanupTask = null;

async function cleanupStaleDmMedia() {
  try {
    const rows = await listR2ObjectsWithPrefix(DM_PREFIX, 500, { context: "default" });
    const cutoff = Date.now() - CLEANUP_AGE_MS;
    let deleted = 0;
    for (const row of rows) {
      const ts = row.lastModified ? new Date(row.lastModified).getTime() : 0;
      if (!ts || ts > cutoff) continue;
      const base = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
      const url = base && row.key ? `${base}/${row.key}` : "";
      if (url && isR2Url(url)) {
        const ok = await deleteFromR2(url);
        if (ok) deleted += 1;
      }
    }
    if (deleted > 0) {
      console.log(`[dmMediaCleanup] Removed ${deleted} stale DM attachment(s) from R2`);
    }
  } catch (err) {
    console.warn("[dmMediaCleanup]", err?.message || err);
  }
}

export function startDmMediaCleanupCron() {
  if (dmMediaCleanupTask) return;
  dmMediaCleanupTask = cron.schedule("15 */2 * * *", cleanupStaleDmMedia, {
    timezone: "Asia/Kolkata",
  });
  console.log("⏰ [dmMediaCleanup] Cron scheduled (every 2h)");
}

export function stopDmMediaCleanupCron() {
  if (dmMediaCleanupTask) {
    dmMediaCleanupTask.stop();
    dmMediaCleanupTask = null;
  }
}
