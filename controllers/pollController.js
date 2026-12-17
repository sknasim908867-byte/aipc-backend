/**
 * Smart MCQ poll — Mongo vote persistence, Redis hot counts, Socket.io fan-out.
 */
import mongoose from "mongoose";
import Post from "../models/Post.js";
import { getRedisClient } from "../config/redis.js";
import { recordPollOutcome } from "../services/AILearningEngine.js";
import { emitPollUpdate } from "../socket/pollSocket.js";
import { publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";

const POLL_VOTES_PREFIX = "aipc:poll:votes:";
const POLL_VOTED_PREFIX = "aipc:poll:voted:";
const POLL_VOTER_LOG_PREFIX = "aipc:poll:voterlog:";
const POLL_TTL_SEC = 60 * 60 * 24 * 30;
const POLL_VOTER_LOG_MAX = 40;

function parseCounts(hash) {
    const counts = [0, 0, 0, 0];
    let total = 0;
    for (let i = 0; i < 4; i++) {
        const raw = hash?.[String(i)] ?? hash?.[i];
        const n = Math.max(0, parseInt(raw, 10) || 0);
        counts[i] = n;
        total += n;
    }
    return { counts, total };
}

function toPercentages(counts, total) {
    if (total <= 0) return counts.map(() => 0);
    return counts.map((c) => Math.round((c / total) * 1000) / 10);
}

async function loadPollVoters(redis, postId, limit = 30) {
    const key = `${POLL_VOTER_LOG_PREFIX}${postId}`;
    try {
        const raw = await redis.lrange(key, 0, limit - 1);
        const out = [];
        for (const line of raw) {
            try {
                const row = JSON.parse(line);
                if (row && row.userId) out.push(row);
            } catch {
                /* skip */
            }
        }
        return out;
    } catch {
        return [];
    }
}

async function appendPollVoterLog(redis, postId, voter) {
    const key = `${POLL_VOTER_LOG_PREFIX}${postId}`;
    try {
        await redis.lpush(key, JSON.stringify(voter));
        await redis.ltrim(key, 0, POLL_VOTER_LOG_MAX - 1);
        await redis.expire(key, POLL_TTL_SEC);
    } catch (err) {
        console.warn("[poll] voter log:", err?.message || err);
    }
}

async function seedRedisFromMongo(redis, postId) {
    const post = await Post.findById(postId).select("mcq.votes").lean();
    const v = post?.mcq?.votes;
    const hashKey = `${POLL_VOTES_PREFIX}${postId}`;
    for (let i = 0; i < 4; i++) {
        const n = Math.max(0, Number(Array.isArray(v) ? v[i] : 0) || 0);
        await redis.hset(hashKey, String(i), String(n));
    }
    await redis.expire(hashKey, POLL_TTL_SEC);
}

/**
 * GET /api/polls/stats/:postId — public aggregate stats (for cold load / guests).
 */
export const getPollStats = async (req, res) => {
    try {
        const { postId } = req.params;
        if (!mongoose.isValidObjectId(postId)) {
            return res.status(400).json({ success: false, message: "Invalid post" });
        }

        const redis = getRedisClient("high_frequency");
        const hashKey = `${POLL_VOTES_PREFIX}${postId}`;
        let hash = {};
        try {
            hash = (await redis.hgetall(hashKey)) || {};
        } catch {
            hash = {};
        }

        let { counts, total } = parseCounts(hash);

        if (total === 0) {
            const post = await Post.findById(postId).select("mcq.votes").lean();
            const v = post?.mcq?.votes;
            if (Array.isArray(v)) {
                for (let i = 0; i < 4; i++) counts[i] = Math.max(0, Number(v[i]) || 0);
                total = counts.reduce((a, b) => a + b, 0);
            }
        }

        const percentages = toPercentages(counts, total);
        const post = await Post.findById(postId).select("mcq.correctIndex").lean();
        const correctIndex =
            typeof post?.mcq?.correctIndex === "number" && post.mcq.correctIndex >= 0 && post.mcq.correctIndex < 4
                ? post.mcq.correctIndex
                : 0;

        const voters = await loadPollVoters(redis, postId, 30);

        let myVoteIndex = null;
        let alreadyVoted = false;
        const userId = req.user?._id?.toString?.() || req.user?.id?.toString?.();
        if (userId) {
            try {
                const picked = await redis.get(`${POLL_VOTED_PREFIX}${postId}:${userId}`);
                if (picked != null && picked !== "") {
                    alreadyVoted = true;
                    const idx = parseInt(picked, 10);
                    if (!Number.isNaN(idx) && idx >= 0 && idx <= 3) myVoteIndex = idx;
                }
            } catch {
                /* ignore */
            }
        }

        return res.json({
            success: true,
            counts,
            totalVotes: total,
            percentages,
            correctIndex,
            voters,
            myVoteIndex,
            alreadyVoted,
        });
    } catch (e) {
        console.error("[poll] getPollStats", e);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};

/**
 * POST /api/polls/vote — auth required; idempotent per user via Redis SET NX.
 */
export const votePoll = async (req, res) => {
    try {
        const userId = req.user._id.toString();
        const { postId, optionIndex } = req.body;
        const idx = parseInt(optionIndex, 10);

        if (!mongoose.isValidObjectId(postId)) {
            return res.status(400).json({ success: false, message: "Invalid post" });
        }
        if (Number.isNaN(idx) || idx < 0 || idx > 3) {
            return res.status(400).json({ success: false, message: "Invalid option" });
        }

        const post = await Post.findById(postId)
            .select("mcq type isDeleted categoryTag targetExams difficultyLevel")
            .lean();

        if (!post || post.isDeleted) {
            return res.status(404).json({ success: false, message: "Post not found" });
        }
        const opts = post.mcq?.options;
        if (!post.mcq || !Array.isArray(opts) || opts.length < 2) {
            return res.status(400).json({ success: false, message: "Not a poll post" });
        }

        const correctIndex =
            typeof post.mcq.correctIndex === "number" && post.mcq.correctIndex >= 0 && post.mcq.correctIndex < 4
                ? post.mcq.correctIndex
                : 0;
        const isCorrect = idx === correctIndex;

        const redis = getRedisClient("high_frequency");
        const votedKey = `${POLL_VOTED_PREFIX}${postId}:${userId}`;
        const hashKey = `${POLL_VOTES_PREFIX}${postId}`;

        let nx;
        try {
            nx = await redis.set(votedKey, String(idx), "EX", POLL_TTL_SEC, "NX");
        } catch (err) {
            console.warn("[poll] redis voted SET failed:", err.message);
            return res.status(503).json({ success: false, message: "Vote service unavailable" });
        }

        if (nx !== "OK") {
            return res.status(409).json({
                success: false,
                alreadyVoted: true,
                message: "Already voted on this poll",
            });
        }

        try {
            let cur = {};
            try {
                cur = (await redis.hgetall(hashKey)) || {};
            } catch {
                cur = {};
            }
            if (Object.keys(cur).length === 0) await seedRedisFromMongo(redis, postId);
            await redis.hincrby(hashKey, String(idx), 1);
            await redis.expire(hashKey, POLL_TTL_SEC);
        } catch (err) {
            try {
                await redis.del(votedKey);
            } catch {
                /* ignore */
            }
            console.error("[poll] redis vote failed:", err.message);
            return res.status(503).json({ success: false, message: "Vote storage failed" });
        }

        try {
            const fresh = await Post.findById(postId).select("mcq.votes");
            const v = [...(fresh?.mcq?.votes || [])];
            while (v.length < 4) v.push(0);
            v[idx] = (Number(v[idx]) || 0) + 1;
            await Post.updateOne({ _id: postId }, { $set: { "mcq.votes": v } });
        } catch (mongoErr) {
            console.error("[poll] mongo update failed:", mongoErr.message);
        }

        const subjectKey = post.categoryTag || (Array.isArray(post.targetExams) && post.targetExams[0]) || "General";
        recordPollOutcome({
            userId,
            subjectKey,
            isCorrect,
            postDifficulty: post.difficultyLevel,
        }).catch((e) => console.warn("[AILearningEngine]", e.message));

        let hash = {};
        try {
            hash = (await redis.hgetall(hashKey)) || {};
        } catch {
            hash = {};
        }
        const { counts, total } = parseCounts(hash);
        const percentages = toPercentages(counts, total);

        await appendPollVoterLog(redis, postId, {
            userId,
            optionIndex: idx,
            name: String(req.user?.name || "Student").trim().slice(0, 80) || "Student",
            photoUrl: publicUserPhotoUrl(req.user?.photoUrl) || "",
            at: Date.now(),
        });

        const voters = await loadPollVoters(redis, postId, 30);

        const payload = { postId, counts, totalVotes: total, percentages, correctIndex, voters };
        emitPollUpdate(postId, payload);

        return res.json({
            success: true,
            isCorrect,
            correctIndex,
            counts,
            totalVotes: total,
            percentages,
            voters,
            myVoteIndex: idx,
        });
    } catch (e) {
        console.error("[poll] votePoll", e);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};
