/**
 * ======================================================================================
 * Quiz Ladder (client route /kbc-exam)
 * ======================================================================================
 * Rules (economy):
 *  • Ladder shows POINTS (same numbers as before). 1,00,000 points = 1 in-app Gold coin.
 *  • Safe rungs below 1L points credit 0 Gold (floor(points / 100_000)).
 *  • Max 1 ladder session per user per IST calendar day (claim-slot + complete).
 * ======================================================================================
 */

import express from 'express';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import { protect, optionalAuth } from '../middleware/authMiddleware.js';
import KbcLadderWinner from '../models/kbcLadderWinnerModel.js';
import User from '../models/userModel.js';
import WalletTransaction from '../models/transactionModel.js';
import { cacheWallet, logActivity, ACT } from '../services/activityTracker.js';
import { getRedisClient } from '../config/redis.js';
import {
    getOrBuildDailyLadderQuestions,
    markLadderQuestionsSeen,
    clearKbcProgress,
} from '../services/kbcQuizService.js';

const router = express.Router();

/** 1,00,000 ladder points → 1 Gold (wallet). */
const POINTS_PER_GOLD = 100_000;

/** Max Gold from Quiz Ladder per UTC day (practice still allowed; extra Gold not credited). */
const KBC_DAILY_GOLD_CAP = Math.max(1, Number(process.env.KBC_DAILY_GOLD_CAP || 500));

const HOST_TOURNAMENT_GOLD = Math.max(0, Number(process.env.KBC_TOURNAMENT_HOST_GOLD || 10));

function getUtcYmd() {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const d = String(now.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** q → ladder points (must match aipc-app kbc-exam/[id].jsx PRIZE_LADDER). */
const POINTS_BY_Q = {
    1: 5,
    2: 10,
    3: 25,
    4: 50,
    5: 100,
    6: 200,
    7: 400,
    8: 800,
    9: 1600,
    10: 3200,
    11: 6400,
    12: 12500,
    13: 25000,
    14: 50000,
    15: 100000,
};

function getIstYmd() {
    const now = new Date();
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(now.getTime() + IST_OFFSET_MS);
    const y = nowIST.getUTCFullYear();
    const m = String(nowIST.getUTCMonth() + 1).padStart(2, '0');
    const d = String(nowIST.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function slotKey(userId) {
    return `kbc:slot:${userId}:${getIstYmd()}`;
}

function getSafeZonePoints(questionIndex0) {
    const safeZones = [4, 9, 14];
    let pts = 0;
    for (const sz of safeZones) {
        if (questionIndex0 > sz) {
            const q = sz + 1;
            pts = POINTS_BY_Q[q] || 0;
        }
    }
    return pts;
}

function expectedPoints(won, questionReached) {
    const qr = Number(questionReached);
    if (!Number.isFinite(qr) || qr < 1 || qr > 15) return null;
    if (won) {
        if (qr !== 15) return null;
        return POINTS_BY_Q[15];
    }
    return getSafeZonePoints(qr - 1);
}

const writeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 50,
    message: { success: false, message: 'Too many requests.' },
    validate: { trustProxy: false },
});

const readLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 50,
    message: { success: false, message: 'Too many requests.' },
    validate: { trustProxy: false },
});

async function logWalletTransaction(userId, payload) {
    try {
        const uid = new mongoose.Types.ObjectId(String(userId));
        await WalletTransaction.create({
            userId: uid,
            type: payload.type,
            amount: payload.amount,
            unit: 'Gold',
            description: payload.description || '',
            source: 'quiz-ladder',
            meta: payload.meta ?? null,
        });
        const top10 = await WalletTransaction.find({ userId: uid })
            .sort({ createdAt: -1 })
            .limit(10)
            .select('_id')
            .lean();
        if (top10.length === 10) {
            const top10Ids = top10.map((t) => t._id);
            await WalletTransaction.deleteMany({ userId: uid, _id: { $nin: top10Ids } });
        }
    } catch (e) {
        console.warn('[kbc] logWalletTransaction failed', e?.message);
    }
}

/**
 * GET /kbc/daily — can user start or resume today (IST)?
 */
router.get('/daily', protect, readLimiter, async (req, res) => {
    try {
        const userId = req.user.id;
        const redis = getRedisClient('critical');
        const key = slotKey(userId);
        let v;
        try {
            v = await redis.get(key);
        } catch (e) {
            console.warn('[kbc/daily] Redis get failed', e?.message);
            return res.status(503).json({ success: false, message: 'Service temporarily unavailable.' });
        }
        const utcYmd = getUtcYmd();
        let goldCap = { dailyLimit: KBC_DAILY_GOLD_CAP, wonTodayUtc: 0, remaining: KBC_DAILY_GOLD_CAP, atCap: false };
        try {
            const u = await User.findById(userId).select('kbcGoldCapUtcYmd kbcGoldWonUtc').lean();
            let won = 0;
            if (u?.kbcGoldCapUtcYmd === utcYmd) won = Number(u.kbcGoldWonUtc) || 0;
            goldCap = {
                dailyLimit: KBC_DAILY_GOLD_CAP,
                wonTodayUtc: won,
                remaining: Math.max(0, KBC_DAILY_GOLD_CAP - won),
                atCap: won >= KBC_DAILY_GOLD_CAP,
            };
        } catch (_) { /* ignore */ }

        if (v === 'done') {
            return res.status(200).json({
                success: true,
                canPlay: false,
                reason: 'finished',
                istDate: getIstYmd(),
                kbcGoldCap: goldCap,
                message: 'You already finished Quiz Ladder today. Next run after midnight IST.',
            });
        }
        if (v) {
            return res.status(200).json({
                success: true,
                canPlay: true,
                resume: true,
                sessionToken: v,
                istDate: getIstYmd(),
                kbcGoldCap: goldCap,
            });
        }
        return res.status(200).json({
            success: true,
            canPlay: true,
            resume: false,
            istDate: getIstYmd(),
            kbcGoldCap: goldCap,
        });
    } catch (err) {
        console.error('[kbc/daily]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

/**
 * POST /kbc/claim-slot — bind one session token to this IST day (one run per day).
 * Body: { sessionToken: string }
 */
/**
 * POST /kbc/session-questions
 * Daily IST bundle: 15 MCQs from the selected bank (no repeat until pool resets), AI top-up if short.
 * Body: { bankId, category?, difficulty?, examYear? }
 */
router.post('/session-questions', protect, writeLimiter, async (req, res) => {
    try {
        const userId = req.user.id;
        const {
            bankId,
            category,
            difficulty,
            examYear,
            customSyllabus,
            replayLastBundle,
        } = req.body || {};
        if (!bankId) {
            return res.status(400).json({ success: false, message: 'bankId is required.' });
        }
        const result = await getOrBuildDailyLadderQuestions({
            userId,
            bankId: String(bankId),
            category: String(category || 'gk'),
            difficulty: String(difficulty || 'medium'),
            examYear: Number(examYear) || new Date().getFullYear(),
            customSyllabus: typeof customSyllabus === 'string' ? customSyllabus : '',
            replayLastBundle: !!replayLastBundle,
        });
        if (result.error === 'BANK_NOT_FOUND') {
            return res.status(404).json({ success: false, message: 'Bank not found.' });
        }
        return res.status(200).json({
            success: true,
            questions: result.questions || [],
            istYmd: result.istYmd,
            bankTitle: result.bankTitle || '',
            source: result.source || 'fresh',
        });
    } catch (err) {
        console.error('[kbc/session-questions]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

/**
 * POST /kbc/reset-progress
 * Clears seen question IDs for this bank (fresh pool). Body: { bankId }
 */
router.post('/reset-progress', protect, writeLimiter, async (req, res) => {
    try {
        const { bankId } = req.body || {};
        if (!bankId) {
            return res.status(400).json({ success: false, message: 'bankId is required.' });
        }
        await clearKbcProgress(req.user.id, String(bankId));
        return res.status(200).json({ success: true });
    } catch (err) {
        console.error('[kbc/reset-progress]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

/**
 * GET /kbc/winners — verified full ladder (Q15) completions; profile + optional isFollowing.
 */
router.get('/winners', optionalAuth, readLimiter, async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
        const rows = await KbcLadderWinner.find({ verificationStatus: 'verified' })
            .sort({ verifiedAt: -1, createdAt: -1 })
            .limit(limit)
            .populate('userId', 'name photoUrl userId')
            .lean();

        let followingSet = new Set();
        const viewerId = req.user?._id || req.user?.id;
        if (viewerId) {
            const u = await User.findById(viewerId).select('following').lean();
            followingSet = new Set((u?.following || []).map((id) => id.toString()));
        }

        const winners = rows.map((r) => {
            const pu = r.userId;
            const uid = pu?._id?.toString?.() || '';
            return {
                id: r._id,
                wonAt: r.verifiedAt || r.createdAt,
                category: r.category || '',
                pointsWon: r.pointsWon,
                user: pu
                    ? {
                          _id: pu._id,
                          name: pu.name,
                          photoUrl: pu.photoUrl,
                          userId: pu.userId,
                      }
                    : null,
                isFollowing: uid ? followingSet.has(uid) : false,
            };
        });

        return res.status(200).json({ success: true, winners });
    } catch (err) {
        console.error('[kbc/winners]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

router.get('/tournament/live', readLimiter, async (req, res) => {
    try {
        const redis = getRedisClient('critical');
        if (!redis) return res.status(200).json({ success: true, tournament: null });
        let raw;
        try {
            raw = await redis.get('kbc:live:tournament');
        } catch (e) {
            console.warn('[kbc/tournament/live]', e?.message);
            return res.status(200).json({ success: true, tournament: null });
        }
        if (!raw) return res.status(200).json({ success: true, tournament: null });
        try {
            return res.status(200).json({ success: true, tournament: JSON.parse(raw) });
        } catch {
            return res.status(200).json({ success: true, tournament: null });
        }
    } catch (err) {
        console.error('[kbc/tournament/live]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

/**
 * POST /kbc/tournament/host
 * Spend Gold to announce a live tournament (Redis + pubsub for live servers).
 * Body: { roomId?, title?, entryFeeGold? }
 */
router.post('/tournament/host', protect, writeLimiter, async (req, res) => {
    try {
        const userId = req.user.id;
        const body = req.body || {};
        const roomId =
            typeof body.roomId === 'string' && body.roomId.trim()
                ? body.roomId.trim().slice(0, 120)
                : `kbc-${userId}-${Date.now()}`;
        const title = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : 'Live KBC Tournament';
        const entryFeeGold = Math.max(0, Math.min(500, Number(body.entryFeeGold) || 0));

        let updatedHost = null;
        if (HOST_TOURNAMENT_GOLD > 0) {
            updatedHost = await User.findOneAndUpdate(
                { _id: userId, goldBalance: { $gte: HOST_TOURNAMENT_GOLD } },
                { $inc: { goldBalance: -HOST_TOURNAMENT_GOLD } },
                { new: true }
            ).select('goldBalance name').lean();
            if (!updatedHost) {
                return res.status(400).json({
                    success: false,
                    message: `You need at least ${HOST_TOURNAMENT_GOLD} Gold to host.`,
                });
            }
        } else {
            updatedHost = await User.findById(userId).select('goldBalance name').lean();
            if (!updatedHost) {
                return res.status(404).json({ success: false, message: 'User not found.' });
            }
        }

        const payload = {
            roomId,
            title,
            hostName: updatedHost?.name || 'Player',
            hostId: String(userId),
            entryFeeGold,
            ts: Date.now(),
        };
        const redis = getRedisClient('critical');
        if (redis) {
            try {
                await redis.set('kbc:live:tournament', JSON.stringify(payload), 'EX', 6 * 3600);
                await redis.publish('aipc:kbc:live', JSON.stringify(payload));
            } catch (e) {
                console.warn('[kbc/tournament/host] redis', e?.message);
            }
        }

        return res.status(200).json({
            success: true,
            tournament: payload,
            costGold: HOST_TOURNAMENT_GOLD,
            goldBalance: updatedHost?.goldBalance ?? 0,
        });
    } catch (err) {
        console.error('[kbc/tournament/host]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

router.post('/claim-slot', protect, writeLimiter, async (req, res) => {
    try {
        const userId = req.user.id;
        const sessionToken =
            typeof req.body?.sessionToken === 'string' ? req.body.sessionToken.trim() : '';
        if (sessionToken.length < 8 || sessionToken.length > 128) {
            return res.status(400).json({ success: false, message: 'Invalid sessionToken.' });
        }

        const redis = getRedisClient('critical');
        const key = slotKey(userId);
        let existing;
        try {
            existing = await redis.get(key);
        } catch (e) {
            console.warn('[kbc/claim-slot] Redis get failed', e?.message);
            return res.status(503).json({ success: false, message: 'Service temporarily unavailable.' });
        }

        if (existing === 'done') {
            return res.status(403).json({
                success: false,
                code: 'DAILY_DONE',
                message: 'You already completed Quiz Ladder today (IST).',
            });
        }
        if (existing === sessionToken) {
            return res.status(200).json({ success: true, claimed: true, resume: true, istDate: getIstYmd() });
        }
        if (existing) {
            return res.status(403).json({
                success: false,
                code: 'DAILY_SESSION',
                message: 'Another Quiz Ladder session is active for today. Use the same device or continue from the hub.',
            });
        }

        try {
            await redis.set(key, sessionToken, 'EX', 48 * 3600);
        } catch (e) {
            console.warn('[kbc/claim-slot] Redis set failed', e?.message);
            return res.status(503).json({ success: false, message: 'Service temporarily unavailable.' });
        }

        return res.status(200).json({ success: true, claimed: true, resume: false, istDate: getIstYmd() });
    } catch (err) {
        console.error('[kbc/claim-slot]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

/**
 * POST /kbc/complete
 * Body: { pointsWon | coinsWon, category, questionReached, won, gameSessionId }
 * gameSessionId must match the slot token from claim-slot for this IST day.
 */
router.post('/complete', protect, writeLimiter, async (req, res) => {
    try {
        const userId = req.user.id;
        const body = req.body || {};
        const rawPts = body.pointsWon != null ? body.pointsWon : body.coinsWon;
        const points = Number(rawPts);
        const { category, questionReached, won, gameSessionId, bankId } = body;

        if (!Number.isFinite(points) || points < 0 || points > POINTS_BY_Q[15]) {
            return res.status(400).json({ success: false, message: 'Invalid pointsWon.' });
        }

        const expected = expectedPoints(!!won, questionReached);
        if (expected === null || points !== expected) {
            return res.status(400).json({ success: false, message: 'Points do not match game outcome.' });
        }

        const sid =
            typeof gameSessionId === 'string' ? gameSessionId.trim() : '';
        if (sid.length < 8 || sid.length > 128) {
            return res.status(400).json({
                success: false,
                message: 'Missing or invalid gameSessionId.',
            });
        }

        const redis = getRedisClient('critical');
        const dayKey = slotKey(userId);
        const dedupeKey = `aipc:kbc:complete:${sid}`;

        let slotVal;
        try {
            slotVal = await redis.get(dayKey);
        } catch (e) {
            console.warn('[kbc/complete] Redis get slot failed', e?.message);
            return res.status(503).json({
                success: false,
                message: 'Could not verify daily session. Try again.',
            });
        }

        if (slotVal === 'done') {
            let dup;
            try {
                dup = await redis.get(dedupeKey);
            } catch (_) { /* ignore */ }
            if (dup) {
                const u = await User.findById(userId).select('goldBalance kbcGoldCapUtcYmd kbcGoldWonUtc').lean();
                const rawGoldDup = Math.floor(points / POINTS_PER_GOLD);
                const utcY = getUtcYmd();
                let won = 0;
                if (u?.kbcGoldCapUtcYmd === utcY) won = Number(u.kbcGoldWonUtc) || 0;
                const roomL = Math.max(0, KBC_DAILY_GOLD_CAP - won);
                const creditedDup = Math.min(rawGoldDup, roomL);
                return res.status(200).json({
                    success: true,
                    duplicate: true,
                    pointsWon: points,
                    goldCredited: creditedDup,
                    goldBalance: u?.goldBalance ?? 0,
                    dayClosed: true,
                    goldCapped: rawGoldDup > creditedDup,
                    kbcGoldCap: {
                        dailyLimit: KBC_DAILY_GOLD_CAP,
                        wonTodayUtc: won,
                        remaining: roomL,
                    },
                });
            }
            return res.status(409).json({
                success: false,
                message: 'This day is already closed.',
            });
        }
        if (slotVal !== sid) {
            return res.status(403).json({
                success: false,
                code: 'SLOT_MISMATCH',
                message: 'Session does not match today’s Quiz Ladder slot. Claim a slot first.',
            });
        }

        let setOk;
        try {
            setOk = await redis.set(dedupeKey, String(userId), 'EX', 7 * 24 * 3600, 'NX');
        } catch (e) {
            console.warn('[kbc/complete] Redis SET dedupe failed', e?.message);
            return res.status(503).json({
                success: false,
                message: 'Could not verify session. Try again in a moment.',
            });
        }

        const rawGold = Math.floor(points / POINTS_PER_GOLD);
        const utcYmd = getUtcYmd();

        if (setOk !== 'OK') {
            const existingGold = await User.findById(userId).select('goldBalance kbcGoldCapUtcYmd kbcGoldWonUtc').lean();
            let won = 0;
            if (existingGold?.kbcGoldCapUtcYmd === utcYmd) won = Number(existingGold.kbcGoldWonUtc) || 0;
            const roomLeft = Math.max(0, KBC_DAILY_GOLD_CAP - won);
            const creditedDup = Math.min(rawGold, roomLeft);
            return res.status(200).json({
                success: true,
                duplicate: true,
                pointsWon: points,
                goldCredited: creditedDup,
                goldBalance: existingGold?.goldBalance ?? 0,
                dayClosed: true,
                goldCapped: rawGold > creditedDup,
                kbcGoldCap: {
                    dailyLimit: KBC_DAILY_GOLD_CAP,
                    wonTodayUtc: won,
                    remaining: roomLeft,
                },
            });
        }

        const preUser = await User.findById(userId).select('goldBalance silverBalance kbcGoldCapUtcYmd kbcGoldWonUtc').lean();
        if (!preUser) {
            try {
                await redis.del(dedupeKey);
            } catch (_) { /* ignore */ }
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        let wonToday = 0;
        if (preUser.kbcGoldCapUtcYmd === utcYmd) wonToday = Number(preUser.kbcGoldWonUtc) || 0;
        const roomLeft = Math.max(0, KBC_DAILY_GOLD_CAP - wonToday);
        const goldToAdd = Math.min(rawGold, roomLeft);
        const goldCapped = rawGold > goldToAdd && rawGold > 0;

        let updated;
        if (goldToAdd > 0) {
            if (preUser.kbcGoldCapUtcYmd !== utcYmd) {
                updated = await User.findOneAndUpdate(
                    { _id: userId },
                    {
                        $set: { kbcGoldCapUtcYmd: utcYmd, kbcGoldWonUtc: goldToAdd },
                        $inc: { goldBalance: goldToAdd },
                    },
                    { new: true, select: 'goldBalance silverBalance kbcGoldWonUtc' }
                ).lean();
            } else {
                updated = await User.findOneAndUpdate(
                    { _id: userId },
                    { $inc: { goldBalance: goldToAdd, kbcGoldWonUtc: goldToAdd } },
                    { new: true, select: 'goldBalance silverBalance kbcGoldWonUtc' }
                ).lean();
            }
        } else {
            updated = await User.findById(userId).select('goldBalance silverBalance kbcGoldWonUtc').lean();
        }

        if (!updated) {
            try {
                await redis.del(dedupeKey);
            } catch (_) { /* ignore */ }
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (goldToAdd > 0) {
            await logWalletTransaction(userId, {
                type: 'QUIZ_LADDER_REWARD',
                amount: goldToAdd,
                description: `Quiz Ladder (+${goldToAdd} Gold from ${points} pts)`,
                meta: {
                    category: typeof category === 'string' ? category.slice(0, 64) : '',
                    questionReached: Number(questionReached),
                    won: !!won,
                    points,
                    pointsPerGold: POINTS_PER_GOLD,
                    goldCapped,
                    rawGoldAttempted: rawGold,
                },
            });
        }

        await cacheWallet(userId, updated);
        await logActivity(userId, ACT.EXAM_COMPLETE, {
            kind: 'quiz_ladder',
            points,
            goldCredited: goldToAdd,
            questionReached: Number(questionReached),
            won: !!won,
            goldCapped,
        });

        if (won) {
            try {
                await KbcLadderWinner.create({
                    userId,
                    gameSessionId: sid,
                    pointsWon: points,
                    category: typeof category === 'string' ? category.slice(0, 64) : '',
                    bankId: bankId ? String(bankId).slice(0, 64) : '',
                    questionReached: Number(questionReached) || 15,
                });
            } catch (e) {
                if (e?.code !== 11000) {
                    console.warn('[kbc/complete] KbcLadderWinner create', e?.message);
                }
            }
        }

        try {
            await redis.set(dayKey, 'done', 'EX', 48 * 3600);
        } catch (e) {
            console.warn('[kbc/complete] Redis set done failed', e?.message);
        }

        if (bankId) {
            try {
                await markLadderQuestionsSeen(userId, String(bankId));
            } catch (e) {
                console.warn('[kbc/complete] markLadderQuestionsSeen', e?.message);
            }
        }

        const wonAfter = Number(updated.kbcGoldWonUtc) || 0;
        return res.status(200).json({
            success: true,
            pointsWon: points,
            goldCredited: goldToAdd,
            pointsPerGold: POINTS_PER_GOLD,
            goldBalance: updated.goldBalance ?? 0,
            dayClosed: true,
            goldCapped,
            practiceNote: goldCapped
                ? `Daily Quiz Ladder Gold cap reached (${KBC_DAILY_GOLD_CAP}/UTC day). Points still count for fun; no extra Gold until UTC midnight.`
                : undefined,
            kbcGoldCap: {
                dailyLimit: KBC_DAILY_GOLD_CAP,
                wonTodayUtc: wonAfter,
                remaining: Math.max(0, KBC_DAILY_GOLD_CAP - wonAfter),
            },
        });
    } catch (err) {
        console.error('[kbc/complete]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

export default router;
