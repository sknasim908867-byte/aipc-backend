/**
 * services/liveBridgeSubscriber.js
 * ──────────────────────────────────────────────────────────────────────────
 * aipc-backend subscriber for events published BY aipc-live-server.
 *
 * CHANNELS:
 *   "aipc:live:events"  — quiz stats, room analytics (existing)
 *   "aipc:fcm:push"     — FCM push triggers from Live Server → Backend (YOLO_LIVE, PK_BATTLE, CLASSROOM_LIVE)
 *
 * Channel ownership:
 *   "aipc:fcm:push"     — Live Server → Backend  (subscribed here)
 *   "aipc:backend:push" — Backend     → Live Server  (STRICTLY reserved; never subscribed here)
 *
 * The live server calls liveBackendPush.publishLiveBackendPush() which publishes
 * to "aipc:fcm:push". This module subscribes and dispatches
 * each event to a handler that updates the database.
 *
 * EVENTS HANDLED:
 *
 *   "quiz:round-ended"
 *     Payload: { roomId, questionId, correct, leaderboard[] }
 *     Action : Increments Question stats via a batch write queue.
 *              Stats are accumulated in memory and flushed to MongoDB
 *              every FLUSH_INTERVAL_MS using bulkWrite — a single DB
 *              round-trip replaces hundreds of individual findByIdAndUpdate
 *              calls under peak load (50 k+ concurrent users).
 *
 *   "room:joined"   [analytics hook]
 *     Payload: { roomId, userId }
 *     Action : Dev-only log. Extend to UserActivity model as needed.
 *
 * DESIGN PRINCIPLES:
 *   - Batch writes: accumulate $inc ops, flush with bulkWrite every 3 s.
 *   - All errors are caught and logged; subscriber never crashes the backend.
 *   - Subscriber is started ONCE from server.js startServer() after DB is ready.
 *   - enableOfflineQueue:false — subscribe() only called after TCP connect.
 *
 * USAGE (in server.js):
 *   import { startLiveBridgeSubscriber } from "./services/liveBridgeSubscriber.js";
 *   await startLiveBridgeSubscriber();
 */

import { createLocalSubscriber } from "../config/redis.js";
import mongoose from "mongoose";
import {
    notifyYoloLiveFollowersPush,
    notifyPKBattleFollowersPush,
    notifyClassroomStudentsPush,
    notifyPkRoomLiveFollowersPush,
} from "./retentionEngine.js";
import { wealthLevelFromXp } from "../utils/wealthXpCurve.js";
import WalletTransaction from "../models/transactionModel.js";
import { getRedisClient } from "../config/redis.js";
import { getPkStateRedis, isPkStateRedisConfigured, isPkStateRedisReady } from "../config/pkStateRedis.js";
import { applyPkExitPenaltySettlement } from "../controllers/wallet.controller.js";

function getPkSettlementRedisClient() {
    if (isPkStateRedisConfigured() && isPkStateRedisReady()) {
        return getPkStateRedis();
    }
    if (!isPkStateRedisConfigured()) {
        return getRedisClient('critical');
    }
    return null;
}

const LIVE_EVENTS_CH  = "aipc:live:events";
const BACKEND_PUSH_CH = "aipc:fcm:push";   // Live Server → Backend FCM triggers
const FLUSH_INTERVAL_MS = 3_000; // flush accumulated stats every 3 s
const IS_PROD = process.env.NODE_ENV === "production";
const PK_ROOM_DATA_FIELD = "data";
const PK_ROOM_HASH = (roomId) => `aipc:pk:room:${roomId}`;

// ── Lazy model imports ────────────────────────────────────────────────────

let _Question = null;
const getQuestion = async () => {
    if (!_Question) {
        const mod = await import("../models/Question.js");
        _Question = mod.default;
    }
    return _Question;
};

let _User = null;
const getUser = async () => {
    if (!_User) {
        const mod = await import("../models/userModel.js");
        _User = mod.default;
    }
    return _User;
};

let _SocialNotification = null;
const getSocialNotification = async () => {
    if (!_SocialNotification) {
        const mod = await import("../models/SocialNotification.js");
        _SocialNotification = mod.default;
    }
    return _SocialNotification;
};

let _notifyRoomCreated = null;
const getRoomCreatedNotifier = async () => {
    if (!_notifyRoomCreated) {
        const mod = await import("./pushNotification.js");
        _notifyRoomCreated = mod.notifyRoomCreated;
    }
    return _notifyRoomCreated;
};

// ── Batch Write Queue ─────────────────────────────────────────────────────
//
// Problem: under heavy load (50 k users, many parallel rooms) each
// "quiz:round-ended" event would fire an individual findByIdAndUpdate,
// causing hundreds of concurrent MongoDB writes per second.
//
// Solution: accumulate $inc deltas in a Map and flush once every 3 s
// using a single bulkWrite({ ordered: false }) call.
//
// Memory cost: O(unique active questionIds) — typically a few hundred
// entries at most, each ~80 bytes → negligible on a 1 GB server.

/** @type {Map<string, { totalAttempts: number, correctAttempts: number }>} */
const _statsBatch = new Map();
let   _flushTimer = null;

const scheduleFlush = () => {
    if (_flushTimer) return;
    _flushTimer = setTimeout(flushStats, FLUSH_INTERVAL_MS);
    _flushTimer.unref(); // don't keep the process alive just for this timer
};

const flushStats = async () => {
    _flushTimer = null;
    if (_statsBatch.size === 0) return;

    // Snapshot and clear atomically so new events keep accumulating
    const snapshot = new Map(_statsBatch);
    _statsBatch.clear();

    try {
        const Question = await getQuestion();

        const ops = [];
        for (const [id, stats] of snapshot) {
            ops.push({
                updateOne: {
                    filter: { _id: id },
                    update: {
                        $inc: {
                            "stats.totalAttempts":   stats.totalAttempts,
                            "stats.correctAttempts": stats.correctAttempts,
                        },
                    },
                },
            });
        }

        // ordered:false → all ops run in parallel; one failure won't abort others
        await Question.bulkWrite(ops, { ordered: false });

        if (!IS_PROD) {
            console.log(`[LiveBridgeSub] ✅ Flushed stats for ${ops.length} question(s)`);
        }
    } catch (err) {
        console.warn("[LiveBridgeSub] bulkWrite failed:", err.message);
        // Re-merge the snapshot back so we don't lose data on transient errors
        for (const [id, stats] of snapshot) {
            const existing = _statsBatch.get(id) || { totalAttempts: 0, correctAttempts: 0 };
            existing.totalAttempts   += stats.totalAttempts;
            existing.correctAttempts += stats.correctAttempts;
            _statsBatch.set(id, existing);
        }
        // Retry after next flush window
        scheduleFlush();
    }
};

// ── Event Handlers ────────────────────────────────────────────────────────

/**
 * quiz:round-ended
 * Enqueues stat deltas into the batch queue instead of writing immediately.
 * This converts N findByIdAndUpdate calls/second into 1 bulkWrite/3s.
 */
const handleQuizRoundEnded = (data) => {
    const { questionId, leaderboard = [] } = data;
    if (!questionId || !mongoose.isValidObjectId(questionId)) return;

    const totalAnswers   = leaderboard.length;
    const correctAnswers = leaderboard.filter((e) => e.score > 0).length;

    if (totalAnswers === 0) return;

    const existing = _statsBatch.get(questionId) || { totalAttempts: 0, correctAttempts: 0 };
    existing.totalAttempts   += totalAnswers;
    existing.correctAttempts += correctAnswers;
    _statsBatch.set(questionId, existing);

    scheduleFlush();
};

/**
 * room:joined (analytics hook — extend as needed)
 */
const handleRoomJoined = (data) => {
    if (IS_PROD) return; // silence in production — zero overhead at 50 k users
    const { roomId, userId } = data;
    console.log(`[LiveBridgeSub] room:joined — user ${userId} → room ${roomId}`);
};

/**
 * room:created
 * Payload: { roomId, hostUserId, hostName, topic? }
 * Action:  Creates in-app SocialNotification for all users (sampled to avoid DB storm),
 *          then sends multicast FCM push to all users who have an fcmToken.
 *          Capped at 500 FCM tokens per Firebase multicast limit.
 */
const handleRoomCreated = async (data) => {
    const { roomId, hostUserId, hostName, topic, roomName } = data;
    if (!roomId || !hostName || !hostUserId) return;

    try {
        await notifyPkRoomLiveFollowersPush({
            roomId,
            userId: hostUserId,
            userName: hostName,
            roomName: roomName || topic || "",
        });
    } catch (err) {
        console.warn("[LiveBridgeSub] handleRoomCreated error:", err.message);
    }
};

const buildUserIdentityFilter = (rawId) => {
    const value = String(rawId || "").trim();
    if (!value) return null;
    if (mongoose.isValidObjectId(value)) {
        return {
            $or: [
                { _id: new mongoose.Types.ObjectId(value) },
                { userId: value },
            ],
        };
    }
    return { userId: value };
};

const settlementRedisKey = (roomId, settlementEventId) =>
    `aipc:pk:settlement:${String(roomId || '').trim()}:${String(settlementEventId || 'default').trim()}`;

const normalizeSettlementRoomEconomy = (raw = {}) => {
    const settlementStatus = String(raw?.settlementStatus || 'pending').trim().toLowerCase();
    return {
        hostUserId: raw?.hostUserId ? String(raw.hostUserId).trim() : null,
        entryFee: Math.max(0, Math.trunc(Number(raw?.entryFee) || 0)),
        maxPlayers: Math.max(2, Math.trunc(Number(raw?.maxPlayers) || 16)),
        questionSource: String(raw?.questionSource || '').trim().toLowerCase() === 'ai' ? 'ai' : 'bank',
        prizePool: Math.max(0, Math.trunc(Number(raw?.prizePool) || 0)),
        paidParticipantUserIds: [...new Set(
            (Array.isArray(raw?.paidParticipantUserIds) ? raw.paidParticipantUserIds : [])
                .map((id) => String(id || '').trim())
                .filter(Boolean)
        )],
        settlementStatus: ['pending', 'processing', 'settled'].includes(settlementStatus) ? settlementStatus : 'pending',
        settledAt: raw?.settledAt ?? null,
        settlementEventId: raw?.settlementEventId ? String(raw.settlementEventId).trim() : null,
        settlementEventPublished: !!raw?.settlementEventPublished,
    };
};

const updateRoomSettlementSnapshot = async (redis, roomId, updater) => {
    if (!redis || !roomId || typeof updater !== 'function') return null;
    const roomKey = PK_ROOM_HASH(roomId);
    const raw = await redis.hget(roomKey, PK_ROOM_DATA_FIELD);
    if (!raw) return null;

    let room;
    try {
        room = JSON.parse(raw);
    } catch (error) {
        console.warn('[LiveBridgeSub] settlement room parse error:', error.message);
        return null;
    }

    room.economy = normalizeSettlementRoomEconomy(room?.economy);
    updater(room);
    room.economy = normalizeSettlementRoomEconomy(room?.economy);
    await redis.hset(roomKey, PK_ROOM_DATA_FIELD, JSON.stringify(room));
    return room;
};

const logSettlementWalletTransaction = async (userId, amount, description, meta) => {
    if (!userId || !amount) return;
    if (!mongoose.isValidObjectId(String(userId))) return;
    try {
        await WalletTransaction.create({
            userId: new mongoose.Types.ObjectId(String(userId)),
            type: 'credit',
            amount,
            unit: 'Silver',
            description,
            source: 'pk_tournament_settlement',
            meta,
        });
    } catch (error) {
        console.warn('[LiveBridgeSub] settlement wallet log error:', error.message);
    }
};

const splitSettlementPool = (totalPrizePool, finalStats = []) => {
    const safePool = Math.max(0, Math.trunc(Number(totalPrizePool) || 0));
    const companyTax = Math.floor(safePool * 0.20);
    const hostBonus = Math.floor(safePool * 0.10);
    const winnersPool = Math.max(0, safePool - companyTax - hostBonus);
    const ranked = (Array.isArray(finalStats) ? finalStats : [])
        .filter((row) => row?.userId)
        .map((row) => ({
            userId: String(row.userId),
            rank: Math.max(1, Math.trunc(Number(row.rank) || 0)),
            score: Math.trunc(Number(row.score) || 0),
            totalTimeTakenMs: Math.max(0, Math.trunc(Number(row.totalTimeTakenMs) || 0)),
        }))
        .sort((a, b) => {
            if (a.rank !== b.rank) return a.rank - b.rank;
            if (b.score !== a.score) return b.score - a.score;
            return a.totalTimeTakenMs - b.totalTimeTakenMs;
        });
    if (ranked.length <= 1) {
        return {
            companyTax,
            hostBonus,
            winnersPool,
            winnerAwards: ranked[0]?.userId ? [{ userId: String(ranked[0].userId), amount: winnersPool, rank: 1 }] : [],
        };
    }

    const firstPrize = Math.floor(winnersPool * 0.65);
    const secondPrize = winnersPool - firstPrize;
    return {
        companyTax,
        hostBonus,
        winnersPool,
        winnerAwards: [
            { userId: String(ranked[0].userId), amount: firstPrize, rank: 1 },
            { userId: String(ranked[1].userId), amount: secondPrize, rank: 2 },
        ],
    };
};

const handleClassroomXpUpdate = async (data) => {
    const filter = buildUserIdentityFilter(data?.userId);
    const xpDelta = Math.max(0, Math.trunc(Number(data?.xpDelta) || 0));
    const coinsDelta = Math.max(0, Math.trunc(Number(data?.coinsDelta) || 0));
    if (!filter || (xpDelta === 0 && coinsDelta === 0)) return;

    try {
        const User = await getUser();
        const updated = await User.findOneAndUpdate(
            filter,
            {
                $inc: {
                    xp: xpDelta,
                    silverBalance: coinsDelta,
                },
            },
            {
                new: true,
                select: "_id userId xp wealthLevel silverBalance",
            }
        ).lean();

        if (!updated) return;

        const nextLevel = wealthLevelFromXp(updated.xp ?? 0);
        if ((updated.wealthLevel ?? 1) !== nextLevel) {
            await User.updateOne(
                { _id: updated._id },
                { $set: { wealthLevel: nextLevel } }
            );
        }
    } catch (err) {
        console.warn("[LiveBridgeSub] classroom:xp_update error:", err.message);
    }
};

const handleClassroomSpinAward = async (data) => {
    const prize = data?.prize || {};
    const type = String(prize.type || "").trim();
    const value = Math.max(0, Math.trunc(Number(prize.value) || 0));
    const userIds = Array.isArray(data?.userIds) ? data.userIds : [];
    if (!type || value <= 0 || userIds.length === 0) return;

    try {
        const User = await getUser();
        const filters = userIds
            .map((id) => buildUserIdentityFilter(id))
            .filter(Boolean);
        if (!filters.length) return;

        const orFilters = filters.flatMap((f) => (f.$or ? f.$or : [f]));
        let inc = null;
        if (type === "coins") {
            inc = { silverBalance: value };
        } else if (type === "xp") {
            inc = { xp: value };
        } else if (type === "xp_mul") {
            inc = { xp: value * 10 };
        }
        if (!inc) return;

        await User.updateMany({ $or: orFilters }, { $inc: inc });

        if (inc.xp) {
            const rows = await User.find({ $or: orFilters })
                .select("_id xp wealthLevel")
                .lean();
            await Promise.all(
                rows
                    .map((row) => {
                        const nextLevel = wealthLevelFromXp(row.xp ?? 0);
                        if ((row.wealthLevel ?? 1) === nextLevel) return null;
                        return User.updateOne(
                            { _id: row._id },
                            { $set: { wealthLevel: nextLevel } }
                        );
                    })
                    .filter(Boolean)
            );
        }
    } catch (err) {
        console.warn("[LiveBridgeSub] classroom:spin_award error:", err.message);
    }
};

const handlePkRewardGranted = async (data) => {
    const filter = buildUserIdentityFilter(data?.userId);
    const silverDelta = Math.max(0, Math.trunc(Number(data?.silverDelta) || 0));
    const xpDelta = Math.max(0, Math.trunc(Number(data?.xpDelta) || 0));
    if (!filter || (silverDelta === 0 && xpDelta === 0)) return;

    try {
        const User = await getUser();
        const updated = await User.findOneAndUpdate(
            filter,
            {
                $inc: {
                    silverBalance: silverDelta,
                    xp: xpDelta,
                },
            },
            {
                new: true,
                select: "_id xp wealthLevel silverBalance",
            }
        ).lean();

        if (!updated) return;

        const nextLevel = wealthLevelFromXp(updated.xp ?? 0);
        if ((updated.wealthLevel ?? 1) !== nextLevel) {
            await User.updateOne(
                { _id: updated._id },
                { $set: { wealthLevel: nextLevel } }
            );
        }
    } catch (err) {
        console.warn("[LiveBridgeSub] pk:reward-granted error:", err.message);
    }
};

const handlePkGameEnded = async (data) => {
    const roomId = String(data?.roomId || '').trim();
    const hostUserId = String(data?.hostUserId || '').trim();
    const settlementEventId = String(data?.settlementEventId || `${roomId}:default`).trim();
    const totalPrizePool = Math.max(0, Math.trunc(Number(data?.totalPrizePool) || 0));
    if (!roomId || !settlementEventId || totalPrizePool <= 0) return;

    const settlementLockRedis = getRedisClient('critical');
    const pkRoomRedis = getPkSettlementRedisClient();
    if (!settlementLockRedis || !pkRoomRedis) {
        console.warn('[LiveBridgeSub] pk:game-ended skipped: Redis unavailable');
        return;
    }
    const redisKey = settlementRedisKey(roomId, settlementEventId);

    try {
        const locked = await settlementLockRedis.set(redisKey, settlementEventId, 'NX', 'EX', 60 * 60 * 24 * 30);
        if (locked !== 'OK') return;

        await updateRoomSettlementSnapshot(pkRoomRedis, roomId, (room) => {
            room.economy = normalizeSettlementRoomEconomy(room?.economy);
            if (hostUserId && !room.economy.hostUserId) room.economy.hostUserId = hostUserId;
            room.economy.settlementEventId = settlementEventId;
            room.economy.settlementStatus = 'processing';
        });

        const User = await getUser();
        const finalStats = Array.isArray(data?.finalStats) ? data.finalStats : data?.rankedUsers;
        const split = splitSettlementPool(totalPrizePool, finalStats);
        const creditOps = [];

        if (hostUserId && split.hostBonus > 0) {
            creditOps.push({
                userId: hostUserId,
                amount: split.hostBonus,
                description: 'PK tournament host bonus',
                meta: {
                    roomId,
                    settlementEventId,
                    role: 'host',
                    totalPrizePool,
                },
            });
        }

        split.winnerAwards.forEach((award) => {
            if (!award?.userId || award.amount <= 0) return;
            creditOps.push({
                userId: award.userId,
                amount: award.amount,
                description: award.rank === 1 ? 'PK tournament 1st prize' : 'PK tournament 2nd prize',
                meta: {
                    roomId,
                    settlementEventId,
                    role: award.rank === 1 ? 'winner_first' : 'winner_second',
                    totalPrizePool,
                },
            });
        });

        for (const op of creditOps) {
            const filter = buildUserIdentityFilter(op.userId);
            if (!filter) continue;
            const updated = await User.findOneAndUpdate(
                filter,
                { $inc: { silverBalance: op.amount } },
                { new: true, select: '_id silverBalance' }
            );
            if (!updated?._id) continue;
            await logSettlementWalletTransaction(updated._id, op.amount, op.description, op.meta);
        }

        await updateRoomSettlementSnapshot(redis, roomId, (room) => {
            room.economy = normalizeSettlementRoomEconomy(room?.economy);
            room.economy.settlementEventId = settlementEventId;
            room.economy.settlementStatus = 'settled';
            room.economy.settledAt = Date.now();
        });
    } catch (err) {
        await updateRoomSettlementSnapshot(redis, roomId, (room) => {
            room.economy = normalizeSettlementRoomEconomy(room?.economy);
            room.economy.settlementEventId = settlementEventId;
            room.economy.settlementStatus = 'pending';
        }).catch(() => {});
        await redis.del(redisKey).catch(() => {});
        console.warn("[LiveBridgeSub] pk:game-ended error:", err.message);
    }
};

const handlePkExitPenalty = async (data) => {
    const roomId = String(data?.roomId || '').trim();
    const userId = String(data?.userId || '').trim();
    if (!roomId || !userId) return;

    try {
        await applyPkExitPenaltySettlement({
            userId,
            roomId,
            hostUserId: data?.hostUserId,
            penaltyKey: data?.penaltyKey,
            trigger: data?.trigger || 'disconnect_timeout',
            enforceActiveRoom: false,
            ip: null,
        });
    } catch (err) {
        console.warn("[LiveBridgeSub] pk:exit-penalty error:", err.message);
    }
};

// ── Dispatcher ────────────────────────────────────────────────────────────

const EVENT_HANDLERS = {
    "quiz:round-ended": handleQuizRoundEnded,
    "room:joined":      handleRoomJoined,
    "room:created":     (data) => { handleRoomCreated(data).catch(() => {}); },
    "classroom:xp_update": (data) => { handleClassroomXpUpdate(data).catch(() => {}); },
    "classroom:spin_award": (data) => { handleClassroomSpinAward(data).catch(() => {}); },
    "pk:reward-granted": (data) => { handlePkRewardGranted(data).catch(() => {}); },
    "pk:game-ended": (data) => { handlePkGameEnded(data).catch(() => {}); },
    "pk:exit-penalty": (data) => { handlePkExitPenalty(data).catch(() => {}); },
};

const dispatch = (raw) => {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        console.warn("[LiveBridgeSub] Failed to parse message:", raw?.slice(0, 100));
        return;
    }

    const { event, data } = parsed;
    if (!event) return;

    const handler = EVENT_HANDLERS[event];
    if (!handler) return;

    try {
        // Handlers are synchronous (enqueue only). Async flush runs on timer.
        handler(data || {});
    } catch (err) {
        console.warn(`[LiveBridgeSub] Handler error for "${event}":`, err.message);
    }
};

const LIVE_BRIDGE_DEBUG = process.env.LIVE_BRIDGE_DEBUG === "1";

/**
 * aipc:fcm:push — JSON body from live-server (not wrapped in { event, data }).
 * Types: YOLO_LIVE | PK_BATTLE | CLASSROOM_LIVE
 */
const dispatchBackendPush = (raw) => {
    if (LIVE_BRIDGE_DEBUG) {
        console.log(
            `[DEBUG - SUBSCRIBER] 📥 Message received on aipc:fcm:push:`,
            typeof raw === "string" ? raw.slice(0, 800) : raw,
        );
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        console.warn("[LiveBridgeSub] push channel parse error:", raw?.slice(0, 80));
        return;
    }

    const data = parsed;
    const t = data?.type;

    switch (t) {
        case "YOLO_LIVE": {
            if (LIVE_BRIDGE_DEBUG) {
                console.log(`[DEBUG - SUBSCRIBER] 🔀 Routing → YOLO_LIVE | roomId=${data.roomId}`);
            }
            const { roomId, userId, userName, title, body } = data;
            if (!roomId || !userId) {
                if (LIVE_BRIDGE_DEBUG) {
                    console.log(`[DEBUG - SUBSCRIBER] ⛔ YOLO_LIVE dropped — missing roomId or userId`);
                }
                return;
            }
            const pushTitle = title || `${userName || "Someone"} is Live! 🎙️`;
            const pushBody  = body || "Tap to join the conversation.";
            notifyYoloLiveFollowersPush({
                roomId,
                userId,
                title: pushTitle,
                body:  pushBody,
                roomTitle: data.roomTitle,
            }).catch((err) => console.warn("[LiveBridgeSub] YOLO_LIVE push error:", err.message));
            break;
        }
        case "PK_ROOM_LIVE": {
            if (LIVE_BRIDGE_DEBUG) {
                console.log(
                    `[DEBUG - SUBSCRIBER] 🔀 Routing → PK_ROOM_LIVE | roomId=${data.roomId} | host=${data.userId}`,
                );
            }
            notifyPkRoomLiveFollowersPush({
                roomId: data.roomId,
                userId: data.userId,
                userName: data.userName,
                roomName: data.roomName,
            }).catch((err) => console.warn("[LiveBridgeSub] PK_ROOM_LIVE push error:", err.message));
            break;
        }
        case "PK_BATTLE": {
            if (LIVE_BRIDGE_DEBUG) {
                console.log(
                    `[DEBUG - SUBSCRIBER] 🔀 Routing → PK_BATTLE | roomId=${data.roomId} | hostA=${data.hostA} | hostB=${data.hostB}`,
                );
            }
            notifyPKBattleFollowersPush(data).catch((err) =>
                console.warn("[LiveBridgeSub] PK_BATTLE push error:", err.message),
            );
            break;
        }
        case "CLASSROOM_LIVE": {
            if (LIVE_BRIDGE_DEBUG) {
                console.log(
                    `[DEBUG - SUBSCRIBER] 🔀 Routing → CLASSROOM_LIVE | roomId=${data.roomId} | courseId=${data.courseId || "—"} | batchId=${data.batchId || "—"}`,
                );
            }
            notifyClassroomStudentsPush(data).catch((err) =>
                console.warn("[LiveBridgeSub] CLASSROOM_LIVE push error:", err.message),
            );
            break;
        }
        default: {
            if (LIVE_BRIDGE_DEBUG) {
                console.log(`[DEBUG - SUBSCRIBER] ⚠️ Unknown push type (ignored):`, t);
            }
        }
    }
};

// ── Subscriber boot ───────────────────────────────────────────────────────

let _subClient = null;

/**
 * startLiveBridgeSubscriber
 *
 * Creates a dedicated ioredis subscriber client and starts listening for
 * live-server events. Waits for the TCP connection to be established
 * before issuing SUBSCRIBE (avoids "Stream isn't writeable" with
 * enableOfflineQueue:false).
 *
 * Idempotent — safe to call multiple times; only starts once.
 *
 * @returns {Promise<void>}
 */
export const startLiveBridgeSubscriber = async () => {
    if (_subClient) return;

    // Use localRedis (high-frequency pub/sub); falls back to cloud if local is down
    const client = createLocalSubscriber();
    if (!client) {
        console.warn("[LiveBridgeSub] Skipped — no Redis (degraded mode)");
        return;
    }

    // Permanent listeners registered immediately
    client.on("error", (err) => {
        if (err?.code === "ECONNRESET") return;
        console.warn("[LiveBridgeSub] Redis error:", err.message);
    });
    client.on("end", () =>
        console.warn("[LiveBridgeSub] Redis subscriber disconnected")
    );

    try {
        // Wait for TCP connection before issuing SUBSCRIBE.
        // With enableOfflineQueue:false, subscribing before the stream is
        // writeable throws "Stream isn't writeable" — this await prevents that.
        await new Promise((resolve, reject) => {
            const timer    = setTimeout(() => reject(new Error("connect timeout (15 s)")), 15_000);
            const onConnect = () => { clearTimeout(timer); resolve(); };
            const onError   = (err) => { clearTimeout(timer); reject(err); };
            client.once("connect", onConnect);
            client.once("error",   onError);
        });

        console.log("[LiveBridgeSub] Redis subscriber connected");

        await client.subscribe(LIVE_EVENTS_CH, BACKEND_PUSH_CH);
        console.log(`[LiveBridgeSub] ✅ Listening on: ${LIVE_EVENTS_CH}, ${BACKEND_PUSH_CH}`);

        client.on("message", (channel, raw) => {
            if (channel === LIVE_EVENTS_CH) dispatch(raw);
            else if (channel === BACKEND_PUSH_CH) dispatchBackendPush(raw);
        });

        _subClient = client; // Only stored after confirmed subscription
    } catch (err) {
        console.error("[LiveBridgeSub] Failed to start:", err.message);
        try { client.disconnect(); } catch (_) {}
        _subClient = null;
    }
};

export default { startLiveBridgeSubscriber };
