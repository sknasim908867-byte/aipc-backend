/**
 * Daily Current Affairs + Daily GK — 24h IST leaderboard, finalize at midnight.
 */

import mongoose from 'mongoose';
import User from '../models/userModel.js';
import KbcDailyRank from '../models/kbcDailyRankModel.js';
import { getRedisClient } from '../config/redis.js';

const CATEGORY_LABELS = {
    upsc: 'UPSC',
    ssc: 'SSC',
    banking: 'Banking',
    railway: 'Railway',
    neet: 'NEET',
    jee: 'JEE',
    defence: 'Defence',
    gk: 'General GK',
    others: 'Others',
};

export function getIstYmd(date = new Date()) {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(date.getTime() + IST_OFFSET_MS);
    const y = nowIST.getUTCFullYear();
    const m = String(nowIST.getUTCMonth() + 1).padStart(2, '0');
    const d = String(nowIST.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function getYesterdayIstYmd() {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const yesterday = new Date(Date.now() - 86400000);
    return getIstYmd(yesterday);
}

/** Milliseconds until next IST midnight. */
export function msUntilIstMidnight() {
    const now = Date.now();
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now + IST_OFFSET_MS);
    const endIst = Date.UTC(
        istNow.getUTCFullYear(),
        istNow.getUTCMonth(),
        istNow.getUTCDate() + 1,
        0, 0, 0, 0
    );
    return Math.max(0, endIst - IST_OFFSET_MS - now);
}

function normalizeMode(mode) {
    const m = String(mode || 'ca').toLowerCase();
    return m === 'gk' ? 'gk' : 'ca';
}

function normalizeCategory(cat) {
    const c = String(cat || 'gk').toLowerCase().slice(0, 64);
    return c || 'gk';
}

function rankZsetKey(mode, category, istYmd) {
    return `kbc:dailyrank:${normalizeMode(mode)}:${normalizeCategory(category)}:${istYmd}`;
}

function slotRedisKey(userId, mode, category, istYmd) {
    return `kbc:dailyrank:slot:${userId}:${normalizeMode(mode)}:${normalizeCategory(category)}:${istYmd}`;
}

function bundleRedisKey(userId, mode, category, istYmd) {
    return `kbc:dailyrank:bundle:${userId}:${normalizeMode(mode)}:${normalizeCategory(category)}:${istYmd}`;
}

export function getCaSyllabusForCategory(category) {
    const cat = normalizeCategory(category);
    const map = {
        upsc: 'UPSC Civil Services Prelims — national & international current affairs, government schemes, reports, appointments, indices (last 60 days).',
        ssc: 'SSC CGL/CHSL/GD — government schemes, appointments, awards, sports, science & tech news (last 45 days).',
        banking: 'IBPS/SBI/RBI — monetary policy, RBI circulars, banking mergers, economy, financial news (last 45 days).',
        railway: 'RRB NTPC/Group D — rail projects, appointments, national news relevant to railway exams (last 45 days).',
        neet: 'NEET/medical — health policy, ICMR/WHO updates, diseases, Nobel medicine, science news (last 45 days).',
        jee: 'JEE/STEM — ISRO, space missions, Nobel physics/chemistry, tech breakthroughs (last 45 days).',
        defence: 'NDA/CDS/AFCAT — military exercises, treaties, defence appointments, geopolitics (last 45 days).',
        gk: 'Daily General Knowledge — India & world news, sports, awards, books, obituaries, appointments (last 30 days).',
        others: 'General competitive exam current affairs — mixed national/international news for state PSC & misc exams (last 45 days).',
    };
    return map[cat] || map.gk;
}

export function getGkSyllabus() {
    return 'Daily General Knowledge quiz — India & world current affairs, sports, awards, books, science snippets, appointments (last 30 days). No exam-specific trap; crisp MCQs only.';
}

export { bundleRedisKey };

/**
 * Record score on live leaderboard (best score wins for the day).
 */
export async function submitDailyRankScore({
    userId,
    mode,
    category,
    pointsWon,
    questionReached,
    gameSessionId,
}) {
    const m = normalizeMode(mode);
    const cat = m === 'gk' ? 'gk' : normalizeCategory(category);
    const istYmd = getIstYmd();
    const uid = String(userId);
    const pts = Math.max(0, Number(pointsWon) || 0);
    const qr = Math.max(1, Math.min(15, Number(questionReached) || 1));
    const sid = String(gameSessionId || '').slice(0, 128);

    const redis = getRedisClient('critical');
    if (!redis) {
        return { ok: false, error: 'REDIS_UNAVAILABLE' };
    }

    const slotKey = slotRedisKey(uid, m, cat, istYmd);
    let slotVal;
    try {
        slotVal = await redis.get(slotKey);
    } catch (e) {
        console.warn('[kbcDailyCa] slot get', e?.message);
        return { ok: false, error: 'REDIS_UNAVAILABLE' };
    }

    if (slotVal === 'done') {
        return { ok: true, alreadySubmitted: true, istYmd, mode: m, category: cat };
    }
    if (sid && slotVal && slotVal !== sid) {
        return { ok: false, error: 'SLOT_MISMATCH' };
    }

    const zkey = rankZsetKey(m, cat, istYmd);
    let prevScore = 0;
    try {
        const prev = await redis.zscore(zkey, uid);
        prevScore = prev != null ? Number(prev) : 0;
    } catch (_) { /* ignore */ }

    const newScore = Math.max(prevScore, pts);
    try {
        await redis.zadd(zkey, newScore, uid);
        await redis.expire(zkey, 72 * 3600);
        if (sid) {
            await redis.set(slotKey, 'done', 'EX', 48 * 3600);
        }
        await redis.hset(
            `kbc:dailyrank:meta:${m}:${cat}:${istYmd}:${uid}`,
            'questionReached', String(qr),
            'pointsWon', String(newScore),
            'updatedAt', String(Date.now())
        );
        await redis.expire(`kbc:dailyrank:meta:${m}:${cat}:${istYmd}:${uid}`, 72 * 3600);
    } catch (e) {
        console.warn('[kbcDailyCa] zadd', e?.message);
        return { ok: false, error: 'REDIS_UNAVAILABLE' };
    }

    let myRank = null;
    try {
        const revRank = await redis.zrevrank(zkey, uid);
        myRank = revRank != null ? revRank + 1 : null;
    } catch (_) { /* ignore */ }

    const totalPlayers = await redis.zcard(zkey).catch(() => 0);

    return {
        ok: true,
        istYmd,
        mode: m,
        category: cat,
        pointsWon: newScore,
        questionReached: qr,
        myRank,
        totalPlayers,
        improved: newScore > prevScore,
    };
}

export async function claimDailyRankSlot(userId, mode, category, sessionToken) {
    const m = normalizeMode(mode);
    const cat = m === 'gk' ? 'gk' : normalizeCategory(category);
    const istYmd = getIstYmd();
    const sid = String(sessionToken || '').trim();
    if (sid.length < 8 || sid.length > 128) {
        return { ok: false, error: 'INVALID_TOKEN' };
    }

    const redis = getRedisClient('critical');
    if (!redis) return { ok: false, error: 'REDIS_UNAVAILABLE' };

    const key = slotRedisKey(String(userId), m, cat, istYmd);
    let existing;
    try {
        existing = await redis.get(key);
    } catch (e) {
        return { ok: false, error: 'REDIS_UNAVAILABLE' };
    }

    if (existing === 'done') {
        return { ok: false, canPlay: false, reason: 'finished', istYmd };
    }
    if (existing === sid) {
        return { ok: true, claimed: true, resume: true, istYmd };
    }
    if (existing) {
        return { ok: false, error: 'SESSION_ACTIVE', message: 'Another session is active for today.' };
    }

    try {
        await redis.set(key, sid, 'EX', 48 * 3600);
    } catch (e) {
        return { ok: false, error: 'REDIS_UNAVAILABLE' };
    }
    return { ok: true, claimed: true, resume: false, istYmd };
}

export async function getDailyRankStatus(userId, mode, category) {
    const m = normalizeMode(mode);
    const cat = m === 'gk' ? 'gk' : normalizeCategory(category);
    const istYmd = getIstYmd();
    const uid = String(userId);

    const redis = getRedisClient('critical');
    let canPlay = true;
    let resume = false;
    let sessionToken = null;

    if (redis) {
        try {
            const slot = await redis.get(slotRedisKey(uid, m, cat, istYmd));
            if (slot === 'done') {
                canPlay = false;
            } else if (slot && slot !== 'done') {
                resume = true;
                sessionToken = slot;
            }
        } catch (_) { /* ignore */ }
    }

    let myRank = null;
    let myPoints = 0;
    let totalPlayers = 0;
    if (redis) {
        const zkey = rankZsetKey(m, cat, istYmd);
        try {
            const [score, revRank, count] = await Promise.all([
                redis.zscore(zkey, uid),
                redis.zrevrank(zkey, uid),
                redis.zcard(zkey),
            ]);
            myPoints = score != null ? Number(score) : 0;
            myRank = revRank != null ? revRank + 1 : null;
            totalPlayers = count || 0;
        } catch (_) { /* ignore */ }
    }

    return {
        istYmd,
        mode: m,
        category: cat,
        categoryLabel: CATEGORY_LABELS[cat] || cat.toUpperCase(),
        canPlay,
        resume,
        sessionToken,
        myRank,
        myPoints,
        totalPlayers,
        resetsInMs: msUntilIstMidnight(),
        rankFinalizesAtMidnightIst: true,
    };
}

async function enrichLeaderboardRows(userIds, mode, category, istYmd, redis) {
    if (!userIds.length) return [];
    const users = await User.find({ _id: { $in: userIds } })
        .select('name photoUrl userId')
        .lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const rows = [];
    for (let i = 0; i < userIds.length; i += 1) {
        const uid = userIds[i];
        const u = uMap.get(uid);
        let meta = {};
        if (redis) {
            try {
                meta = await redis.hgetall(`kbc:dailyrank:meta:${mode}:${category}:${istYmd}:${uid}`);
            } catch (_) { /* ignore */ }
        }
        rows.push({
            rank: i + 1,
            pointsWon: meta.pointsWon ? Number(meta.pointsWon) : null,
            questionReached: meta.questionReached ? Number(meta.questionReached) : null,
            user: u
                ? { _id: u._id, name: u.name, photoUrl: u.photoUrl, userId: u.userId }
                : null,
        });
    }
    return rows;
}

export async function getLiveLeaderboard(mode, category, { limit = 30, viewerId } = {}) {
    const m = normalizeMode(mode);
    const cat = m === 'gk' ? 'gk' : normalizeCategory(category);
    const istYmd = getIstYmd();
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));

    const redis = getRedisClient('critical');
    if (!redis) {
        return { istYmd, mode: m, category: cat, entries: [], myRank: null, live: false };
    }

    const zkey = rankZsetKey(m, cat, istYmd);
    let ids = [];
    let myRank = null;
    try {
        ids = await redis.zrevrange(zkey, 0, lim - 1);
        if (viewerId) {
            const rr = await redis.zrevrank(zkey, String(viewerId));
            myRank = rr != null ? rr + 1 : null;
        }
    } catch (e) {
        console.warn('[kbcDailyCa] leaderboard', e?.message);
    }

    const entries = await enrichLeaderboardRows(ids, m, cat, istYmd, redis);
    for (let i = 0; i < entries.length; i += 1) {
        if (entries[i].pointsWon == null && redis) {
            try {
                const sc = await redis.zscore(zkey, ids[i]);
                entries[i].pointsWon = sc != null ? Number(sc) : 0;
            } catch (_) {
                entries[i].pointsWon = 0;
            }
        }
    }

    return {
        istYmd,
        mode: m,
        category: cat,
        categoryLabel: CATEGORY_LABELS[cat] || cat.toUpperCase(),
        entries,
        myRank,
        live: true,
        resetsInMs: msUntilIstMidnight(),
    };
}

export async function getYesterdayWinners(mode, category, { limit = 20 } = {}) {
    const m = normalizeMode(mode);
    const cat = m === 'gk' ? 'gk' : normalizeCategory(category);
    const ymd = getYesterdayIstYmd();
    const lim = Math.min(50, Math.max(1, Number(limit) || 20));

    const rows = await KbcDailyRank.find({ istYmd: ymd, mode: m, category: cat })
        .sort({ rank: 1 })
        .limit(lim)
        .populate('userId', 'name photoUrl userId')
        .lean();

    return {
        istYmd: ymd,
        mode: m,
        category: cat,
        categoryLabel: CATEGORY_LABELS[cat] || cat.toUpperCase(),
        winners: rows.map((r) => ({
            rank: r.rank,
            pointsWon: r.pointsWon,
            questionReached: r.questionReached,
            user: r.userId
                ? {
                      _id: r.userId._id,
                      name: r.userId.name,
                      photoUrl: r.userId.photoUrl,
                      userId: r.userId.userId,
                  }
                : null,
        })),
        finalized: rows.length > 0,
    };
}

/**
 * Snapshot Redis leaderboard into Mongo (run at IST midnight).
 */
export async function finalizeDailyRanksForYmd(istYmd) {
    const redis = getRedisClient('critical');
    if (!redis) return { finalized: 0 };

    const modes = ['ca', 'gk'];
    const categories = ['upsc', 'ssc', 'banking', 'railway', 'neet', 'jee', 'defence', 'gk', 'others'];
    let total = 0;

    for (const mode of modes) {
        const cats = mode === 'gk' ? ['gk'] : categories;
        for (const category of cats) {
            const zkey = rankZsetKey(mode, category, istYmd);
            let ids = [];
            try {
                ids = await redis.zrevrange(zkey, 0, 99);
            } catch (_) {
                continue;
            }
            if (!ids.length) continue;

            const bulk = [];
            for (let i = 0; i < ids.length; i += 1) {
                const uid = ids[i];
                if (!mongoose.isValidObjectId(uid)) continue;
                let score = 0;
                let qr = 15;
                try {
                    const sc = await redis.zscore(zkey, uid);
                    score = sc != null ? Number(sc) : 0;
                    const meta = await redis.hgetall(`kbc:dailyrank:meta:${mode}:${category}:${istYmd}:${uid}`);
                    if (meta?.questionReached) qr = Number(meta.questionReached) || 15;
                } catch (_) { /* ignore */ }

                bulk.push({
                    updateOne: {
                        filter: { istYmd, mode, category, userId: new mongoose.Types.ObjectId(uid) },
                        update: {
                            $set: {
                                rank: i + 1,
                                pointsWon: score,
                                questionReached: qr,
                            },
                        },
                        upsert: true,
                    },
                });
            }

            if (bulk.length) {
                try {
                    await KbcDailyRank.bulkWrite(bulk, { ordered: false });
                    total += bulk.length;
                } catch (e) {
                    console.warn('[kbcDailyCa] finalize bulk', mode, category, e?.message);
                }
            }
        }
    }

    return { finalized: total, istYmd };
}

export async function sendDailyCaResetNotifications() {
    const users = await User.find({
        isBanned: false,
        accountDeletedAt: null,
        fcmToken: { $exists: true, $nin: [null, ''] },
        $nor: [
            { 'notificationPrefs.pushAll': false },
            { 'notificationPrefs.marketing': false },
        ],
    })
        .select('_id fcmToken fcmTokens name')
        .limit(5000)
        .lean();

    const { sendPushToUser } = await import('./pushNotification.js');
    let sent = 0;
    for (const u of users) {
        try {
            await sendPushToUser(u, {
                title: '📰 Daily Current Affairs is LIVE',
                body: 'New CA & GK quiz for your exam — climb today\'s 24h rank before midnight IST!',
                link: '/kbc-exam',
                type: 'kbc_daily_ca_reset',
            });
            sent += 1;
        } catch (e) {
            console.warn('[kbcDailyCa] push', u._id, e?.message);
        }
    }
    return { sent, candidates: users.length };
}
