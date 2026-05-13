import crypto from "crypto";
import cron from "node-cron";
import { gzipSync } from "zlib";
import GroupMessage from "../models/GroupMessage.js";
import { putR2Object } from "../services/r2Storage.js";

const ARCHIVE_PREFIX = "archives/group-messages";
const ARCHIVE_BATCH_SIZE = 500;
const ARCHIVE_MAX_GROUPS_PER_RUN = 20;
const ARCHIVE_CUTOFF_MS = 24 * 60 * 60 * 1000;

/** @type {import("node-cron").ScheduledTask | null} */
let groupMessageArchiveTask = null;

function buildArchiveKey(groupId, date, batchId) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${ARCHIVE_PREFIX}/${year}/${month}/${day}/${groupId}/${batchId}.json.gz`;
}

function normalizeArchiveRow(row) {
  const raw = typeof row?.toObject === "function"
    ? row.toObject({ flattenMaps: true })
    : row;

  const deliveredTo = raw?.deliveredTo instanceof Map
    ? Object.fromEntries(raw.deliveredTo.entries())
    : raw?.deliveredTo || {};
  const readBy = raw?.readBy instanceof Map
    ? Object.fromEntries(raw.readBy.entries())
    : raw?.readBy || {};

  return {
    _id: raw?._id ? String(raw._id) : "",
    groupId: raw?.groupId ? String(raw.groupId) : "",
    sender: raw?.sender
      ? { ...raw.sender, _id: raw.sender?._id ? String(raw.sender._id) : raw.sender?._id }
      : null,
    text: raw?.text || "",
    createdAt: raw?.createdAt || null,
    isPinned: !!raw?.isPinned,
    clientTempId: raw?.clientTempId || "",
    connectedRecipientIds: Array.isArray(raw?.connectedRecipientIds)
      ? raw.connectedRecipientIds.map((id) => String(id))
      : [],
    deliveredTo,
    readBy,
    deleteEligibleAt: raw?.deleteEligibleAt || null,
  };
}

async function archiveGroupBatch(groupId, cutoffDate) {
  const rows = await GroupMessage.find({
    groupId,
    archiveStatus: "active",
    createdAt: { $lt: cutoffDate },
  })
    .sort({ createdAt: 1, _id: 1 })
    .limit(ARCHIVE_BATCH_SIZE)
    .lean();

  if (!rows.length) return 0;

  const ids = rows.map((row) => row._id);
  const oldest = new Date(rows[0].createdAt || cutoffDate);
  const batchId = `${oldest.toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(4).toString("hex")}`;
  const archiveKey = buildArchiveKey(groupId, oldest, batchId);

  const locked = await GroupMessage.updateMany(
    {
      _id: { $in: ids },
      archiveStatus: "active",
    },
    {
      $set: {
        archiveStatus: "archiving",
        archiveBatchId: batchId,
      },
    }
  );

  if (!locked.modifiedCount) return 0;

  try {
    const lockedRows = await GroupMessage.find({
      _id: { $in: ids },
      archiveStatus: "archiving",
      archiveBatchId: batchId,
    })
      .sort({ createdAt: 1, _id: 1 })
      .lean();

    if (!lockedRows.length) return 0;

    const archiveBody = {
      groupId: String(groupId),
      batchId,
      archivedAt: new Date().toISOString(),
      messages: lockedRows.map((row) => normalizeArchiveRow(row)),
    };

    const compressed = gzipSync(Buffer.from(JSON.stringify(archiveBody), "utf8"), { level: 6 });

    await putR2Object({
      key: archiveKey,
      body: compressed,
      contentType: "application/json",
      cacheControl: "private, immutable, max-age=31536000",
    });

    const deleted = await GroupMessage.deleteMany({
      _id: { $in: lockedRows.map((row) => row._id) },
      archiveStatus: "archiving",
      archiveBatchId: batchId,
    });

    if (deleted.deletedCount) {
      console.log(`[cron/group-archive] Archived ${deleted.deletedCount} messages for group ${groupId} -> ${archiveKey}`);
    }

    return deleted.deletedCount || 0;
  } catch (err) {
    await GroupMessage.updateMany(
      { _id: { $in: ids }, archiveBatchId: batchId, archiveStatus: "archiving" },
      {
        $set: { archiveStatus: "active" },
        $unset: { archiveBatchId: 1 },
      }
    ).catch(() => {});
    throw err;
  }
}

async function runGroupMessageArchive() {
  const cutoffDate = new Date(Date.now() - ARCHIVE_CUTOFF_MS);
  const groupIds = await GroupMessage.distinct("groupId", {
    archiveStatus: "active",
    createdAt: { $lt: cutoffDate },
  });

  let totalArchived = 0;

  for (const groupId of groupIds.slice(0, ARCHIVE_MAX_GROUPS_PER_RUN)) {
    let archivedForGroup = 0;

    do {
      archivedForGroup = await archiveGroupBatch(groupId, cutoffDate);
      totalArchived += archivedForGroup;
    } while (archivedForGroup === ARCHIVE_BATCH_SIZE);
  }

  if (totalArchived) {
    console.log(`[cron/group-archive] Completed nightly archive: ${totalArchived} message(s) moved to R2.`);
  }
}

export function startGroupMessageArchiveCron() {
  if (groupMessageArchiveTask) return;

  groupMessageArchiveTask = cron.schedule(
    "0 3 * * *",
    () => {
      runGroupMessageArchive().catch((err) => {
        console.error("[cron/group-archive] Job error:", err?.message || err);
      });
    },
    { timezone: "UTC" }
  );

  console.log("⏰ [cron] Group message R2 archive scheduled daily at 03:00 UTC.");
}

export function stopGroupMessageArchiveCron() {
  groupMessageArchiveTask?.stop();
  groupMessageArchiveTask = null;
}

export { runGroupMessageArchive };
