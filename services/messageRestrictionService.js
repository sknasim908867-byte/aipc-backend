import mongoose from "mongoose";
import MessageRestriction from "../models/MessageRestriction.js";

export const RESTRICT_DURATION_MS = {
  "24h": 24 * 60 * 60 * 1000,
  "1w": 7 * 24 * 60 * 60 * 1000,
  "1m": 30 * 24 * 60 * 60 * 1000,
  "3m": 90 * 24 * 60 * 60 * 1000,
};

export function parseRestrictDuration(raw) {
  const key = String(raw || "24h").trim().toLowerCase();
  const ms = RESTRICT_DURATION_MS[key];
  if (!ms) return null;
  return { key, ms };
}

export async function getActiveRestriction(restrictorId, restrictedId) {
  const restrictor = new mongoose.Types.ObjectId(String(restrictorId));
  const restricted = new mongoose.Types.ObjectId(String(restrictedId));
  return MessageRestriction.findOne({
    restrictor,
    restricted,
    expiresAt: { $gt: new Date() },
  }).lean();
}

export async function isSenderRestrictedFromReceiver(senderId, receiverId) {
  const row = await getActiveRestriction(receiverId, senderId);
  return row || null;
}

export function serializeRestriction(row) {
  if (!row) return null;
  return {
    restrictorId: String(row.restrictor),
    restrictedId: String(row.restricted),
    expiresAt: new Date(row.expiresAt).toISOString(),
    durationKey: row.durationKey || "24h",
  };
}
