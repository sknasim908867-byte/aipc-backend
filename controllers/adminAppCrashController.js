import mongoose from "mongoose";
import AppErrorLog from "../models/appErrorLog.model.js";
import { buildNoiseAppCrashMongoFilter } from "./appErrorLogController.js";

const PAGE_LIMIT = 20;
const MAX_LIMIT = 100;

function safeInt(val, def) {
  const n = parseInt(val, 10);
  return Number.isNaN(n) || n < 1 ? def : n;
}

/** Escape arbitrary string for safe use inside RegExp constructors. */
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build Mongo filter from query params.
 */
function buildListFilter(query) {
  const conditions = [];

  const userId = typeof query.userId === "string" ? query.userId.trim() : "";
  if (userId) conditions.push({ userId });

  const anonymous =
    query.anonymous === "1" ||
    query.anonymous === "true" ||
    query.anonymous === true;
  if (anonymous) {
    conditions.push({
      $or: [
        { userId: { $exists: false } },
        { userId: null },
        { userId: "" },
      ],
    });
  }

  const q = typeof query.q === "string" ? query.q.trim() : "";
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    conditions.push({
      $or: [
        { message: rx },
        { userName: rx },
        { stack: rx },
        { context: rx },
      ],
    });
  }

  if (conditions.length === 0) return {};
  if (conditions.length === 1) return conditions[0];
  return { $and: conditions };
}

/**
 * GET /admin/app-crashes?page=1&limit=20&userId=&q=&anonymous=1
 * Paginated client crash / error boundary telemetry with optional filters.
 */
export const listAppCrashes = async (req, res) => {
  try {
    const page = safeInt(req.query.page, 1);
    const limit = Math.min(safeInt(req.query.limit, PAGE_LIMIT), MAX_LIMIT);
    const skip = (page - 1) * limit;
    const filter = buildListFilter(req.query || {});

    const [total, items] = await Promise.all([
      AppErrorLog.countDocuments(filter),
      AppErrorLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    res.json({
      success: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
      hasNext: page * limit < total,
      crashes: items,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /admin/app-crashes/user-summary?page=1&limit=25
 * Aggregation: grouped by logged-in userId (crash count + last seen).
 */
export const listAppCrashUserSummary = async (req, res) => {
  try {
    const page = safeInt(req.query.page, 1);
    const limit = Math.min(safeInt(req.query.limit, 25), MAX_LIMIT);
    const skip = (page - 1) * limit;
    const match = {
      userId: { $exists: true, $nin: [null, ""] },
    };

    const [facetResult] = await AppErrorLog.aggregate([
      { $match: match },
      { $sort: { userId: 1, createdAt: -1 } },
      {
        $group: {
          _id: "$userId",
          count: { $sum: 1 },
          lastAt: { $first: "$createdAt" },
          userName: { $first: "$userName" },
          lastMessage: { $first: "$message" },
          lastContext: { $first: "$context" },
        },
      },
      { $sort: { count: -1 } },
      {
        $facet: {
          meta: [{ $count: "total" }],
          data: [{ $skip: skip }, { $limit: limit }],
        },
      },
    ]);

    const total = facetResult?.meta?.[0]?.total ?? 0;
    const users =
      facetResult?.data?.map((row) => ({
        userId: row._id,
        userName: row.userName || "",
        count: row.count,
        lastAt: row.lastAt,
        lastMessage: row.lastMessage || "",
        lastContext: row.lastContext || "",
      })) ?? [];

    res.json({
      success: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
      hasNext: page * limit < total,
      users,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * DELETE /admin/app-crashes/noise
 * Removes Expo Go / RN Firebase / Facebook SDK / login-noise from Mongo.
 */
export const purgeNoiseAppCrashes = async (req, res) => {
  try {
    const result = await AppErrorLog.deleteMany(buildNoiseAppCrashMongoFilter());
    res.json({ success: true, deleted: result.deletedCount ?? 0 });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * POST /admin/app-crashes/bulk-delete
 * Body: { ids: string[] }
 */
export const bulkDeleteAppCrashes = async (req, res) => {
  try {
    const raw = req.body?.ids;
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ success: false, message: "ids array required" });
    }
    const ids = raw
      .map((id) => String(id).trim())
      .filter((id) => mongoose.isValidObjectId(id));
    if (ids.length === 0) {
      return res.status(400).json({ success: false, message: "No valid ids" });
    }
    const result = await AppErrorLog.deleteMany({ _id: { $in: ids } });
    res.json({ success: true, deleted: result.deletedCount ?? 0 });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * DELETE /admin/app-crashes/all?userId=&q=&anonymous=1
 * Deletes all records matching the same filters as listAppCrashes.
 */
export const deleteAllAppCrashes = async (req, res) => {
  try {
    const filter = buildListFilter(req.query || {});
    const result = await AppErrorLog.deleteMany(filter);
    res.json({ success: true, deleted: result.deletedCount ?? 0 });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * DELETE /admin/app-crashes/:id
 */
export const deleteAppCrash = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid id" });
    }
    const r = await AppErrorLog.findByIdAndDelete(id);
    if (!r) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
