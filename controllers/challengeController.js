/**
 * ======================================================================================
 * ⚔️ CHALLENGE CONTROLLER (v1.0 — Share & Compete Engine)
 * ======================================================================================
 * Handles: create challenge, join, leaderboard, public view, feed sharing,
 *          prize distribution (BullMQ), result sharing to feed.
 * Optimized for 50K+ users on 1GB VPS — Redis-cached leaderboard, lean queries.
 * ======================================================================================
 */

import mongoose from "mongoose";
import crypto from "crypto";
import Challenge from "../models/Challenge.js";
import Result from "../models/resultModel.js";
import Post from "../models/Post.js";
import User from "../models/userModel.js";
import QuestionBank from "../models/QuestionBank.js";
import Question from "../models/Question.js";
import SocialNotification from "../models/SocialNotification.js";
import redis from "../config/redis.js";
import { createBullMQConnection } from "../config/redis.js";
import { Queue } from "bullmq";
import { sendMulticastPush } from "../services/pushNotification.js";
import {
    pushEngagementToUserIds,
    challengeCreatedPayload,
    friendJoinedChallengePayload,
} from "../services/engagementPushService.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";

// ── BullMQ queue for challenge expiry / prize distribution ─────────────────
// Uses a dedicated connection with enableOfflineQueue:true so BullMQ's
// internal INFO/version-check call is buffered rather than rejected.
let challengeQueue = null;
try {
    const bullConn = createBullMQConnection();
    if (bullConn) {
        // Rate-limit error logs: print once, then suppress for 60 s to avoid spam
        let _bullErrLastLogged = 0;
        bullConn.on("error", (err) => {
            const now = Date.now();
            if (now - _bullErrLastLogged > 60_000) {
                _bullErrLastLogged = now;
                console.warn("⚠️ [CHALLENGE-BULL] Redis connection error (will retry silently):", err.message);
            }
        });

        challengeQueue = new Queue("challenge-expiry", { connection: bullConn });
    }
} catch (e) {
    console.warn("⚠️ [CHALLENGE] BullMQ queue init failed (Redis may be down):", e.message);
}

const MAX_PARTICIPANTS = 10_000; // configurable cap per challenge
const LB_TTL = 180; // Redis leaderboard cache TTL in seconds (was 60; fewer refresh GETs during traffic)
const lbCacheKey = (challengeId) => `challenge:lb:v4:${challengeId}`;
const FOLLOWING_CACHE_MS = 60_000;
const _followingCache = new Map(); // userId → { set, at }

async function invalidateLeaderboardCache(challengeId) {
    const id = String(challengeId);
    await redis.del(
        `challenge:lb:${id}`,
        `challenge:lb:v2:${id}`,
        lbCacheKey(id),
    ).catch(() => {});
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Mobile/web send duration as "7d", "14d", etc. Legacy clients may send minutes as a number.
 * durationDays is an explicit day count. Always returns a finite integer in [1, 30].
 */
function normalizeChallengeDurationDays(durationDays, duration) {
    if (durationDays != null && durationDays !== "") {
        const d = Number(durationDays);
        if (Number.isFinite(d) && d > 0) return Math.min(30, Math.max(1, Math.round(d)));
    }
    if (duration == null || duration === "") return 7;
    if (typeof duration === "string") {
        const m = String(duration).trim().match(/^(\d+)\s*d$/i);
        if (m) {
            const d = parseInt(m[1], 10);
            if (Number.isFinite(d) && d > 0) return Math.min(30, Math.max(1, d));
        }
    }
    const asNum = Number(duration);
    if (Number.isFinite(asNum) && asNum > 0) {
        return Math.min(30, Math.max(1, Math.ceil(asNum / (60 * 24))));
    }
    return 7;
}

/** Denormalized challenge card fields for feed posts (create + join viral loop). */
function challengeMetaForFeedPost(challenge, { prizePool = 0, prizeUnit = "silver" } = {}) {
    const bm = challenge?.bankMeta || {};
    const cs = challenge?.creatorScore || {};
    const meta = {
        shareToken:       challenge.shareToken,
        title:            challenge.title,
        type:             challenge.type || "free",
        participantCount: challenge.participantCount ?? 0,
        expiresAt:        challenge.expiresAt ?? null,
        questionCount:    Number(bm.questionCount) || 0,
        bankTitle:        String(bm.title || bm.subject || "").trim(),
        creatorCorrect:   Number(cs.correct) || 0,
    };
    if (challenge.type === "paid") {
        meta.prizePool = Number(prizePool ?? challenge.prizePoolTotal) || 0;
        meta.prizeUnit = prizeUnit || (challenge.entryFee?.unit === "gold" ? "gold" : "silver");
    }
    return meta;
}

/**
 * Rank completed participants.
 * Sort order: score↓ → wrongAnswers↑ → timeTaken↑
 * Ties on all three criteria → same rank number.
 */
export function rankParticipants(participants) {
    const list = [...participants];
    list.sort((a, b) => {
        if (b.score !== a.score)               return b.score - a.score;
        if (a.wrongAnswers !== b.wrongAnswers)  return a.wrongAnswers - b.wrongAnswers;
        return a.timeTaken - b.timeTaken;
    });
    let rank = 1;
    list.forEach((p, i) => {
        if (i > 0) {
            const prev = list[i - 1];
            const tied =
                p.score        === prev.score &&
                p.wrongAnswers === prev.wrongAnswers &&
                p.timeTaken    === prev.timeTaken;
            if (!tied) rank = i + 1;
        }
        p.rank = rank;
    });
    return list;
}

function getParticipantCorrectAnswers(participant) {
    return Number(participant?.correctAnswers) || 0;
}

/** Drop soft-deleted accounts from challenge leaderboards (safety net if cleanup lagged). */
async function filterActiveParticipants(participants) {
    const ids = [...new Set(
        (participants || []).map((p) => p.userId).filter(Boolean),
    )];
    if (!ids.length) return [];
    const active = await User.find({ _id: { $in: ids }, accountDeletedAt: null })
        .select("_id")
        .lean();
    const activeSet = new Set(active.map((u) => u._id.toString()));
    return (participants || []).filter((p) => activeSet.has(p.userId?.toString()));
}

/** Completed participants plus creator bench score when they are not yet in participants[]. */
function getCompletedWithCreator(challenge) {
    const completed = (challenge.participants || []).filter(p => p.hasCompleted);
    const creatorId = challenge.creator?.toString();
    if (!creatorId) return completed;
    if (completed.some(p => p.userId?.toString() === creatorId)) return completed;

    const cs = challenge.creatorScore;
    if (!cs) return completed;

    const score = Number(cs.score) || 0;
    const correct = Number(cs.correct) || 0;
    const wrong = Number(cs.wrong) || 0;
    const timeTaken = Number(cs.timeTakenSeconds) || 0;
    if (score === 0 && correct === 0 && wrong === 0 && timeTaken === 0) return completed;

    return [...completed, {
        userId: challenge.creator,
        score,
        correctAnswers: correct,
        wrongAnswers: wrong,
        timeTaken,
        hasCompleted: true,
    }];
}

/** Persist creator's existing exam attempt as a completed participant row. */
async function enrollCreatorAsParticipant(challengeId, userId, resultId, creatorScore) {
    const exists = await Challenge.exists({
        _id: challengeId,
        "participants.userId": userId,
    });
    if (exists) return;

    let participant = null;

    if (resultId && mongoose.isValidObjectId(String(resultId))) {
        const examResult = await Result.findById(resultId)
            .select("studentId score stats timeTakenSeconds submittedAt")
            .lean();
        if (examResult && String(examResult.studentId) === String(userId)) {
            participant = {
                userId,
                resultId: examResult._id,
                score: Number(examResult.score) || 0,
                correctAnswers: Number(examResult.stats?.correct) || 0,
                wrongAnswers: Number(examResult.stats?.wrong) || 0,
                timeTaken: Number(examResult.timeTakenSeconds) || 0,
                hasCompleted: true,
                completedAt: examResult.submittedAt || new Date(),
                joinedAt: new Date(),
            };
        }
    }

    if (!participant && creatorScore) {
        const score = Number(creatorScore.score) || 0;
        const correct = Number(creatorScore.correct) || 0;
        const wrong = Number(creatorScore.wrong) || 0;
        const timeTaken = Number(creatorScore.timeTakenSeconds) || 0;
        if (score > 0 || correct > 0 || wrong > 0 || timeTaken > 0) {
            participant = {
                userId,
                resultId:
                    resultId && mongoose.isValidObjectId(String(resultId))
                        ? resultId
                        : null,
                score,
                correctAnswers: correct,
                wrongAnswers: wrong,
                timeTaken,
                hasCompleted: true,
                completedAt: new Date(),
                joinedAt: new Date(),
            };
        }
    }

    if (!participant) return;

    await Challenge.findByIdAndUpdate(challengeId, {
        $push: { participants: participant },
        $inc: { participantCount: 1 },
    });
    await invalidateLeaderboardCache(challengeId);
}

function mapLeaderboardRow(p, userMap, challenge, followingSet = null) {
    const correct = getParticipantCorrectAnswers(p);
    const uid = p.userId?.toString();
    const meta = challenge?.creatorMeta;
    const isCreator = uid && uid === challenge?.creator?.toString();
    return {
        rank:           p.rank,
        userId:         p.userId,
        name:           userMap[uid]?.name || (isCreator ? meta?.name : null) || "Student",
        photoUrl:       resolveUserPhotoUrl(
            userMap[uid]?.photoUrl || (isCreator ? meta?.photoUrl : null) || null,
        ),
        score:          p.score,
        correct,
        correctAnswers: correct,
        wrongAnswers:   p.wrongAnswers,
        wrong:          p.wrongAnswers,
        timeTaken:      p.timeTaken,
        isCreator:      !!isCreator,
        isFollowing:    followingSet ? followingSet.has(uid) : false,
    };
}

async function getViewerFollowingSet(userId) {
    if (!userId) return new Set();
    const key = String(userId);
    const now = Date.now();
    const hit = _followingCache.get(key);
    if (hit && now - hit.at < FOLLOWING_CACHE_MS) return hit.set;
    const viewer = await User.findById(userId).select("following").lean();
    const set = new Set((viewer?.following || []).map(id => id.toString()));
    _followingCache.set(key, { set, at: now });
    if (_followingCache.size > 500) {
        const oldest = _followingCache.keys().next().value;
        if (oldest) _followingCache.delete(oldest);
    }
    return set;
}

function applyFollowingToLeaderboard(rows, followingSet) {
    if (!Array.isArray(rows) || !followingSet) return rows;
    return rows.map(row => ({
        ...row,
        isFollowing: followingSet.has(String(row.userId)),
    }));
}

async function buildUserMapForChallenge(userIds, challenge) {
    const ids = [...new Set(userIds.map(id => String(id)).filter(Boolean))];
    const creatorId = challenge?.creator?.toString();
    if (creatorId && !ids.includes(creatorId)) ids.push(creatorId);

    const users = ids.length
        ? await User.find({ _id: { $in: ids }, accountDeletedAt: null }).select("name photoUrl").lean()
        : [];
    const userMap = Object.fromEntries(users.map(u => [u._id.toString(), u]));

    if (creatorId && challenge?.creatorMeta && userMap[creatorId]) {
        userMap[creatorId] = {
            name:     userMap[creatorId]?.name || challenge.creatorMeta.name || "Student",
            photoUrl: resolveUserPhotoUrl(
                userMap[creatorId]?.photoUrl || challenge.creatorMeta.photoUrl || null,
            ),
        };
    } else if (creatorId && challenge?.creatorMeta && !userMap[creatorId]) {
        // Creator deleted their account — omit from leaderboard name map
        delete userMap[creatorId];
    }
    return userMap;
}

async function sendChallengeNotif({ recipients, sender, type, challengeId, shareToken, message }) {
    if (!recipients?.length) return;
    const docs = recipients.map(recipientId => ({
        recipient: recipientId,
        sender,
        type,
        challengeId,
        message,
        link: `/challenge/c/${shareToken}`,
        isRead: false
    }));
    await SocialNotification.insertMany(docs, { ordered: false }).catch(() => {});
}

// ── 1. CREATE CHALLENGE ───────────────────────────────────────────────────────

/**
 * POST /api/v1/challenges
 * Creates a new challenge from a bank. Optionally posts to feed.
 */
export const createChallenge = async (req, res) => {
    let silverDeducted = false; // B-1: track deduction so catch can refund on failure
    let userId;
    try {
        userId = req.user._id;
        const {
            resultId,
            title,
            description,
            type = "free",
            visibility,
            duration,
            durationDays,
            entryFee,
            prize,
            prizeDistribution,
            postToFeed = true,
            publishDate: rawPublishDate,
            creatorScore   // optional: { score, percentage, correct, wrong, timeTakenSeconds }
        } = req.body;

        let bankId = req.body.bankId;

        // Auto-resolve bankId from resultId if not explicitly provided
        if (!bankId && resultId) {
            const resultDoc = await Result.findById(resultId).select("bankId").lean();
            if (resultDoc?.bankId) bankId = String(resultDoc.bankId);
        }

        const finalDurationDays = normalizeChallengeDurationDays(durationDays, duration);

        // Normalize prize: prizeDistribution, prize[] (legacy), or prize.distribution (web/mobile)
        let finalPrizeDistribution = prizeDistribution;
        if (!finalPrizeDistribution?.length && prize) {
            if (Array.isArray(prize)) finalPrizeDistribution = prize;
            else if (Array.isArray(prize.distribution)) finalPrizeDistribution = prize.distribution;
        }

        if (!bankId || !title?.trim()) {
            return res.status(400).json({ success: false, message: "bankId and title are required. Pass bankId or resultId so we can resolve the bank." });
        }

        // ── STEP D: Daily creation limit — count only, NO deduction yet ─────
        // Deduction is deferred until after ALL other validations pass so that
        // a bad bank/prize config never silently drains the creator's wallet.
        const midnightUTC = new Date();
        midnightUTC.setUTCHours(0, 0, 0, 0);
        const todayCount = await Challenge.countDocuments({
            creator: userId,
            createdAt: { $gte: midnightUTC }
        });
        // Fast balance pre-check so we can 402 early without doing all DB work
        if (todayCount >= 2) {
            const balanceCheck = await User.findById(userId).select("silverBalance").lean();
            if (!balanceCheck || balanceCheck.silverBalance < 5) {
                return res.status(402).json({
                    success: false,
                    message: "You need at least 5 Silver Coins to create more than 2 challenges per day. Earn more coins and try again!"
                });
            }
        }

        // ── publishDate: must be between now and 7 days from now ─────────────
        const maxPublishDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        let finalPublishDate = null;
        if (rawPublishDate) {
            finalPublishDate = new Date(rawPublishDate);
            if (isNaN(finalPublishDate.getTime())) {
                return res.status(400).json({ success: false, message: "Invalid publishDate format." });
            }
            if (finalPublishDate < new Date()) {
                return res.status(400).json({ success: false, message: "publishDate cannot be in the past." });
            }
            if (finalPublishDate > maxPublishDate) {
                return res.status(400).json({ success: false, message: "publishDate cannot be more than 7 days from now (7-Day Reverse Clock rule)." });
            }
        }

        // Validate bank exists
        const bank = await QuestionBank.findById(bankId)
            .select("title subject thumbnailUrl isPublished config")
            .lean();
        if (!bank) return res.status(404).json({ success: false, message: "Question bank not found." });
        if (!bank.isPublished) {
            return res.status(400).json({ success: false, message: "Bank must be published before creating a challenge." });
        }
        if (bank.config?.isOnboardingDiagnostic === true) {
            return res.status(400).json({
                success: false,
                message: "Welcome test question banks cannot be used for challenges.",
            });
        }

        // Optional: same ordered paper as an existing result (creator's attempt)
        let paperQuestionIds = [];
        const resultIdForPaper = req.body.resultId;
        if (resultIdForPaper && mongoose.isValidObjectId(String(resultIdForPaper).trim())) {
            const rid = String(resultIdForPaper).trim();
            const resDoc = await Result.findById(rid).select("answers bankId isHeavyDataOnCloud").lean();
            if (
                resDoc
                && String(resDoc.bankId) === String(bankId)
                && !resDoc.isHeavyDataOnCloud
                && Array.isArray(resDoc.answers)
                && resDoc.answers.length
            ) {
                paperQuestionIds = resDoc.answers
                    .map((a) => a.questionId)
                    .filter(Boolean)
                    .filter((id) => mongoose.isValidObjectId(String(id)))
                    .map((id) => new mongoose.Types.ObjectId(String(id)));
            }
        }

        const configuredQCount = Number(bank.config?.totalQuestions) || 0;
        const bankMetaQuestionCount =
            paperQuestionIds.length > 0 ? paperQuestionIds.length : configuredQCount;

        // Validate paid challenge fields
        if (type === "paid") {
            if (!entryFee?.amount || entryFee.amount <= 0) {
                return res.status(400).json({ success: false, message: "Entry fee is required for paid challenges." });
            }
            if (!finalPrizeDistribution?.length) {
                return res.status(400).json({ success: false, message: "Prize distribution is required for paid challenges." });
            }
            // CRIT-02 FIX: Prize Solvency Check.
            // Total promised prizes can never exceed the maximum possible prize pool
            // (entry fee × hard participant cap). Prevents the platform from being
            // liable for prizes it can never collect from entrants.
            const totalPrizePromised = finalPrizeDistribution.reduce(
                (sum, p) => sum + (Number(p.amount) || 0), 0
            );
            const maxPossiblePool = Number(entryFee.amount) * MAX_PARTICIPANTS;
            if (totalPrizePromised > maxPossiblePool) {
                return res.status(400).json({
                    success: false,
                    message: `Prize solvency violation: total prize distribution (${totalPrizePromised}) exceeds maximum possible prize pool (${maxPossiblePool}). Reduce prize amounts or entry fee.`
                });
            }
        }

        // Fetch creator for meta
        const creator = await User.findById(userId)
            .select("name photoUrl silverBalance goldBalance followers")
            .lean();

        // Count creator's historical free challenges
        const freeChallengeCount = await Challenge.countDocuments({
            creator: userId,
            type: "free"
        });

        // Total giveaway by creator
        const paidChallenges = await Challenge.find({ creator: userId, type: "paid" })
            .limit(100)
            .select("prizePoolTotal")
            .lean();
        const totalGiveaway = paidChallenges.reduce((sum, c) => sum + (c.prizePoolTotal || 0), 0);

        const expiresAt = new Date(Date.now() + finalDurationDays * 24 * 60 * 60 * 1000);

        const entryFeeForDb =
            type === "paid"
                ? {
                    amount: Number(entryFee?.amount) || 0,
                    unit:
                        String(entryFee?.unit || entryFee?.currency || "silver").toLowerCase() === "gold"
                            ? "gold"
                            : "silver"
                }
                : { amount: 0, unit: "silver" };

        // ── STEP D: Atomic silver deduction — all validations passed ──────────
        // We only reach here if bank, publishDate, and prize solvency are all valid.
        // The deduction is atomic: if Challenge.create() later throws, the catch
        // block refunds the 5 Silver so the wallet is always consistent.
        if (todayCount >= 2) {
            const deducted = await User.findOneAndUpdate(
                { _id: userId, silverBalance: { $gte: 5 } },
                {
                    $inc: { silverBalance: -5 },
                    $push: {
                        transactions: {
                            type: "debit",
                            amount: 5,
                            unit: "Silver",
                            description: `Challenge creation fee (challenge #${todayCount + 1} today)`
                        }
                    }
                },
                { new: false }
            );
            // Re-check in case balance changed between pre-check and now (race condition)
            if (!deducted) {
                return res.status(402).json({
                    success: false,
                    message: "Insufficient Silver Coins. Balance changed — please try again."
                });
            }
            silverDeducted = true;
            const remainingAfterChallengeFee = Math.max(0, (Number(deducted.silverBalance) || 0) - 5);
            console.log(`[GLOBAL-SILVER-AUDIT] Context: CHALLENGE_CREATE | User: ${userId} | Deducted: 5 | Remaining: ${remainingAfterChallengeFee}`);
        }

        const challenge = await Challenge.create({
            creator: userId,
            bankId,
            title: title.trim(),
            description: description?.trim() || "",
            type,
            entryFee: entryFeeForDb,
            prizeDistribution: type === "paid" ? finalPrizeDistribution : [],
            expiresAt,
            publishDate: finalPublishDate || expiresAt,
            creatorMeta: {
                name:           creator.name || "",
                photoUrl:       creator.photoUrl || "",
                totalGiveaway,
                freeChallenges: freeChallengeCount
            },
            bankMeta: {
                title:         bank.title || "",
                questionCount: bankMetaQuestionCount,
                subject:       bank.subject || "",
                thumbnailUrl:  bank.thumbnailUrl || ""
            },
            ...(paperQuestionIds.length ? { paperQuestionIds } : {}),
            ...(creatorScore && {
                creatorScore: {
                    score:            Number(creatorScore.score) || 0,
                    percentage:       Number(creatorScore.percentage) || 0,
                    correct:          Number(creatorScore.correct) || 0,
                    wrong:            Number(creatorScore.wrong) || 0,
                    timeTakenSeconds: Number(creatorScore.timeTakenSeconds) || 0
                }
            })
        });

        // Creator already took the exam — add them to the leaderboard participants list
        await enrollCreatorAsParticipant(
            challenge._id,
            userId,
            resultIdForPaper || resultId,
            creatorScore
        );

        // Post to feed
        let feedPost = null;
        if (postToFeed) {
            feedPost = await Post.create({
                author: userId,
                text: description?.trim() || `I created a new challenge: ${title}`,
                type: "challenge",
                visibility: "public",
                challengeId: challenge._id,
                challengeMeta: challengeMetaForFeedPost(challenge, {
                    prizePool: type === "paid" ? (finalPrizeDistribution?.reduce((s, p) => s + p.amount, 0) || 0) : 0,
                    prizeUnit: entryFeeForDb.unit || "silver",
                }),
            });
            await Challenge.findByIdAndUpdate(challenge._id, { feedPostId: feedPost._id });
        }

        // Schedule payout job at publishDate (7-Day Reverse Clock).
        // The challenge closes at expiresAt; prizes are distributed at publishDate.
        if (challengeQueue) {
            const jobTriggerDate = challenge.publishDate || expiresAt;
            const delay = jobTriggerDate.getTime() - Date.now();
            if (delay > 0) {
                await challengeQueue.add(
                    "expire",
                    { challengeId: challenge._id.toString() },
                    { delay, jobId: `expire-${challenge._id}` }
                ).catch(e => console.warn("⚠️ [CHALLENGE] Queue job failed:", e.message));
            }
        }

        // Notify followers (people who follow the creator — not creator's following list)
        const followerIds = creator.followers?.slice(0, 500) || [];
        if (followerIds.length > 0) {
            await sendChallengeNotif({
                recipients: followerIds,
                sender: userId,
                type: "challenge_created",
                challengeId: challenge._id,
                shareToken: challenge.shareToken,
                message: `${creator.name} created a new ${type} challenge: ${title}`,
            });
            const creatorForPush = {
                _id: userId,
                name: creator.name,
                photoUrl: resolveUserPhotoUrl(creator.photoUrl),
            };
            pushEngagementToUserIds(
                followerIds,
                challengeCreatedPayload(creatorForPush, challenge),
                { actorId: String(userId) },
            ).catch(() => {});
        }

        return res.status(201).json({
            success: true,
            message: "Challenge created successfully.",
            challenge: {
                _id:         challenge._id,
                shareToken:  challenge.shareToken,
                title:       challenge.title,
                type:        challenge.type,
                expiresAt:   challenge.expiresAt,
                publishDate: challenge.publishDate  // B-3 FIX: frontend needs this to show countdown
            },
            feedPost: feedPost ? { _id: feedPost._id } : null
        });

    } catch (err) {
        console.error("❌ [createChallenge]", err);
        // B-1 FIX: Refund the creation fee if the challenge failed to persist.
        if (silverDeducted) {
            await User.findByIdAndUpdate(userId, {
                $inc: { silverBalance: 5 },
                $push: {
                    transactions: {
                        type: "credit",
                        amount: 5,
                        unit: "Silver",
                        description: "Refund — challenge creation failed (server error)"
                    }
                }
            }).catch(() => {}); // best-effort refund
        }
        return res.status(500).json({ success: false, message: "Server error creating challenge." });
    }
};

// ── 2. GET PUBLIC CHALLENGE (no auth) ─────────────────────────────────────────

/**
 * GET /api/v1/challenges/public/:shareToken
 * Returns challenge details + creator profile + leaderboard preview (top 10).
 * No auth required — used by external share page.
 */
export const getPublicChallenge = async (req, res) => {
    try {
        const { shareToken } = req.params;

        const challenge = await Challenge.findOne({ shareToken })
            .select("-participants.resultId -__v")
            .lean();

        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found or has expired." });
        }

        // Build leaderboard preview (top 10 completed, includes creator bench score)
        const completed = await filterActiveParticipants(getCompletedWithCreator(challenge));
        const ranked = rankParticipants(completed).slice(0, 10);
        const userMap = await buildUserMapForChallenge(ranked.map(p => p.userId), challenge);
        const leaderboard = ranked.map(p => mapLeaderboardRow(p, userMap, challenge));

        return res.json({
            success: true,
            challenge: {
                _id:              challenge._id,
                title:            challenge.title,
                description:      challenge.description,
                type:             challenge.type,
                entryFee:         challenge.entryFee,
                prizeDistribution:challenge.prizeDistribution,
                status:           challenge.status,
                expiresAt:        challenge.expiresAt,
                participantCount: challenge.participantCount,
                bankMeta:         challenge.bankMeta,
                bankId:           challenge.bankId,
                paperQuestionIds: challenge.paperQuestionIds,
                creatorMeta:      challenge.creatorMeta,
                creatorScore:     challenge.creatorScore,
                creator:          challenge.creator,
                shareToken:       challenge.shareToken
            },
            leaderboard
        });

    } catch (err) {
        console.error("❌ [getPublicChallenge]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 3. JOIN CHALLENGE ─────────────────────────────────────────────────────────

/**
 * POST /api/v1/challenges/:id/join
 * Adds user as participant. Deducts entry coins for paid challenges.
 */
export const joinChallenge = async (req, res) => {
    try {
        const userId   = req.user._id;
        const { id }   = req.params;

        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: "Invalid challenge ID." });
        }

        // P-1 FIX: No participants array — too expensive for 50K-user challenges.
        // We never need the full array here; a targeted index hit replaces the O(n) scan.
        // .lean() removes Mongoose hydration overhead (~2× faster for pure reads).
        const challenge = await Challenge.findById(id)
            .select("status type entryFee participantCount creator shareToken title bankId expiresAt bankMeta creatorScore prizePoolTotal")
            .lean();

        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found." });
        }
        if (challenge.status !== "active") {
            return res.status(400).json({ success: false, message: "This challenge is no longer active." });
        }
        if (new Date() > challenge.expiresAt) {
            return res.status(400).json({ success: false, message: "This challenge has expired." });
        }
        if (challenge.participantCount >= MAX_PARTICIPANTS) {
            return res.status(400).json({ success: false, message: "Challenge is full." });
        }

        // P-1 FIX: Index-hit exists() check — uses the { "participants.userId": 1 } index,
        // O(log n) at DB level with zero participants transferred over the network.
        const alreadyJoined = await Challenge.exists({ _id: id, "participants.userId": userId });
        if (alreadyJoined) {
            // Already joined — return bankId so frontend can redirect to exam
            return res.json({
                success: true,
                alreadyJoined: true,
                bankId: challenge.bankId,
                challengeId: challenge._id
            });
        }

        // P-3 FIX: Single user fetch with all fields needed across the whole function.
        // Replaces two separate findById() calls (one for balance, one for notification/viral).
        const joiner = await User.findById(userId)
            .select("name photoUrl followers silverBalance goldBalance")
            .lean();
        if (!joiner) return res.status(404).json({ success: false, message: "User not found." });

        // Deduct coins for paid challenges
        if (challenge.type === "paid" && challenge.entryFee?.amount > 0) {
            const balanceField = challenge.entryFee.unit === "gold" ? "goldBalance" : "silverBalance";

            // P-4 FIX: Atomic deduction — the filter { [balanceField]: { $gte: amount } }
            // closes the race window between the stale balance read and the update.
            // Eliminates the possibility of the balance going negative under concurrency.
            const deductResult = await User.findOneAndUpdate(
                { _id: userId, [balanceField]: { $gte: challenge.entryFee.amount } },
                {
                    $inc: { [balanceField]: -challenge.entryFee.amount },
                    $push: {
                        transactions: {
                            type: "debit",
                            amount: challenge.entryFee.amount,
                            unit: challenge.entryFee.unit === "gold" ? "Gold" : "Silver",
                            description: `Joined challenge: ${challenge.title}`
                        }
                    }
                },
                { new: false }
            );
            if (!deductResult) {
                return res.status(400).json({
                    success: false,
                    message: `Insufficient ${challenge.entryFee.unit} coins. Need ${challenge.entryFee.amount}.`
                });
            }

            // Add to prize pool
            await Challenge.findByIdAndUpdate(id, {
                $inc: { prizePoolTotal: challenge.entryFee.amount }
            });
        }

        // FLAW-02 FIX: Atomic participant add with capacity guard to eliminate race conditions.
        // The initial participantCount check above is a fast-rejection optimisation only;
        // this findOneAndUpdate is the authoritative, race-safe gate.
        // ML-01 FIX: Include "participants.userId": { $ne: userId } in the filter so that
        // a rapid double-click can never push the same userId twice and double-charge coins.
        // P-2 FIX: { new: false } — we only check truthiness of the return value; there is
        // no reason to transfer the full updated document (with all participants) over the wire.
        const updated = await Challenge.findOneAndUpdate(
            { _id: id, status: "active", participantCount: { $lt: MAX_PARTICIPANTS }, "participants.userId": { $ne: userId } },
            {
                $push: { participants: { userId, hasCompleted: false, joinedAt: new Date() } },
                $inc:  { participantCount: 1 }
            },
            { new: false }
        );

        if (!updated) {
            // Challenge filled up between our read and this write — refund coins if paid
            if (challenge.type === "paid" && challenge.entryFee?.amount > 0) {
                const balanceField = challenge.entryFee.unit === "gold" ? "goldBalance" : "silverBalance";
                await User.findByIdAndUpdate(userId, {
                    $inc: { [balanceField]: challenge.entryFee.amount },
                    $push: {
                        transactions: {
                            type: "credit",
                            amount: challenge.entryFee.amount,
                            unit: challenge.entryFee.unit === "gold" ? "Gold" : "Silver",
                            description: `Refund — challenge full: ${challenge.title}`
                        }
                    }
                });
            }
            return res.status(400).json({ success: false, message: "Challenge is full." });
        }

        // Notify challenge creator — reuse already-fetched joiner (P-3)
        await SocialNotification.create({
            recipient: challenge.creator,
            sender:    userId,
            type:      "challenge_joined",
            challengeId: challenge._id,
            message:   `${joiner.name || "Someone"} joined your challenge: ${challenge.title}`,
            link:      `/challenges/${challenge._id}`
        }).catch(() => {});

        // Invalidate leaderboard cache
        await invalidateLeaderboardCache(id);

        // ── STEP B: Viral Loop — async feed post + FCM to joiner's followers ─
        // Fire-and-forget so the join response returns instantly.
        // joiner is already in closure scope — no extra DB fetch needed.
        setImmediate(async () => {
            try {
                const joinerName = joiner.name || "A student";
                const followerIds = (joiner.followers || []).slice(0, 500);

                // P-5 FIX: Deduplication guard — prevents duplicate feed posts if the
                // setImmediate callback somehow fires more than once for the same join event.
                const postExists = await Post.exists({ author: userId, type: "challenge_activity", challengeId: challenge._id });
                if (!postExists) {
                    await Post.create({
                        author:       userId,
                        text:         `${joinerName} just joined the "${challenge.title}" battle! Can you beat them? 🔥`,
                        type:         "challenge_activity",
                        visibility:   "public",
                        challengeId:  challenge._id,
                        challengeMeta: challengeMetaForFeedPost(challenge),
                    }).catch(e => console.warn("⚠️ [joinChallenge] feed post error:", e.message));
                }

                if (followerIds.length > 0) {
                    // In-app social notification to followers
                    await sendChallengeNotif({
                        recipients:  followerIds,
                        sender:      userId,
                        type:        "challenge_activity",
                        challengeId: challenge._id,
                        shareToken:  challenge.shareToken,
                        message:     `${joinerName} just joined the "${challenge.title}" battle! Join now to beat them!`
                    });

                    const joinerForPush = {
                        _id: userId,
                        name: joiner.name,
                        photoUrl: resolveUserPhotoUrl(joiner.photoUrl),
                    };
                    pushEngagementToUserIds(
                        followerIds,
                        friendJoinedChallengePayload(joinerForPush, challenge),
                        { actorId: String(userId) },
                    ).catch((e) =>
                        console.warn("⚠️ [joinChallenge] FCM error:", e.message),
                    );
                }
            } catch (e) {
                console.warn("⚠️ [joinChallenge] Viral loop error (non-fatal):", e.message);
            }
        });

        return res.json({
            success: true,
            message: "Joined challenge successfully.",
            bankId: challenge.bankId,
            challengeId: challenge._id
        });

    } catch (err) {
        console.error("❌ [joinChallenge]", err);
        return res.status(500).json({ success: false, message: "Server error joining challenge." });
    }
};

// ── 4. LIST CHALLENGES (feed / challenge page) ────────────────────────────────

/**
 * GET /api/v1/challenges?type=free|paid&page=1
 * Returns paginated active challenges for the challenge listing page.
 */
export const getChallenges = async (req, res) => {
    try {
        const { type, sort = "new", page = 1, limit: rawLimit = 12 } = req.query;
        const limit = Math.min(Number(rawLimit) || 12, 50);
        const skip  = (Number(page) - 1) * limit;

        const now = new Date();

        // Strictly show only active, non-expired challenges.
        // Expired/completed ones are accessible via direct link or detail page.
        const baseFilter = {
            status: "active",
            expiresAt: { $gt: now }
        };
        if (type === "free" || type === "paid") baseFilter.type = type;

        const sortOrder = sort === "trending"
            ? { participantCount: -1, createdAt: -1 }
            : { createdAt: -1 };

        const [challenges, total] = await Promise.all([
            Challenge.find(baseFilter)
                .sort(sortOrder)
                .skip(skip)
                .limit(limit)
                .select("title type entryFee prizeDistribution prizePoolTotal participantCount expiresAt bankMeta creatorMeta shareToken status creator")
                .lean(),
            Challenge.countDocuments(baseFilter)
        ]);

        // Enrich with creator follow status for logged-in user
        const creatorIds = [...new Set(challenges.map(c => c.creator?.toString()))];
        const currentUser = await User.findById(req.user._id).select("following").lean();
        const followingSet = new Set((currentUser?.following || []).map(id => id.toString()));

        const enriched = challenges.map(c => ({
            ...c,
            isFollowingCreator: followingSet.has(c.creator?.toString())
        }));

        return res.json({
            success: true,
            challenges: enriched,
            pagination: {
                page: Number(page),
                pages: Math.ceil(total / limit),
                total
            }
        });

    } catch (err) {
        console.error("❌ [getChallenges]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 5. CHALLENGE LEADERBOARD ──────────────────────────────────────────────────

/**
 * GET /api/v1/challenges/:id/leaderboard
 * Returns ranked participants. Cached in Redis for 60s.
 */
export const getChallengeLeaderboard = async (req, res) => {
    try {
        const { id } = req.params;

        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: "Invalid challenge ID." });
        }

        const cacheKey = lbCacheKey(id);

        // Try Redis cache first (before any Mongo lookups)
        const cached = await redis.get(cacheKey).catch(() => null);
        if (cached) {
            const followingSet = await getViewerFollowingSet(req.user._id);
            const parsed = JSON.parse(cached);
            if (parsed.leaderboard) {
                parsed.leaderboard = applyFollowingToLeaderboard(parsed.leaderboard, followingSet);
            }
            if (parsed.creatorEntry) {
                parsed.creatorEntry = {
                    ...parsed.creatorEntry,
                    isFollowing: followingSet.has(String(parsed.creatorEntry.userId)),
                };
            }
            return res.json({ success: true, ...parsed, fromCache: true });
        }

        const followingSet = await getViewerFollowingSet(req.user._id);

        const challenge = await Challenge.findById(id)
            .select("participants participantCount title status expiresAt type prizeDistribution creator creatorMeta creatorScore")
            .lean();

        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found." });
        }

        const completed = await filterActiveParticipants(getCompletedWithCreator(challenge));
        const ranked = rankParticipants(completed);

        const top40 = ranked.slice(0, 40);
        const userMap = await buildUserMapForChallenge(top40.map(p => p.userId), challenge);
        const leaderboard = top40.map(p => mapLeaderboardRow(p, userMap, challenge, followingSet));
        const creatorEntry = leaderboard.find(e => e.isCreator) || null;

        // Find current user's rank
        const myUserId = req.user._id.toString();
        const myEntry = ranked.find(p => p.userId?.toString() === myUserId);

        const payload = {
            leaderboard,
            creatorEntry,
            myRank:           myEntry?.rank || null,
            totalCompleted:   completed.length,
            totalParticipants:challenge.participantCount,
            prizeDistribution:challenge.prizeDistribution,
            creatorMeta:      challenge.creatorMeta || null,
            creatorId:        challenge.creator || null,
        };

        await redis.set(cacheKey, JSON.stringify(payload), 'EX', LB_TTL).catch(() => {});

        return res.json({ success: true, ...payload });

    } catch (err) {
        console.error("❌ [getChallengeLeaderboard]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 6. RECORD RESULT IN CHALLENGE ────────────────────────────────────────────

/**
 * POST /api/v1/challenges/:id/result
 * Called after a user submits their exam. Updates their participant record
 * with server-authoritative scores fetched directly from the ExamResult document.
 *
 * CRIT-01 FIX: resultId is now mandatory. Client-supplied score/wrongAnswers/timeTaken
 * are ignored entirely — values are read exclusively from the DB ExamResult record.
 */
export const recordChallengeResult = async (req, res) => {
    try {
        const userId    = req.user._id;
        const { id }    = req.params;
        const { resultId } = req.body;

        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: "Invalid challenge ID." });
        }

        // CRIT-01: resultId is mandatory — never trust client-supplied scores
        if (!resultId || !mongoose.isValidObjectId(String(resultId))) {
            return res.status(400).json({ success: false, message: "resultId is required and must be valid." });
        }

        // Fetch authoritative scores directly from the ExamResult record in DB.
        // Also fetch bankId and submittedAt for CRIT-01 cross-validation.
        const examResult = await Result.findById(resultId)
            .select("studentId score stats timeTakenSeconds bankId submittedAt")
            .lean();
        if (!examResult) {
            return res.status(404).json({ success: false, message: "Exam result not found." });
        }
        if (examResult.studentId.toString() !== userId.toString()) {
            return res.status(403).json({ success: false, message: "This result does not belong to you." });
        }

        // Server-authoritative values — client payload is intentionally ignored
        const score          = Number(examResult.score?.total)     || 0;
        const correctAnswers = Number(examResult.stats?.correct)   || 0;
        const wrongAnswers   = Number(examResult.stats?.wrong)     || 0;
        const timeTaken      = Number(examResult.timeTakenSeconds) || 0;

        // Fetch bankId so we can cross-validate the result belongs to the same bank
        const challenge = await Challenge.findById(id).select("participants status bankId");
        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found." });
        }

        const idx = challenge.participants.findIndex(
            p => p.userId.toString() === userId.toString()
        );
        if (idx === -1) {
            return res.status(400).json({ success: false, message: "You are not a participant of this challenge." });
        }

        const participant = challenge.participants[idx];

        // ── CRIT-01: Time-Travel & Bank-Hack Guards ───────────────────────────
        // Guard 1: Idempotency — reject second submission attempts
        if (participant.hasCompleted) {
            return res.status(400).json({ success: false, message: "You have already submitted results for this challenge." });
        }
        // Guard 2: Time-travel — exam must have been submitted AFTER the user joined
        if (new Date(examResult.submittedAt) <= new Date(participant.joinedAt)) {
            return res.status(400).json({ success: false, message: "Invalid submission: this exam was completed before you joined the challenge." });
        }
        // Guard 3: Bank cross-check — result must belong to the challenge's own question bank
        if (String(examResult.bankId) !== String(challenge.bankId)) {
            return res.status(400).json({ success: false, message: "Exam result does not match this challenge's question bank." });
        }
        // Guard 4: Status fence — only accept results while challenge is active
        if (challenge.status !== "active") {
            return res.status(400).json({ success: false, message: "This challenge is no longer accepting results." });
        }

        challenge.participants[idx].resultId     = resultId;
        challenge.participants[idx].score        = score;
        challenge.participants[idx].correctAnswers = correctAnswers;
        challenge.participants[idx].wrongAnswers = wrongAnswers;
        challenge.participants[idx].timeTaken    = timeTaken;
        challenge.participants[idx].hasCompleted = true;
        challenge.participants[idx].completedAt  = examResult.submittedAt || new Date();

        await challenge.save();

        // Invalidate leaderboard cache
        await invalidateLeaderboardCache(id);

        // Get fresh rank for this user
        const completed = challenge.participants.filter(p => p.hasCompleted);
        const ranked    = rankParticipants(completed);
        const myRank    = ranked.find(p => p.userId.toString() === userId.toString())?.rank || null;

        // Link challengeId back to the Result document
        await Result.findByIdAndUpdate(resultId, { challengeId: id }).catch(() => {});

        return res.json({ success: true, rank: myRank, totalCompleted: completed.length });

    } catch (err) {
        console.error("❌ [recordChallengeResult]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 7. SHARE RESULT TO FEED ───────────────────────────────────────────────────

/**
 * POST /api/v1/challenges/result/:resultId/share
 * Generates a shareToken on the result and creates a result_share feed post.
 */
export const shareResultToFeed = async (req, res) => {
    try {
        const userId     = req.user._id;
        const { resultId } = req.params;
        const { text = "", visibility = "public" } = req.body;

        const result = await Result.findById(resultId).select(
            "studentId examTitle score stats timeTakenSeconds shareToken isSharedToFeed bankId"
        );

        if (!result) {
            return res.status(404).json({ success: false, message: "Result not found." });
        }
        if (result.studentId.toString() !== userId.toString()) {
            return res.status(403).json({ success: false, message: "Not your result." });
        }

        // Generate or reuse shareToken
        if (!result.shareToken) {
            result.shareToken = crypto.randomBytes(8).toString("hex");
        }
        result.isSharedToFeed = true;
        await result.save();

        // Avoid duplicate feed posts for same result
        if (result.isSharedToFeed) {
            const existing = await Post.findOne({
                author: userId,
                type: "result_share",
                "resultMeta.shareToken": result.shareToken
            }).select("_id").lean();

            if (existing) {
                return res.json({
                    success: true,
                    message: "Already shared.",
                    shareToken: result.shareToken,
                    postId: existing._id
                });
            }
        }

        const post = await Post.create({
            author: userId,
            text:   text.trim() || `I just scored ${result.score?.total || 0} marks in ${result.examTitle || "an exam"}!`,
            type:   "result_share",
            visibility,
            resultMeta: {
                shareToken:  result.shareToken,
                examTitle:   result.examTitle || result.meta?.examTitle || "",
                score:       result.score?.total || 0,
                totalMarks:  0,
                percentage:  result.score?.percentage || 0,
                rank:        result.score?.rank || 0,
                correct:     result.stats?.correct || 0,
                wrong:       result.stats?.wrong || 0,
                timeTaken:   result.timeTakenSeconds || 0
            }
        });

        return res.status(201).json({
            success: true,
            shareToken: result.shareToken,
            shareUrl:   `/result/share/${result.shareToken}`,
            postId:     post._id
        });

    } catch (err) {
        console.error("❌ [shareResultToFeed]", err);
        return res.status(500).json({ success: false, message: "Server error sharing result." });
    }
};

// ── 8. GET PUBLIC RESULT (no auth) ────────────────────────────────────────────

/**
 * GET /api/v1/challenges/result/public/:shareToken
 * Returns result + creator info for the public share page.
 */
export const getPublicResult = async (req, res) => {
    try {
        const { shareToken } = req.params;

        const result = await Result.findOne({ shareToken })
            .select("studentId examTitle score stats timeTakenSeconds meta bankId challengeId shareToken submittedAt")
            .lean();

        if (!result) {
            return res.status(404).json({ success: false, message: "Result not found or link has expired." });
        }

        const creator = await User.findById(result.studentId)
            .select("name photoUrl")
            .lean();

        // Find linked challenge if any
        let challenge = null;
        if (result.challengeId) {
            challenge = await Challenge.findById(result.challengeId)
                .select("title shareToken status participantCount expiresAt type creatorMeta")
                .lean();
        }

        return res.json({
            success: true,
            // Challenge-context tags for the result page renderer
            examTag:   challenge ? "Challenge Exam" : null,
            createdBy: challenge?.creatorMeta?.name || null,
            result: {
                examTitle:    result.examTitle || result.meta?.examTitle || "Exam",
                score:        result.score?.total || 0,
                percentage:   result.score?.percentage || 0,
                rank:         result.score?.rank || 0,
                correct:      result.stats?.correct || 0,
                wrong:        result.stats?.wrong || 0,
                timeTaken:    result.timeTakenSeconds || 0,
                submittedAt:  result.submittedAt,
                bankId:       result.bankId
            },
            creator: creator || { name: "AIPC Student", photoUrl: null },
            challenge
        });

    } catch (err) {
        console.error("❌ [getPublicResult]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 9. EXPIRE CHALLENGE (BullMQ Worker helper) ────────────────────────────────

/**
 * Called by BullMQ worker when challenge expires.
 * Computes final ranks, distributes prizes, sends notifications.
 */
export const expireChallengeJob = async (challengeId) => {
    try {
        const challenge = await Challenge.findById(challengeId);
        if (!challenge) return;

        // ── B-2 FIX: Correct re-entry guard ─────────────────────────────────
        // Normal run   : status = "active"  → proceed with Phase 1 + 2 + 3
        // Retry (crash) : status = "expired" AND prizesPending = true → skip
        //                 Phase 1 (already checkpointed) and resume Phase 2
        // Any other state (cancelled, expired+prizesPending=false) → skip entirely
        const isNormalRun      = challenge.status === "active";
        const isRetryAfterCrash = challenge.status === "expired" && challenge.prizesPending === true;
        if (!isNormalRun && !isRetryAfterCrash) return;

        // ── 2-Phase Commit Phase 1: Set prizesPending before touching any wallet ─
        // On a crash mid-loop, re-running the job will see prizesPending = true and
        // each participant's prizePaid flag to resume safely without double-payment.
        // Idempotent: setting these on a retry is a safe no-op.
        challenge.status        = "expired";
        challenge.prizesPending = true;

        // Compute final ranks and write them back into the participant subdocs
        const ranked = rankParticipants(challenge.participants.filter(p => p.hasCompleted));
        ranked.forEach(p => {
            const idx = challenge.participants.findIndex(
                cp => cp.userId.toString() === p.userId.toString()
            );
            if (idx !== -1) challenge.participants[idx].rank = p.rank;
        });

        await challenge.save(); // Checkpoint: status=expired, prizesPending=true

        // ── Distribute prizes with 30% Platform Rake (STEP C) ────────────────
        // rake = platformRake field (default 30). Winner receives (100 - rake)%.
        if (challenge.type === "paid" && challenge.prizeDistribution?.length) {
            const rakePercent = Number(challenge.platformRake ?? 30);
            const winnerMultiplier = (100 - rakePercent) / 100; // e.g. 0.70 for 30% rake

            for (const prize of challenge.prizeDistribution) {
                const winner = ranked.find(p => p.rank === prize.rank);
                if (!winner) continue;

                // Find participant in DB-state array (not just in-memory ranked list)
                const participantIdx = challenge.participants.findIndex(
                    p => p.userId.toString() === winner.userId.toString()
                );
                if (participantIdx === -1) continue;

                // 2-Phase Commit Phase 2: skip already-paid winners (idempotency on retry)
                if (challenge.participants[participantIdx].prizePaid) continue;

                // Apply platform rake: platform keeps rakePercent, winner gets the rest
                const actualPayout = Math.floor(prize.amount * winnerMultiplier);
                const balanceField = prize.unit === "gold" ? "goldBalance" : "silverBalance";

                await User.findByIdAndUpdate(winner.userId, {
                    $inc: { [balanceField]: actualPayout },
                    $push: {
                        transactions: {
                            type:        "credit",
                            amount:      actualPayout,
                            unit:        prize.unit === "gold" ? "Gold" : "Silver",
                            description: `Rank #${prize.rank} prize in "${challenge.title}" (after ${rakePercent}% platform fee): ${actualPayout} ${prize.unit}`
                        }
                    }
                });

                // Atomically mark this participant as paid (positional operator)
                await Challenge.findOneAndUpdate(
                    { _id: challenge._id, "participants.userId": winner.userId },
                    { $set: { "participants.$.prizePaid": true } }
                );

                // Notify winner
                await SocialNotification.create({
                    recipient:   winner.userId,
                    sender:      challenge.creator,
                    type:        "prize_received",
                    challengeId: challenge._id,
                    message:     `You won ${actualPayout} ${prize.unit} coins for rank #${prize.rank} in "${challenge.title}"! (${rakePercent}% platform fee applied)`,
                    link:        `/challenges/${challenge._id}`
                }).catch(() => {});
            }
        }

        // ── 2-Phase Commit Phase 3: Clear the pending flag — payout complete ─
        await Challenge.findByIdAndUpdate(challenge._id, { prizesPending: false });

        // ── In-app notifications to all participants ──────────────────────────
        const participantIds = challenge.participants.map(p => p.userId);
        const notifs = participantIds.map(uid => ({
            recipient:   uid,
            sender:      challenge.creator,
            type:        "challenge_result",
            challengeId: challenge._id,
            message:     `Results for "${challenge.title}" are Out! Tap to see your final rank!`,
            link:        `/challenge/c/${challenge.shareToken}`
        }));
        await SocialNotification.insertMany(notifs, { ordered: false }).catch(() => {});

        // ── Mass FCM push to all participants (STEP C) ────────────────────────
        // Fetch all participant FCM tokens in one query, then blast a single multicast.
        const participantDocs = await User.find({ _id: { $in: participantIds } })
            .select("+fcmToken")
            .lean();
        const fcmTokens = participantDocs.map(u => u.fcmToken).filter(Boolean);
        if (fcmTokens.length > 0) {
            await sendMulticastPush(fcmTokens, {
                title: "🏆 Results Are Live!",
                body:  `Results for "${challenge.title}" are Out! Tap to see your final rank!`,
                type:  "challenge_result",
                link:  `/challenge/c/${challenge.shareToken}`,
                data:  {
                    challengeId: String(challenge._id),
                    shareToken:  challenge.shareToken
                }
            }).catch(e => console.warn("⚠️ [expireChallengeJob] mass FCM error:", e.message));
        }

        // Invalidate leaderboard cache
        await invalidateLeaderboardCache(challengeId);

        console.log(`✅ [CHALLENGE] Expired & distributed prizes (${100 - (challenge.platformRake ?? 30)}% payout) for: ${challengeId}`);

    } catch (err) {
        console.error("❌ [expireChallengeJob]", err);
        throw err; // Rethrow so BullMQ marks job as failed and retries
    }
};

// ── 10. GET CHALLENGE DETAIL (authenticated) ─────────────────────────────────

/**
 * GET /api/v1/challenges/:id
 * Full challenge detail for authenticated users — includes their own participation,
 * top-10 leaderboard, and prize info.
 */
export const getChallengeDetail = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user._id;

        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: "Invalid challenge ID." });
        }

        const challenge = await Challenge.findById(id)
            .select("title description type entryFee prizeDistribution prizePoolTotal platformRake publishDate status expiresAt participantCount bankMeta bankId creatorMeta creator creatorScore shareToken participants.userId participants.score participants.correctAnswers participants.wrongAnswers participants.timeTaken participants.hasCompleted participants.rank participants.joinedAt participants.completedAt createdAt")
            .lean();

        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found." });
        }

        // Build ranked leaderboard (top 50, includes creator bench score)
        const completed = await filterActiveParticipants(getCompletedWithCreator(challenge));
        const ranked = rankParticipants(completed);

        const top50 = ranked.slice(0, 50);
        const userMap = await buildUserMapForChallenge(top50.map(p => p.userId), challenge);
        const leaderboard = top50.map(p => mapLeaderboardRow(p, userMap, challenge));

        // Current user's participation (creator may only exist via creatorScore on legacy rows)
        let myPart = challenge.participants.find(
            p => p.userId?.toString() === userId.toString()
        );
        const isCreator = challenge.creator?.toString() === userId.toString();
        if (isCreator && !myPart?.hasCompleted && challenge.creatorScore) {
            const cs = challenge.creatorScore;
            myPart = {
                hasCompleted: true,
                completedAt:  new Date(),
                joinedAt:     challenge.createdAt || new Date(),
                score:        Number(cs.score) || 0,
                correctAnswers: Number(cs.correct) || 0,
                wrongAnswers: Number(cs.wrong) || 0,
                timeTaken:    Number(cs.timeTakenSeconds) || 0,
            };
        }
        const myRanked = ranked.find(p => p.userId?.toString() === userId.toString());

        // Follow status
        const currentUser = await User.findById(userId).select("following").lean();
        const isFollowingCreator = (currentUser?.following || []).some(
            id => id.toString() === challenge.creator?.toString()
        );

        const shareUrl = `${process.env.FRONTEND_URL || "https://aipcportal.in"}/challenge/c/${challenge.shareToken}`;

        // ── STEP E: Top-3 competitor comparison block ──────────────────────────
        // Includes accuracy (%), timeTaken, correct and wrong counts so the
        // frontend result page can render the side-by-side comparison UI.
        const top3 = ranked.slice(0, 3).map(p => {
            const correctAnswers = getParticipantCorrectAnswers(p);
            const totalAttempted = correctAnswers + p.wrongAnswers;
            return {
                rank:        p.rank,
                userId:      p.userId,
                name:        userMap[p.userId?.toString()]?.name     || "Student",
                photoUrl:    resolveUserPhotoUrl(userMap[p.userId?.toString()]?.photoUrl || null),
                score:       p.score,
                correct:     correctAnswers,
                wrong:       p.wrongAnswers,
                timeTaken:   p.timeTaken,    // seconds
                accuracy:    totalAttempted > 0
                    ? Math.round((correctAnswers / totalAttempted) * 100)
                    : 0
            };
        });

        return res.json({
            success: true,
            // Result-page rendering tags for the frontend
            examTag:   "Challenge Exam",
            createdBy: challenge.creatorMeta?.name || null,
            challenge: {
                _id:              challenge._id,
                title:            challenge.title,
                description:      challenge.description,
                type:             challenge.type,
                entryFee:         challenge.entryFee,
                prizeDistribution:challenge.prizeDistribution,
                prizePoolTotal:   challenge.prizePoolTotal,
                platformRake:     challenge.platformRake,
                publishDate:      challenge.publishDate,
                status:           challenge.status,
                expiresAt:        challenge.expiresAt,
                participantCount: challenge.participantCount,
                bankMeta:         challenge.bankMeta,
                bankId:           challenge.bankId,
                creatorMeta:      challenge.creatorMeta,
                creator:          challenge.creator,
                creatorScore:     challenge.creatorScore || null,
                shareToken:       challenge.shareToken,
                participants:     leaderboard,
                isFollowingCreator
            },
            isCreator,
            myParticipation: myPart ? {
                hasCompleted: myPart.hasCompleted,
                completedAt:  myPart.completedAt,
                joinedAt:     myPart.joinedAt,
                snapshot: {
                    rank:             myRanked?.rank || null,
                    score:            myPart.score,
                    correct:          getParticipantCorrectAnswers(myPart),
                    wrong:            myPart.wrongAnswers,
                    timeTakenSeconds: myPart.timeTaken,
                    accuracy: (getParticipantCorrectAnswers(myPart) + myPart.wrongAnswers) > 0
                        ? Math.round((getParticipantCorrectAnswers(myPart) / (getParticipantCorrectAnswers(myPart) + myPart.wrongAnswers)) * 100)
                        : 0
                }
            } : null,
            top3,
            isJoined:  !!myPart,
            shareUrl
        });

    } catch (err) {
        console.error("❌ [getChallengeDetail]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 11. JOIN BY SHARE TOKEN ───────────────────────────────────────────────────

/**
 * POST /api/v1/challenges/join/:shareToken
 * Join a challenge by its shareToken (used after login redirect).
 * Delegates to joinChallenge logic after resolving the ID.
 */
export const joinChallengeByToken = async (req, res) => {
    try {
        const { shareToken } = req.params;
        const userId = req.user._id;

        // P-1 FIX: No participants array — uses the same optimisations as joinChallenge.
        const challenge = await Challenge.findOne({ shareToken })
            .select("_id status type entryFee participantCount creator title bankId expiresAt shareToken bankMeta creatorScore prizePoolTotal")
            .lean();

        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found." });
        }
        if (challenge.status !== "active") {
            return res.status(400).json({ success: false, message: "This challenge is no longer active." });
        }
        if (new Date() > challenge.expiresAt) {
            return res.status(400).json({ success: false, message: "This challenge has expired." });
        }
        if (challenge.participantCount >= MAX_PARTICIPANTS) {
            return res.status(400).json({ success: false, message: "Challenge is full." });
        }

        // P-1 FIX: Index-hit exists() — zero participants transferred over the wire.
        const alreadyJoined = await Challenge.exists({ _id: challenge._id, "participants.userId": userId });
        if (alreadyJoined) {
            return res.json({
                success: true,
                alreadyJoined: true,
                challenge: { _id: challenge._id, bankId: challenge.bankId }
            });
        }

        // P-3 FIX: Single user fetch with all fields (replaces two separate queries).
        const joiner = await User.findById(userId)
            .select("name photoUrl followers silverBalance goldBalance")
            .lean();
        if (!joiner) return res.status(404).json({ success: false, message: "User not found." });

        // Deduct coins for paid challenges
        if (challenge.type === "paid" && challenge.entryFee?.amount > 0) {
            const balanceField = challenge.entryFee.unit === "gold" ? "goldBalance" : "silverBalance";

            // P-4 FIX: Atomic deduction — eliminates the non-atomic read-then-update race.
            const deductResult = await User.findOneAndUpdate(
                { _id: userId, [balanceField]: { $gte: challenge.entryFee.amount } },
                {
                    $inc: { [balanceField]: -challenge.entryFee.amount },
                    $push: {
                        transactions: {
                            type: "debit",
                            amount: challenge.entryFee.amount,
                            unit: challenge.entryFee.unit === "gold" ? "Gold" : "Silver",
                            description: `Joined challenge: ${challenge.title}`
                        }
                    }
                },
                { new: false }
            );
            if (!deductResult) {
                return res.status(400).json({
                    success: false,
                    message: `Insufficient ${challenge.entryFee.unit} coins. Need ${challenge.entryFee.amount}.`
                });
            }

            await Challenge.findByIdAndUpdate(challenge._id, {
                $inc: { prizePoolTotal: challenge.entryFee.amount }
            });
        }

        // FLAW-02 FIX: Atomic participant add with capacity guard (mirrors joinChallenge)
        // ML-01 FIX: "participants.userId": { $ne: userId } prevents double-click double-charge.
        // P-2 FIX: { new: false } — do not return the full participants array we never read.
        const updated = await Challenge.findOneAndUpdate(
            { _id: challenge._id, status: "active", participantCount: { $lt: MAX_PARTICIPANTS }, "participants.userId": { $ne: userId } },
            {
                $push: { participants: { userId, hasCompleted: false, joinedAt: new Date() } },
                $inc:  { participantCount: 1 }
            },
            { new: false }
        );

        if (!updated) {
            // Challenge filled between read and write — refund coins if paid
            if (challenge.type === "paid" && challenge.entryFee?.amount > 0) {
                const balanceField = challenge.entryFee.unit === "gold" ? "goldBalance" : "silverBalance";
                await User.findByIdAndUpdate(userId, {
                    $inc: { [balanceField]: challenge.entryFee.amount },
                    $push: {
                        transactions: {
                            type: "credit",
                            amount: challenge.entryFee.amount,
                            unit: challenge.entryFee.unit === "gold" ? "Gold" : "Silver",
                            description: `Refund — challenge full: ${challenge.title}`
                        }
                    }
                });
            }
            return res.status(400).json({ success: false, message: "Challenge is full." });
        }

        // Notify creator — reuse already-fetched joiner (P-3)
        await SocialNotification.create({
            recipient: challenge.creator,
            sender:    userId,
            type:      "challenge_joined",
            challengeId: challenge._id,
            message:   `${joiner.name || "Someone"} joined your challenge: ${challenge.title}`,
            link:      `/challenge/c/${challenge.shareToken}`
        }).catch(() => {});

        await invalidateLeaderboardCache(challenge._id);

        // ── STEP B: Viral Loop (mirrors joinChallenge) ────────────────────────
        // joiner is already in closure scope — no extra DB fetch needed (P-3).
        setImmediate(async () => {
            try {
                const joinerName = joiner.name || "A student";
                const followerIds = (joiner.followers || []).slice(0, 500);

                // P-5 FIX: Deduplication guard before creating the feed post.
                const postExists = await Post.exists({ author: userId, type: "challenge_activity", challengeId: challenge._id });
                if (!postExists) {
                    await Post.create({
                        author:       userId,
                        text:         `${joinerName} just joined the "${challenge.title}" battle! Can you beat them? 🔥`,
                        type:         "challenge_activity",
                        visibility:   "public",
                        challengeId:  challenge._id,
                        challengeMeta: challengeMetaForFeedPost(challenge),
                    }).catch(e => console.warn("⚠️ [joinChallengeByToken] feed post error:", e.message));
                }

                if (followerIds.length > 0) {
                    await sendChallengeNotif({
                        recipients:  followerIds,
                        sender:      userId,
                        type:        "challenge_activity",
                        challengeId: challenge._id,
                        shareToken:  challenge.shareToken,
                        message:     `${joinerName} just joined the "${challenge.title}" battle! Join now to beat them!`
                    });

                    const joinerForPush = {
                        _id: userId,
                        name: joiner.name,
                        photoUrl: resolveUserPhotoUrl(joiner.photoUrl),
                    };
                    pushEngagementToUserIds(
                        followerIds,
                        friendJoinedChallengePayload(joinerForPush, challenge),
                        { actorId: String(userId) },
                    ).catch((e) =>
                        console.warn("⚠️ [joinChallengeByToken] FCM error:", e.message),
                    );
                }
            } catch (e) {
                console.warn("⚠️ [joinChallengeByToken] Viral loop error (non-fatal):", e.message);
            }
        });

        return res.json({
            success: true,
            message: "Joined challenge successfully.",
            challenge: { _id: challenge._id, bankId: challenge.bankId }
        });

    } catch (err) {
        console.error("❌ [joinChallengeByToken]", err);
        return res.status(500).json({ success: false, message: "Server error joining challenge." });
    }
};

// ── 12. GET COMPETITOR ANALYSIS ───────────────────────────────────────────────

function mapAnswerToQuestionDetail(ans, idx, questionMap = {}) {
    const qidRaw = ans?.questionId || ans?._id;
    const questionId = qidRaw ? String(qidRaw) : `q-${idx}`;
    const bankQ = questionMap[questionId] || {};

    const rawOptions = Array.isArray(ans?.options) && ans.options.length
        ? ans.options
        : (Array.isArray(bankQ.options) ? bankQ.options : []);

    const options = rawOptions.map((o, i) => ({
        id:        String(o.id || o._id || `opt${i + 1}`),
        text:      o.text || o.optionText || "",
        isCorrect: o.isCorrect,
    }));

    const correctFromOptions = options.find(o => o.isCorrect);

    return {
        questionId,
        question:         ans.question || ans.questionText || bankQ.questionText || bankQ.text || "",
        questionText:     ans.questionText || ans.question || bankQ.questionText || bankQ.text || "",
        options,
        selectedOptionId: ans.selectedOptionId || ans.chosenOption || null,
        selectedText:     ans.selectedText || ans.userAns || "",
        correctOptionId:  ans.correctOptionId || ans.correctOption || bankQ.correctOption || bankQ.answer || "",
        correctText:      ans.correctText || ans.realAns || bankQ.correctText || correctFromOptions?.text || "",
        solution:         ans.solution || ans.explanation || bankQ.solution || bankQ.explanation || "",
        status:           ans.status,
    };
}

const OPT_LETTERS = ["A", "B", "C", "D", "E"];

function resolveAnswerLabel(ans, options = []) {
    if (!ans) return "Skipped";
    const text = ans.selectedText || ans.userAns;
    if (text && String(text).trim() && String(text).trim() !== "—") {
        return String(text).trim();
    }
    const raw = ans.selectedOptionId ?? ans.chosenOption ?? ans.myAnswer;
    if (raw == null || raw === "") return "Skipped";
    const rawStr = String(raw).trim();
    for (let i = 0; i < options.length; i++) {
        const oid = String(options[i].id || `opt${i + 1}`);
        if (oid === rawStr) {
            const letter = OPT_LETTERS[i] || String(i + 1);
            const optText = options[i].text;
            return optText ? `${letter}. ${optText}` : letter;
        }
        if (OPT_LETTERS[i] && OPT_LETTERS[i] === rawStr.toUpperCase()) {
            const optText = options[i].text;
            return optText ? `${OPT_LETTERS[i]}. ${optText}` : OPT_LETTERS[i];
        }
    }
    return rawStr;
}

/**
 * GET /api/v1/challenges/:id/competitors
 * Returns competitor analysis for a challenge participant who has completed.
 * Shows: my stats, similar competitors, faster competitors, per-question summary.
 */
export const getCompetitorAnalysis = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user._id;

        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: "Invalid challenge ID." });
        }

        const challenge = await Challenge.findById(id)
            .select("participants participantCount bankId status title creator creatorScore creatorMeta")
            .lean();

        if (!challenge) {
            return res.status(404).json({ success: false, message: "Challenge not found." });
        }

        let myPart = challenge.participants.find(
            p => p.userId?.toString() === userId.toString()
        );

        const isCreator = challenge.creator?.toString() === userId.toString();
        if (isCreator && !myPart?.hasCompleted && challenge.creatorScore) {
            const cs = challenge.creatorScore;
            myPart = {
                score:          Number(cs.score) || 0,
                correctAnswers: Number(cs.correct) || 0,
                wrongAnswers:   Number(cs.wrong) || 0,
                timeTaken:      Number(cs.timeTakenSeconds) || 0,
                hasCompleted:   true,
            };
        }

        if (!myPart?.hasCompleted) {
            return res.status(400).json({
                success: false,
                message: "Complete the challenge first to view competitor analysis."
            });
        }

        const completed = await filterActiveParticipants(getCompletedWithCreator(challenge));
        const ranked = rankParticipants(completed);
        const myRanked = ranked.find(p => p.userId?.toString() === userId.toString());

        // Populate top 10 + neighbors
        const myRank = myRanked?.rank || completed.length;
        const neighborRange = 5;
        const relevantParticipants = ranked.filter(p => {
            if (!p.rank) return false;
            return (
                p.rank <= 10 ||
                Math.abs(p.rank - myRank) <= neighborRange
            );
        }).slice(0, 20);

        const pIds = relevantParticipants.map(p => p.userId);
        const users = await User.find({ _id: { $in: pIds } })
            .select("name photoUrl")
            .lean();
        const userMap = Object.fromEntries(users.map(u => [u._id.toString(), u]));

        const buildEntry = (p) => ({
            userId:           p.userId,
            name:             userMap[p.userId?.toString()]?.name || "Student",
            photoUrl:         resolveUserPhotoUrl(userMap[p.userId?.toString()]?.photoUrl || null),
            rank:             p.rank,
            score:            p.score,
            correct:          getParticipantCorrectAnswers(p),
            wrong:            p.wrongAnswers,
            timeTakenSeconds: p.timeTaken
        });

        // Similar competitors: same score ± 1
        const similar = ranked
            .filter(p =>
                p.userId?.toString() !== userId.toString() &&
                Math.abs(p.score - myPart.score) <= 1
            )
            .slice(0, 5)
            .map(buildEntry);

        // Faster competitors: same or better score, less time
        const faster = ranked
            .filter(p =>
                p.userId?.toString() !== userId.toString() &&
                p.score >= myPart.score &&
                p.timeTaken < myPart.timeTaken
            )
            .slice(0, 5)
            .map(buildEntry);

        // Top 3 for display
        const top3 = ranked.slice(0, 3).map(buildEntry);

        // Per-question stats from results (lightweight version)
        // Fetch up to 10 completed participants' results for per-question comparison
        const sampleParticipants = completed.slice(0, 10);
        const resultIds = sampleParticipants
            .filter(p => p.resultId)
            .map(p => p.resultId);

        let perQuestionStats = [];
        if (resultIds.length > 0 && myPart.resultId) {
            const results = await Result.find({ _id: { $in: [...resultIds, myPart.resultId] } })
                .limit(100)
                .select("studentId answers stats.correct stats.wrong timeTakenSeconds")
                .lean();

            const myResult = results.find(r => r._id.toString() === myPart.resultId?.toString());
            const otherResults = results.filter(r => r._id.toString() !== myPart.resultId?.toString());

            const extraIds = [...new Set(
                otherResults.map(r => String(r.studentId || "")).filter(id => id && mongoose.isValidObjectId(id))
            )];
            const missingIds = extraIds.filter(id => !userMap[id]);
            if (missingIds.length) {
                const extraUsers = await User.find({ _id: { $in: missingIds } })
                    .select("name photoUrl")
                    .lean();
                extraUsers.forEach(u => { userMap[String(u._id)] = u; });
            }

            if (myResult?.answers?.length) {
                const qIds = [...new Set(
                    myResult.answers
                        .map(a => a?.questionId)
                        .filter(id => id && mongoose.isValidObjectId(String(id)))
                        .map(String)
                )];
                const questionDocs = qIds.length
                    ? await Question.find({ _id: { $in: qIds } })
                        .select("questionText text options correctOption answer solution explanation")
                        .lean()
                    : [];
                const questionMap = Object.fromEntries(
                    questionDocs.map(q => [String(q._id), q])
                );

                perQuestionStats = myResult.answers.slice(0, 50).map((ans, idx) => {
                    const qStats = otherResults.map(r => {
                        const otherAns = r.answers?.[idx];
                        return {
                            userId:     r.studentId,
                            isCorrect:  otherAns?.isCorrect || false,
                            timeTaken:  otherAns?.timeTaken || 0
                        };
                    });

                    const totalOthers  = qStats.length;
                    const othersCorrect = qStats.filter(q => q.isCorrect).length;
                    const avgTime = totalOthers > 0
                        ? Math.round(qStats.reduce((s, q) => s + q.timeTaken, 0) / totalOthers)
                        : 0;

                    const questionDetail = mapAnswerToQuestionDetail(ans, idx, questionMap);

                    const competitorAnswers = otherResults.map(r => {
                        const otherAns = r.answers?.[idx];
                        if (!otherAns) return null;
                        const uid = String(r.studentId || "");
                        const u = userMap[uid] || {};
                        return {
                            userId:           uid,
                            name:             u.name || "Student",
                            photoUrl:         resolveUserPhotoUrl(u.photoUrl || null),
                            isCorrect:        !!otherAns.isCorrect,
                            timeTaken:        otherAns.timeTaken || 0,
                            selectedOptionId: otherAns.selectedOptionId || otherAns.chosenOption || null,
                            selectedText:     otherAns.selectedText || otherAns.userAns || "",
                            answerLabel:      resolveAnswerLabel(otherAns, questionDetail.options),
                        };
                    }).filter(Boolean).sort((a, b) => {
                        if (a.isCorrect !== b.isCorrect) return (b.isCorrect ? 1 : 0) - (a.isCorrect ? 1 : 0);
                        return (a.timeTaken || 0) - (b.timeTaken || 0);
                    });

                    return {
                        questionIndex:  idx,
                        myAnswer:       ans.chosenOption || ans.selectedOptionId,
                        isCorrect:      ans.isCorrect || false,
                        myTimeTaken:    ans.timeTaken || 0,
                        myAnswerLabel:  resolveAnswerLabel(ans, questionDetail.options),
                        othersCorrect,
                        totalOthers,
                        avgTimeOthers:  avgTime,
                        correctUsers: qStats
                            .filter(q => q.isCorrect)
                            .slice(0, 3)
                            .map(q => ({
                                photoUrl: resolveUserPhotoUrl(userMap[q.userId?.toString()]?.photoUrl || null),
                                name:     userMap[q.userId?.toString()]?.name || "?"
                            })),
                        competitorAnswers,
                        ...questionDetail,
                    };
                });
            }
        }

        return res.json({
            success: true,
            myRank:             myRanked?.rank || null,
            myStats: {
                score:            myPart.score,
                correct:          getParticipantCorrectAnswers(myPart),
                wrong:            myPart.wrongAnswers,
                timeTakenSeconds: myPart.timeTaken
            },
            top3,
            similarCompetitors: similar,
            fasterCompetitors:  faster,
            perQuestionStats,
            totalCompleted: completed.length,
            totalParticipants: challenge.participantCount
        });

    } catch (err) {
        console.error("❌ [getCompetitorAnalysis]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};

// ── 13. GET MY CHALLENGES ─────────────────────────────────────────────────────

/**
 * GET /api/v1/challenges/mine
 * Returns challenges created by or joined by current user.
 */
export const getMyChallenges = async (req, res) => {
    try {
        const userId = req.user._id;
        const now = new Date();

        const activeFilter = { status: "active", expiresAt: { $gt: now } };

        const [created, joined] = await Promise.all([
            Challenge.find({ creator: userId, ...activeFilter })
                .sort({ createdAt: -1 })
                .limit(20)
                .select("title type status participantCount expiresAt bankMeta shareToken prizePoolTotal")
                .lean(),
            Challenge.find({ "participants.userId": userId, creator: { $ne: userId }, ...activeFilter })
                .sort({ createdAt: -1 })
                .limit(20)
                .select("title type status participantCount expiresAt bankMeta shareToken creatorMeta")
                .lean()
        ]);

        return res.json({ success: true, created, joined });

    } catch (err) {
        console.error("❌ [getMyChallenges]", err);
        return res.status(500).json({ success: false, message: "Server error." });
    }
};
