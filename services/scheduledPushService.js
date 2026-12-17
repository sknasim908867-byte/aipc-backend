/**
 * Admin-scheduled push notifications — queue in Mongo, dispatch via cron every minute.
 */

import ScheduledPush from "../models/ScheduledPush.js";
import { buildAdminPushPayloadFromBody } from "../utils/adminPushPayload.js";
import {
    sendAIPCNotification,
    broadcastAIPCNotification,
} from "./retentionEngine.js";
import {
    collectFollowerUserIdsForHosts,
    loadFollowerUsersWithPushTokens,
} from "./followerReachService.js";
import {
    sendMulticastPush,
    collectFcmTokensFromLeanUser,
    userAllowsNotificationPush,
} from "./pushNotification.js";

function parseScheduledAt(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

function normalizeAudienceItem(raw = {}) {
    const audience = String(raw.audience || "broadcast").trim().toLowerCase();
    if (!["single", "followers", "broadcast"].includes(audience)) {
        return { ok: false, message: `Invalid audience: ${audience}` };
    }

    const built = buildAdminPushPayloadFromBody(raw);
    if (!built.ok) return built;

    const scheduledAt = parseScheduledAt(raw.scheduledAt);
    if (!scheduledAt) {
        return { ok: false, message: "scheduledAt must be a valid ISO datetime." };
    }
    if (scheduledAt.getTime() <= Date.now() - 60_000) {
        return { ok: false, message: "scheduledAt must be in the future (or within the last minute)." };
    }

    if (audience === "single" && !String(raw.targetUserId || raw.userId || "").trim()) {
        return { ok: false, message: "targetUserId is required for single audience." };
    }
    if (audience === "followers" && !String(raw.hostUserId || "").trim()) {
        return { ok: false, message: "hostUserId is required for followers audience." };
    }

    return {
        ok: true,
        doc: {
            audience,
            targetUserId: String(raw.targetUserId || raw.userId || "").trim(),
            hostUserId: String(raw.hostUserId || "").trim(),
            excludeUserId: String(raw.excludeUserId || "").trim(),
            payload: built.payload,
            scheduledAt,
            label: String(raw.label || "").trim().slice(0, 120),
        },
    };
}

export async function createScheduledPushItems(items = [], actor = {}) {
    if (!Array.isArray(items) || !items.length) {
        return { ok: false, message: "items array is required." };
    }
    if (items.length > 50) {
        return { ok: false, message: "Maximum 50 scheduled pushes per request." };
    }

    const docs = [];
    for (let i = 0; i < items.length; i += 1) {
        const normalized = normalizeAudienceItem(items[i]);
        if (!normalized.ok) {
            return { ok: false, message: `Item ${i + 1}: ${normalized.message}` };
        }
        docs.push({
            ...normalized.doc,
            status: "pending",
            createdBy: actor._id || actor.id || null,
            createdByEmail: actor.email || "",
        });
    }

    const created = await ScheduledPush.insertMany(docs);
    return { ok: true, count: created.length, items: created };
}

export async function listScheduledPushes({ status, limit = 50 } = {}) {
    const q = {};
    if (status) q.status = status;
    const rows = await ScheduledPush.find(q)
        .sort({ scheduledAt: 1 })
        .limit(Math.min(Number(limit) || 50, 100))
        .lean();
    return rows;
}

export async function cancelScheduledPush(id) {
    const row = await ScheduledPush.findOneAndUpdate(
        { _id: id, status: "pending" },
        { $set: { status: "cancelled" } },
        { new: true },
    );
    return row;
}

export async function deleteScheduledPush(id) {
    const row = await ScheduledPush.findByIdAndDelete(id);
    return row;
}

async function dispatchOneScheduledPush(row) {
    const payload = row.payload || {};
    const { title, body, ...data } = payload;

    if (row.audience === "single") {
        const sent = await sendAIPCNotification(row.targetUserId, title, body, data);
        if (!sent) {
            return { ok: false, count: 0, message: "User not found or has no FCM token." };
        }
        return { ok: true, count: 1, message: "Notification sent." };
    }

    if (row.audience === "followers") {
        const followerIds = await collectFollowerUserIdsForHosts([row.hostUserId]);
        if (!followerIds.length) {
            return { ok: true, count: 0, message: "No followers found for this host." };
        }

        const users = await loadFollowerUsersWithPushTokens(followerIds);
        const tokens = [];
        for (const u of users) {
            if (!userAllowsNotificationPush(u.notificationPrefs, payload.type || "system")) continue;
            tokens.push(...collectFcmTokensFromLeanUser(u));
        }
        const unique = [...new Set(tokens.filter(Boolean))];
        if (!unique.length) {
            return {
                ok: true,
                count: 0,
                message: "Followers found but none have FCM tokens.",
            };
        }

        const CHUNK = 500;
        for (let i = 0; i < unique.length; i += CHUNK) {
            await sendMulticastPush(unique.slice(i, i + CHUNK), payload);
        }
        return {
            ok: true,
            count: unique.length,
            message: `Push sent to ${unique.length} device(s).`,
        };
    }

    const exclude = row.excludeUserId || null;
    const count = await broadcastAIPCNotification(payload, exclude || null);
    return { ok: true, count, message: `Broadcast sent to ~${count} devices.` };
}

export async function processDueScheduledPushes() {
    const now = new Date();
    const due = await ScheduledPush.find({
        status: "pending",
        scheduledAt: { $lte: now },
    })
        .sort({ scheduledAt: 1 })
        .limit(20)
        .lean();

    if (!due.length) return { processed: 0 };

    let processed = 0;
    for (const row of due) {
        const locked = await ScheduledPush.findOneAndUpdate(
            { _id: row._id, status: "pending" },
            { $set: { status: "processing" } },
            { new: true },
        );
        if (!locked) continue;

        try {
            const result = await dispatchOneScheduledPush(locked);
            await ScheduledPush.findByIdAndUpdate(locked._id, {
                $set: {
                    status: result.ok ? "sent" : "failed",
                    sentAt: new Date(),
                    result: {
                        count: result.count || 0,
                        message: result.message || "",
                        error: result.ok ? "" : (result.message || "Dispatch failed"),
                    },
                },
            });
            processed += 1;
            console.log(
                `[ScheduledPush] ${result.ok ? "✅" : "❌"} ${locked._id} audience=${locked.audience} count=${result.count}`,
            );
        } catch (err) {
            await ScheduledPush.findByIdAndUpdate(locked._id, {
                $set: {
                    status: "failed",
                    sentAt: new Date(),
                    result: { count: 0, message: "", error: err.message || "Dispatch error" },
                },
            });
            console.error("[ScheduledPush] dispatch error:", locked._id, err.message);
            processed += 1;
        }
    }

    return { processed };
}
