/**
 * AILearningEngine — feed MCQ outcomes → subject affinity + lightweight feed difficulty bias (Redis).
 * Wrong answers nudge content toward easier material; correct answers strengthen topic stats.
 */
import { getRedisClient } from "../config/redis.js";
import StudentBehaviorProfile from "../models/studentProgressModel.js";

const BIAS_KEY_PREFIX = "aipc:learn:user:";
const BIAS_TTL_SEC = 86400 * 60; // ~60 days

/**
 * @param {object} opts
 * @param {string} opts.userId — Mongo user _id string (matches StudentBehaviorProfile.studentId)
 * @param {string} [opts.subjectKey] — category / exam tag for topic affinity
 * @param {boolean} opts.isCorrect
 * @param {number} [opts.postDifficulty] — 1–5 from post (informational for future rankers)
 */
/**
 * Student spent meaningful time on an MCQ explanation card (≥5s) — boosts topic affinity in Redis.
 */
export async function recordDeepLearningEngagement({ userId, subjectKey }) {
    const topic = String(subjectKey || "General").trim().slice(0, 120) || "General";
    const redis = getRedisClient("high_frequency");
    try {
        const key = `${BIAS_KEY_PREFIX}${userId}:deep_learning`;
        await redis.hincrby(key, topic, 1);
        await redis.expire(key, BIAS_TTL_SEC);
    } catch {
        /* best-effort */
    }
}

export async function recordPollOutcome({ userId, subjectKey, isCorrect, postDifficulty: _postDifficulty }) {
    const topic = String(subjectKey || "General").trim().slice(0, 120) || "General";

    const redis = getRedisClient("high_frequency");
    const biasKey = `${BIAS_KEY_PREFIX}${userId}:feed_bias`;
    try {
        const delta = isCorrect ? 3 : -5;
        await redis.incrby(biasKey, delta);
        await redis.expire(biasKey, BIAS_TTL_SEC);
    } catch {
        /* best-effort */
    }

    const doc = await StudentBehaviorProfile.findOne({ studentId: userId });
    if (!doc?.stats?.topicPerformance) return;

    if (!doc.stats.topicPerformance.has(topic)) {
        doc.stats.topicPerformance.set(topic, {
            total: 0,
            correct: 0,
            avgSpeed: 0,
            lastAttempt: new Date(),
            status: "AVERAGE",
        });
    }
    const tp = doc.stats.topicPerformance.get(topic);
    tp.total = (tp.total || 0) + 1;
    if (isCorrect) tp.correct = (tp.correct || 0) + 1;
    tp.lastAttempt = new Date();
    if (typeof doc.updateTopicStatus === "function") doc.updateTopicStatus(topic);
    doc.lastActive = new Date();
    await doc.save();
}
