/**
 * ======================================================================================
 * 🎮 FEATURE CONTROLLER (Gamification & Learning Tools)
 * ======================================================================================
 * 🎯 Purpose: Handles Mistakes, Leaderboards, and Daily Streaks.
 * ⚡ Optimization: Uses MongoDB Aggregation instead of Redis (saves RAM/Cost).
 * ======================================================================================
 */

import mongoose from "mongoose";
import User from "../models/userModel.js";
import Result from "../models/resultModel.js";
import Mistake from "../models/Mistake.js"; // Ensure this model exists
import UserActivity from "../models/UserActivity.js"; // Ensure this model exists

// 🛠️ HELPER: Get Date String (YYYY-MM-DD)
const getTodayDate = () => new Date().toISOString().split("T")[0];

// ======================================================
// 1. 🔥 MISTAKE VAULT (Save Errors for Review & Spaced Recall)
// ======================================================
export const saveMistake = async (req, res) => {
    try {
        const {
            questionId,
            examId,
            userAnswer,
            correctAnswer,
            subject,
            questionText,
            explanation,
            options,
        } = req.body || {};
        const userId = req.user._id;
        const safeQId = String(questionId || "").trim().slice(0, 200);
        if (!safeQId) {
            return res.status(400).json({ success: false, message: "questionId is required" });
        }

        const safeOptions = Array.isArray(options)
            ? options.slice(0, 6).map((o) => (typeof o === "string" ? o : String(o?.text ?? "")).slice(0, 300))
            : [];

        // Upsert: If mistake exists, update it & bump reviewCount.
        const doc = await Mistake.findOneAndUpdate(
            { userId, questionId: safeQId },
            {
                $set: {
                    userId,
                    examId: examId ? String(examId).slice(0, 120) : undefined,
                    questionId: safeQId,
                    questionText: String(questionText || "").slice(0, 1200),
                    userAnswer: String(userAnswer || "").slice(0, 400),
                    correctAnswer: String(correctAnswer || "").slice(0, 400),
                    subject: String(subject || "General").slice(0, 120),
                    explanation: String(explanation || "").slice(0, 1500),
                    ...(safeOptions.length ? { options: safeOptions } : {}),
                    mastered: false,
                    savedAt: new Date(),
                },
                $inc: { reviewCount: 1 },
            },
            { upsert: true, new: true },
        ).lean();

        res.status(201).json({ success: true, message: "Saved to Revision Vault 📚", data: doc });
    } catch (error) {
        console.error("Mistake Save Error:", error);
        res.status(500).json({ success: false, message: "Save failed" });
    }
};

export const getMistakes = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
        const skip = (page - 1) * limit;
        const subject = req.query.subject ? String(req.query.subject).trim() : "";
        const includeMastered = req.query.includeMastered === "1" || req.query.includeMastered === "true";

        const filter = { userId: req.user._id };
        if (!includeMastered) filter.mastered = { $ne: true };
        if (subject && subject.toLowerCase() !== "all") filter.subject = subject;

        const [mistakes, total, subjects] = await Promise.all([
            Mistake.find(filter)
                .sort({ savedAt: -1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Mistake.countDocuments(filter),
            Mistake.distinct("subject", { userId: req.user._id, mastered: { $ne: true } }),
        ]);

        res.json({
            success: true,
            count: mistakes.length,
            total,
            hasMore: skip + mistakes.length < total,
            subjects: (subjects || []).filter(Boolean),
            data: mistakes,
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Fetch failed" });
    }
};

export const toggleMistakeMastered = async (req, res) => {
    try {
        const questionId = String(req.params.questionId || "").trim();
        if (!questionId) return res.status(400).json({ success: false, message: "questionId required" });
        const mastered = req.body?.mastered !== false;
        const doc = await Mistake.findOneAndUpdate(
            { userId: req.user._id, questionId },
            { $set: { mastered, masteredAt: mastered ? new Date() : null } },
            { new: true },
        ).lean();
        if (!doc) return res.status(404).json({ success: false, message: "Mistake not found" });
        res.json({ success: true, data: doc });
    } catch {
        res.status(500).json({ success: false, message: "Update failed" });
    }
};

export const deleteMistake = async (req, res) => {
    try {
        const questionId = String(req.params.questionId || "").trim();
        if (!questionId) return res.status(400).json({ success: false, message: "questionId required" });
        await Mistake.deleteOne({ userId: req.user._id, questionId });
        res.json({ success: true, message: "Removed from Revision Vault" });
    } catch {
        res.status(500).json({ success: false, message: "Delete failed" });
    }
};

// ======================================================
// 2. 🏆 LEADERBOARD (MongoDB Aggregation)
// ======================================================

/**
 * POST /api/v1/features/submit-score
 * Body: { examResultId: string }
 *
 * CRIT-03 FIX — Score spoofing prevention:
 * The score is NEVER trusted from req.body. Instead, we fetch the authoritative
 * `score.total` from the Result document in the database. Ownership is enforced
 * by requiring studentId === authenticated userId. Replay protection is enforced
 * atomically via a $set on `walletRewarded` — a second call with the same
 * examResultId will find walletRewarded=true and return 400.
 */
export const submitScore = async (req, res) => {
    try {
        const { examResultId } = req.body;
        const userId           = req.user._id;

        console.log('[EXAM-TRACE] ENTRY POST /api/v1/features/leaderboard/submit (gamification)', {
            examResultId: examResultId ?? null,
            userId: String(userId),
            origin: req.get('origin') || null,
        });

        // ── Validate input ────────────────────────────────────────────────────
        if (!examResultId || !mongoose.Types.ObjectId.isValid(String(examResultId))) {
            console.error('[EXAM-TRACE] VALIDATION FAIL features/leaderboard/submit: bad examResultId');
            const bad = {
                success: false,
                message: "A valid examResultId is required to claim leaderboard rewards.",
            };
            console.log('[EXAM-TRACE] EXIT POST /features/leaderboard/submit', { status: 400, body: bad });
            return res.status(400).json(bad);
        }
        console.log('[EXAM-TRACE] VALIDATION PASS features/leaderboard/submit: examResultId shape ok');

        // ── Atomically fetch & mark as rewarded (prevents replay) ─────────────
        // findOneAndUpdate with walletRewarded: { $ne: true } ensures this is
        // processed exactly once, even under concurrent requests.
        const result = await Result.findOneAndUpdate(
            {
                _id:             new mongoose.Types.ObjectId(String(examResultId)),
                studentId:       String(userId),  // ownership check
                walletRewarded:  { $ne: true },   // replay prevention
            },
            {
                $set: {
                    walletRewarded:   true,
                    walletRewardedAt: new Date(),
                },
            },
            { new: false, select: "score.total walletRewarded" }
        ).lean();

        if (!result) {
            // Either not found, wrong user, or already rewarded — check which.
            const existing = await Result.findOne({
                _id:       new mongoose.Types.ObjectId(String(examResultId)),
                studentId: String(userId),
            }).select("walletRewarded").lean();

            if (!existing) {
                console.error('[EXAM-TRACE] REWARD ABORT: Result not found or wrong owner', {
                    examResultId: String(examResultId),
                });
                const n404 = {
                    success: false,
                    message: "Exam result not found or does not belong to this account.",
                };
                console.log('[EXAM-TRACE] EXIT POST /features/leaderboard/submit', { status: 404, body: n404 });
                return res.status(404).json(n404);
            }
            if (existing.walletRewarded) {
                console.warn('[EXAM-TRACE] REWARD SKIP: already claimed for result', {
                    examResultId: String(examResultId),
                });
                const dup = {
                    success: false,
                    message: "Coins already claimed for this exam result.",
                };
                console.log('[EXAM-TRACE] EXIT POST /features/leaderboard/submit', { status: 400, body: dup });
                return res.status(400).json(dup);
            }
            console.error('[EXAM-TRACE] REWARD ABORT: atomic update race or unknown', {
                examResultId: String(examResultId),
            });
            const e500 = { success: false, message: "Submission failed." };
            console.log('[EXAM-TRACE] EXIT POST /features/leaderboard/submit', { status: 500, body: e500 });
            return res.status(500).json(e500);
        }

        // ── Compute reward from authoritative server-side score ───────────────
        const serverScore = Number(result.score?.total ?? 0);
        const coinReward  = Math.max(0, Math.floor(serverScore / 10));
        console.log('[EXAM-TRACE] REWARD compute (leaderboard submit → walletBalance, not silverBalance)', {
            examResultId: String(examResultId),
            serverScore,
            coinReward,
        });

        if (coinReward > 0) {
            try {
                await User.findByIdAndUpdate(userId, { $inc: { walletBalance: coinReward } });
                console.log('[EXAM-TRACE] REWARD SUCCESS wallet push', {
                    userId: String(userId),
                    walletBalanceInc: coinReward,
                });
            } catch (wErr) {
                console.error('[EXAM-TRACE] REWARD FAIL wallet update', wErr);
                throw wErr;
            }
        } else {
            console.log('[EXAM-TRACE] REWARD SKIP: coinReward is 0');
        }

        // Log Activity for Analytics
        await UserActivity.create({
            userId,
            type:   "EXAM_LIFECYCLE",
            action: "SCORE_SUBMIT",
            meta:   { examResultId: String(examResultId), serverScore, coinReward },
        });

        const out = {
            success:     true,
            message:     `Score submitted! ${coinReward > 0 ? `+${coinReward} coins earned.` : "No coins this round."}`,
            coinsEarned: coinReward,
        };
        console.log('[EXAM-TRACE] EXIT POST /features/leaderboard/submit', { status: 200, body: out });
        return res.json(out);
    } catch (error) {
        console.error("Submit Score Error:", error);
        console.error('[EXAM-TRACE] EXIT POST /features/leaderboard/submit ERROR', error);
        const e500 = { success: false, message: "Submission failed." };
        console.log('[EXAM-TRACE] EXIT POST /features/leaderboard/submit', { status: 500, body: e500 });
        return res.status(500).json(e500);
    }
};

export const getLeaderboard = async (req, res) => {
    try {
        // Top 20 Users by Wallet Balance (Proxy for Score)
        // In real app, use a dedicated `weeklyScore` field
        const leaderboard = await User.find({ isBanned: false })
            .sort({ walletBalance: -1 }) 
            .limit(20)
            .select("name photoUrl walletBalance role")
            .lean();

        // Add Rank & IsMe flag
        const mappedData = leaderboard.map((user, index) => ({
            rank: index + 1,
            name: user.name,
            photoUrl: user.photoUrl,
            score: user.walletBalance, // Displaying balance as score for now
            isMe: user._id.toString() === req.user._id.toString()
        }));

        res.json({ success: true, data: mappedData });
    } catch (error) {
        res.status(500).json({ success: false, message: "Leaderboard failed" });
    }
};

// ======================================================
// 3. 🔥 DAILY STREAK (Smart Check-in)
// ======================================================
export const checkInStreak = async (req, res) => {
    try {
        const userId = req.user._id;
        const user = await User.findById(userId).select("streak lastActive");

        const today = getTodayDate();
        const lastActive = user.lastActive ? user.lastActive.toISOString().split("T")[0] : null;

        let { currentStreak = 0 } = user.streak || {}; // Default structure

        // Case 1: Already checked in today
        if (lastActive === today) {
            return res.json({ 
                success: true, 
                message: "Already checked in!", 
                streak: currentStreak 
            });
        }

        // Case 2: Check logic
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        const yesterdayStr = yesterday.toISOString().split("T")[0];

        if (lastActive === yesterdayStr) {
            // Consecutive Day -> Increment
            currentStreak += 1;
        } else {
            // Missed a day -> Reset
            currentStreak = 1;
        }

        // Update DB
        await User.findByIdAndUpdate(userId, {
            $set: {
                "streak.currentStreak": currentStreak,
                "streak.lastCheckIn": new Date(),
                lastActive: new Date()
            }
        });

        res.json({
            success: true,
            message: `🔥 ${currentStreak} Day Streak! Keep it up!`,
            streak: currentStreak
        });

    } catch (error) {
        console.error("Streak Error:", error);
        res.status(500).json({ success: false, message: "Streak failed" });
    }
};
