/**
 * Feed Engagement Controller — streak, XP, topper, DYK, polls, buddy, hashtags.
 */
import {
    checkInStreak,
    getStreakInfo,
    awardFeedXp,
    getTopperOfTheDay,
    getDailyDidYouKnowCards,
    getDailyPoll,
    getFriendsPostedToday,
    getStudyBuddyMatch,
    connectStudyBuddy,
    getWeeklyRankStats,
    votePoll,
    getPollCounts,
    getTrendingHashtags,
} from "../services/feedEngagementService.js";
import { getWeeklyTopperScheduleMeta } from "../utils/weeklyTopperSchedule.js";

export const streakCheckIn = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const result = await checkInStreak(userId);
        if (!result) return res.status(404).json({ success: false, message: "User not found." });
        res.json({ success: true, data: result });
    } catch (err) {
        console.error("[feed/streak/checkin]", err?.message || err);
        res.status(500).json({ success: false, message: "Streak check-in failed." });
    }
};

export const getStreak = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const result = await getStreakInfo(userId);
        if (!result) return res.status(404).json({ success: false, message: "User not found." });
        res.json({ success: true, data: result });
    } catch (err) {
        console.error("[feed/streak]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load streak." });
    }
};

export const xpAward = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { action } = req.body || {};
        if (!action) return res.status(400).json({ success: false, message: "action required." });
        const result = await awardFeedXp(userId, action);
        res.json({ success: true, data: result });
    } catch (err) {
        console.error("[feed/xp]", err?.message || err);
        res.status(500).json({ success: false, message: "XP award failed." });
    }
};

export const topperOfDay = async (_req, res) => {
    try {
        const data = await getTopperOfTheDay();
        res.json({
            success: true,
            data,
            schedule: getWeeklyTopperScheduleMeta(),
        });
    } catch (err) {
        console.error("[feed/topper]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load topper." });
    }
};

export const didYouKnow = async (_req, res) => {
    try {
        const data = getDailyDidYouKnowCards(3);
        res.json({ success: true, data });
    } catch (err) {
        console.error("[feed/dyk]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load facts." });
    }
};

export const dailyPoll = async (_req, res) => {
    try {
        const poll = getDailyPoll();
        const counts = getPollCounts(poll._id);
        res.json({ success: true, data: { ...poll, votesA: counts.A, votesB: counts.B } });
    } catch (err) {
        console.error("[feed/poll]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load poll." });
    }
};

export const pollVote = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { pollId, option } = req.body || {};
        if (!pollId || !['A', 'B'].includes(option)) {
            return res.status(400).json({ success: false, message: "pollId and option (A/B) required." });
        }
        const result = votePoll(pollId, option, String(userId));
        res.json({ success: true, data: result });
    } catch (err) {
        console.error("[feed/poll/vote]", err?.message || err);
        res.status(500).json({ success: false, message: "Vote failed." });
    }
};

export const friendsToday = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const data = await getFriendsPostedToday(userId);
        res.json({ success: true, data });
    } catch (err) {
        console.error("[feed/friends-today]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load friends." });
    }
};

export const buddyMatch = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const data = await getStudyBuddyMatch(userId);
        res.json({ success: true, data });
    } catch (err) {
        console.error("[feed/buddy]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load buddies." });
    }
};

export const buddyConnect = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { targetId } = req.params;
        const result = await connectStudyBuddy(userId, targetId);
        if (!result.ok) {
            return res.status(result.status).json({ success: false, message: result.message });
        }
        res.json({
            success: true,
            message: result.message,
            isFollowing: result.isFollowing,
            alreadyFollowing: result.alreadyFollowing,
            sharedExams: result.sharedExams,
        });
    } catch (err) {
        console.error("[feed/buddy-connect]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not connect study buddy." });
    }
};

export const weeklyRank = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const data = await getWeeklyRankStats(userId);
        res.json({
            success: true,
            data,
            schedule: getWeeklyTopperScheduleMeta(),
        });
    } catch (err) {
        console.error("[feed/weekly-rank]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load rank." });
    }
};

export const trendingTags = async (_req, res) => {
    try {
        const data = getTrendingHashtags();
        res.json({ success: true, data });
    } catch (err) {
        console.error("[feed/trending-tags]", err?.message || err);
        res.status(500).json({ success: false, message: "Failed to load tags." });
    }
};
