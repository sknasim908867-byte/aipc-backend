/**
 * Feed Engagement Service — streak, XP, topper spotlight, DYK cards, polls, buddy match.
 * All operations are lightweight (single-doc updates, cached queries) for 1GB RAM hosts.
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import Post from "../models/Post.js";
import StudyDailyLog from "../models/StudyDailyLog.js";
import { getCachedFeed, setCachedFeed, deleteCachedFeed } from "./cacheService.js";
import { syncStudyJourneyFromSingleMcq } from "./studyJourney/studyJourneyHook.js";
import { bufferNotification } from "./notificationBuffer.js";
import { pushEngagementToUserIds, studyBuddyConnectPayload } from "./engagementPushService.js";
import { syncYoloFollowEdge } from "./followerReachService.js";
import { resolveUserPhotoUrl, publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { isDeletedAccount } from "../utils/activeUser.js";
import { getWeeklyTopperWindow } from "../utils/weeklyTopperSchedule.js";

// ─── IST Date Helper ────────────────────────────────────────────────────────
function todayIST() {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().slice(0, 10);
}

// ─── XP Config ──────────────────────────────────────────────────────────────
const XP_TABLE = {
    post: 10, like: 1, comment: 3, mcq_correct: 5, mcq_wrong: 2,
    share: 5, view: 0, watchTime: 0, more: 0, deep_learning: 3,
};
const LEVEL_THRESHOLDS = [
    0, 50, 150, 350, 700, 1200, 2000, 3200, 5000, 8000,
    12000, 18000, 25000, 35000, 50000,
];
const LEVEL_NAMES = [
    'Newbie', 'Learner', 'Explorer', 'Scholar', 'Achiever',
    'Specialist', 'Expert', 'Master', 'Grandmaster', 'Prodigy',
    'Genius', 'Legend', 'Titan', 'Immortal', 'GOAT',
];
function levelFromXp(xp) {
    for (let i = LEVEL_THRESHOLDS.length - 1; i >= 0; i--) {
        if (xp >= LEVEL_THRESHOLDS[i]) return { level: i + 1, name: LEVEL_NAMES[i] || 'GOAT' };
    }
    return { level: 1, name: 'Newbie' };
}

function xpProgressMeta(xp, level) {
    const nextLevelXp = LEVEL_THRESHOLDS[level] || LEVEL_THRESHOLDS[LEVEL_THRESHOLDS.length - 1];
    const currentLevelXp = LEVEL_THRESHOLDS[level - 1] || 0;
    const progress =
        nextLevelXp > currentLevelXp
            ? (xp - currentLevelXp) / (nextLevelXp - currentLevelXp)
            : 1;
    return { nextLevelXp, currentLevelXp, progress: Math.min(1, Math.max(0, progress)) };
}

// ─── Streak ─────────────────────────────────────────────────────────────────

export async function checkInStreak(userId) {
    const today = todayIST();
    const user = await User.findById(userId).select('feedStreak feedStreakLastDate feedXp feedLevel').lean();
    if (!user) return null;

    if (user.feedStreakLastDate === today) {
        const xp = user.feedXp || 0;
        const { level, name } = levelFromXp(xp);
        const { progress, nextLevelXp, currentLevelXp } = xpProgressMeta(xp, level);
        return {
            streak: user.feedStreak,
            alreadyCheckedIn: true,
            xp,
            level,
            levelName: name,
            progress,
            nextLevelXp,
            currentLevelXp,
        };
    }

    const yesterday = new Date(new Date().getTime() + 5.5 * 60 * 60 * 1000 - 86400000)
        .toISOString().slice(0, 10);
    const wasYesterday = user.feedStreakLastDate === yesterday;
    const newStreak = wasYesterday ? (user.feedStreak || 0) + 1 : 1;

    const streakXpBonus = newStreak >= 7 ? 10 : (newStreak >= 3 ? 5 : 2);
    const newXp = (user.feedXp || 0) + streakXpBonus;
    const { level, name } = levelFromXp(newXp);

    await User.updateOne({ _id: userId }, {
        feedStreak: newStreak,
        feedStreakLastDate: today,
        feedXp: newXp,
        feedLevel: level,
    });
    await bumpStudyDailyLogXp(userId, streakXpBonus);

    const oldLevel = user.feedLevel || 1;
    const { progress, nextLevelXp, currentLevelXp } = xpProgressMeta(newXp, level);
    return {
        streak: newStreak,
        alreadyCheckedIn: false,
        xpGained: streakXpBonus,
        xp: newXp,
        level,
        levelName: name,
        levelUp: level > oldLevel,
        progress,
        nextLevelXp,
        currentLevelXp,
    };
}

export async function getStreakInfo(userId) {
    const user = await User.findById(userId).select('feedStreak feedStreakLastDate feedXp feedLevel feedMilestones').lean();
    if (!user) return null;
    const xp = user.feedXp || 0;
    const { level, name } = levelFromXp(xp);
    const { progress, nextLevelXp, currentLevelXp } = xpProgressMeta(xp, level);
    return {
        streak: user.feedStreak || 0,
        lastDate: user.feedStreakLastDate || '',
        xp,
        level,
        levelName: name,
        nextLevelXp,
        currentLevelXp,
        progress,
        milestones: user.feedMilestones || [],
    };
}

// ─── XP Award ───────────────────────────────────────────────────────────────

export async function awardFeedXp(userId, action) {
    const xpGain = XP_TABLE[action] || 0;
    if (xpGain <= 0) return null;

    const user = await User.findById(userId).select('feedXp feedLevel feedMilestones').lean();
    if (!user) return null;

    const newXp = (user.feedXp || 0) + xpGain;
    const { level, name } = levelFromXp(newXp);
    const oldLevel = user.feedLevel || 1;

    const update = { feedXp: newXp, feedLevel: level };
    const milestones = [];

    if (level > oldLevel) {
        milestones.push(`level_${level}`);
        update.$addToSet = { feedMilestones: `level_${level}` };
    }

    await User.updateOne({ _id: userId }, update);
    if (action !== "mcq_correct" && action !== "mcq_wrong") {
        await bumpStudyDailyLogXp(userId, xpGain);
    }
    if (action === "mcq_correct") syncStudyJourneyFromSingleMcq(userId, true);
    if (action === "mcq_wrong") syncStudyJourneyFromSingleMcq(userId, false);
    return { xp: newXp, xpGained: xpGain, level, levelName: name, levelUp: level > oldLevel, milestones };
}

// ─── Weekly Toppers (Mon–Sat IST count · Sunday final · Monday reset) ────────

const ACTIVE_LOG_MATCH = {
    $or: [
        { mcqDone: { $gt: 0 } },
        { studyMinutes: { $gt: 0 } },
        { xpEarned: { $gt: 0 } },
    ],
};

async function bumpStudyDailyLogXp(userId, xpGain) {
    if (!xpGain || xpGain <= 0) return;
    const dateKey = todayIST();
    await StudyDailyLog.updateOne(
        { userId, dateKey },
        { $inc: { xpEarned: xpGain }, $setOnInsert: { userId, dateKey } },
        { upsert: true },
    );
    invalidateTopperOfDayCache();
}

function scoreWeeklyAggregate(row) {
    const mcq = row?.mcqDone || 0;
    const correct = row?.mcqCorrect || 0;
    const mins = row?.studyMinutes || 0;
    const goalBonus = (row?.goalDays || 0) * 5;
    return mcq * 2 + correct + mins + goalBonus;
}

export function invalidateTopperOfDayCache() {
    const { mondayKey, todayKey } = getWeeklyTopperWindow();
    deleteCachedFeed(`feed_topper_week:v4:${mondayKey}:${todayKey}`);
}

export async function getTopperOfTheDay() {
    const window = getWeeklyTopperWindow();
    const { mondayKey, todayKey, dateKeys: weekKeys, period, phase } = window;
    const cacheKey = `feed_topper_week:v4:${mondayKey}:${todayKey}`;
    const cached = getCachedFeed(cacheKey);
    if (cached !== undefined) return cached;

    const aggregated = await StudyDailyLog.aggregate([
        { $match: { dateKey: { $in: weekKeys }, ...ACTIVE_LOG_MATCH } },
        {
            $group: {
                _id: "$userId",
                mcqDone: { $sum: "$mcqDone" },
                mcqCorrect: { $sum: "$mcqCorrect" },
                mcqWrong: { $sum: "$mcqWrong" },
                studyMinutes: { $sum: "$studyMinutes" },
                xpEarned: { $sum: "$xpEarned" },
                goalDays: { $sum: { $cond: ["$goalMet", 1, 0] } },
            },
        },
    ]);

    if (!aggregated.length) {
        setCachedFeed(cacheKey, []);
        return [];
    }

    const rankedRows = aggregated
        .map((row) => ({ row, score: scoreWeeklyAggregate(row) }))
        .sort((a, b) => {
            const xpDiff = (b.row.xpEarned || 0) - (a.row.xpEarned || 0);
            if (xpDiff !== 0) return xpDiff;
            if (b.score !== a.score) return b.score - a.score;
            if ((b.row.mcqCorrect || 0) !== (a.row.mcqCorrect || 0)) {
                return (b.row.mcqCorrect || 0) - (a.row.mcqCorrect || 0);
            }
            return (b.row.mcqDone || 0) - (a.row.mcqDone || 0);
        })
        .slice(0, 40);

    const candidateIds = rankedRows.map(({ row }) => row._id);
    const users = candidateIds.length
        ? await User.find({
            _id: { $in: candidateIds },
            accountDeletedAt: null,
            isBanned: { $ne: true },
        })
            .select("name photoUrl feedStreak bio userId accountDeletedAt isBanned")
            .lean()
        : [];
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const result = [];
    for (const { row } of rankedRows) {
        if (result.length >= 12) break;
        const u = userMap.get(String(row._id));
        if (!u || isDeletedAccount(u)) continue;
        const weekXp = row.xpEarned || 0;
        const { level, name: levelName } = levelFromXp(weekXp);
        result.push({
            _id: u._id,
            name: u.name,
            photoUrl: publicUserPhotoUrl(u.photoUrl),
            xp: weekXp,
            mcqWeek: row.mcqDone || 0,
            mcqToday: row.mcqDone || 0,
            mcqCorrect: row.mcqCorrect || 0,
            level,
            streak: u.feedStreak || 0,
            bio: u.bio,
            userId: u.userId,
            levelName,
            goalDays: row.goalDays || 0,
            rank: result.length + 1,
            weekKey: mondayKey,
            period,
            phase,
        });
    }

    setCachedFeed(cacheKey, result);
    return result;
}

// ─── "Did You Know?" Cards ──────────────────────────────────────────────────

const DYK_FACTS = [
    { topic: 'Banking', fact: 'The Reserve Bank of India was established on April 1, 1935, based on the recommendations of the Hilton Young Commission.', emoji: '🏦' },
    { topic: 'Economics', fact: 'India\'s GDP crossed $3.5 trillion making it the 5th largest economy in the world.', emoji: '📊' },
    { topic: 'Polity', fact: 'The Indian Constitution is the longest written constitution of any country, with 448 articles in 25 parts.', emoji: '📜' },
    { topic: 'Geography', fact: 'India has the largest postal network in the world with over 1.5 lakh post offices.', emoji: '🌍' },
    { topic: 'History', fact: 'The first war of Indian independence (Sepoy Mutiny) started on May 10, 1857, at Meerut.', emoji: '⚔️' },
    { topic: 'Science', fact: 'Chandrayaan-3 made India the first country to land near the lunar south pole.', emoji: '🚀' },
    { topic: 'Banking', fact: 'NEFT operates in half-hourly batches from 8 AM to 7 PM on all working days, while RTGS is real-time.', emoji: '💳' },
    { topic: 'Economics', fact: 'The fiscal deficit target for India 2024-25 was set at 5.1% of GDP.', emoji: '📈' },
    { topic: 'Polity', fact: 'Article 370 was abrogated on August 5, 2019, removing the special status of Jammu and Kashmir.', emoji: '🏛️' },
    { topic: 'General Awareness', fact: 'India has 40 UNESCO World Heritage Sites — 32 cultural, 7 natural, and 1 mixed.', emoji: '🏆' },
    { topic: 'Banking', fact: 'MUDRA stands for Micro Units Development and Refinance Agency, launched in 2015.', emoji: '🏦' },
    { topic: 'Science', fact: 'ISRO\'s budget is less than NASA\'s single Mars mission, yet it successfully sent Mangalyaan on its first attempt.', emoji: '🛰️' },
    { topic: 'Economics', fact: 'India\'s UPI processed over 10 billion transactions in a single month in 2023.', emoji: '📱' },
    { topic: 'History', fact: 'Mahatma Gandhi launched the Quit India Movement on August 8, 1942.', emoji: '🇮🇳' },
    { topic: 'Geography', fact: 'The Brahmaputra is the only male river in India; all other rivers have feminine names.', emoji: '🏔️' },
    { topic: 'Banking', fact: 'The minimum CRR that RBI can prescribe is 3% and maximum is 15% under the RBI Act, 1934.', emoji: '💰' },
    { topic: 'Polity', fact: 'The Panchayati Raj system was constitutionalized by the 73rd Amendment Act, 1992.', emoji: '🏘️' },
    { topic: 'General Awareness', fact: 'India ranks first in milk production, contributing about 24% of global production.', emoji: '🥛' },
    { topic: 'Economics', fact: 'The term "Hindu Rate of Growth" was coined by Prof. Raj Krishna for India\'s slow GDP growth of 3.5%.', emoji: '📉' },
    { topic: 'Science', fact: 'India\'s first nuclear test, codenamed "Smiling Buddha", was conducted on May 18, 1974, at Pokhran.', emoji: '⚛️' },
    { topic: 'Banking', fact: 'Basel III norms require banks to maintain a minimum Capital Adequacy Ratio (CAR) of 8%.', emoji: '🏦' },
    { topic: 'History', fact: 'The Jallianwala Bagh massacre took place on April 13, 1919, in Amritsar.', emoji: '🕊️' },
    { topic: 'Geography', fact: 'Meghalaya\'s Mawsynram receives the highest average annual rainfall in the world.', emoji: '🌧️' },
    { topic: 'General Awareness', fact: 'Chess was invented in India, originally called "Chaturanga" during the Gupta Empire.', emoji: '♟️' },
    { topic: 'Economics', fact: 'India\'s first Five Year Plan (1951-56) was based on the Harrod-Domar Model.', emoji: '📋' },
    { topic: 'Banking', fact: 'SBI is the oldest commercial bank in India, originally founded as the Bank of Calcutta in 1806.', emoji: '🏛️' },
    { topic: 'Polity', fact: 'Fundamental Duties were added to the Constitution by the 42nd Amendment Act, 1976.', emoji: '📖' },
    { topic: 'Science', fact: 'Aryabhata, India\'s first satellite, was launched on April 19, 1975.', emoji: '🛰️' },
    { topic: 'General Awareness', fact: 'Kumbh Mela is the largest peaceful gathering in the world, recognized by UNESCO.', emoji: '🙏' },
    { topic: 'History', fact: 'The Indian National Congress was founded in 1885 by A.O. Hume.', emoji: '🏛️' },
];

export function getDailyDidYouKnowCards(count = 3) {
    const today = todayIST();
    const seed = today.split('-').reduce((a, b) => a + parseInt(b, 10), 0);
    const shuffled = [...DYK_FACTS].sort((a, b) => {
        const ha = ((seed * 31 + DYK_FACTS.indexOf(a)) % 997);
        const hb = ((seed * 31 + DYK_FACTS.indexOf(b)) % 997);
        return ha - hb;
    });
    return shuffled.slice(0, count).map((card, i) => ({
        _id: `dyk_${today}_${i}`,
        _type: 'DID_YOU_KNOW',
        topic: card.topic,
        fact: card.fact,
        emoji: card.emoji,
    }));
}

// ─── Quick Polls ("Who's Smarter?") ─────────────────────────────────────────

const POLL_TEMPLATES = [
    { question: 'Which is harder to crack?', optionA: 'SBI PO', optionB: 'IBPS PO' },
    { question: 'Better study time?', optionA: 'Early Morning', optionB: 'Late Night' },
    { question: 'Which section is toughest?', optionA: 'Quantitative Aptitude', optionB: 'Reasoning' },
    { question: 'Which exam is tougher?', optionA: 'SSC CGL', optionB: 'Bank PO' },
    { question: 'Best way to revise?', optionA: 'Mock Tests', optionB: 'Notes Reading' },
    { question: 'Most scoring section?', optionA: 'English', optionB: 'General Awareness' },
    { question: 'Which is more useful?', optionA: 'Speed', optionB: 'Accuracy' },
    { question: 'Study method?', optionA: 'Group Study', optionB: 'Self Study' },
    { question: 'Which subject do you fear most?', optionA: 'Maths', optionB: 'English' },
    { question: 'Better career path?', optionA: 'Government Job', optionB: 'Private Sector' },
];

export function getDailyPoll() {
    const today = todayIST();
    const seed = today.split('-').reduce((a, b) => a + parseInt(b, 10), 0);
    const idx = seed % POLL_TEMPLATES.length;
    const poll = POLL_TEMPLATES[idx];
    return {
        _id: `poll_${today}`,
        _type: 'QUICK_POLL',
        question: poll.question,
        optionA: poll.optionA,
        optionB: poll.optionB,
        votesA: 0,
        votesB: 0,
    };
}

// ─── "Friends Posted Today" Card ────────────────────────────────────────────

export async function getFriendsPostedToday(userId) {
    const cacheKey = `feed_friends_today_${userId}`;
    const cached = getCachedFeed(cacheKey);
    if (cached !== undefined) return cached;

    const user = await User.findById(userId).select('following').lean();
    if (!user?.following?.length) {
        setCachedFeed(cacheKey, []);
        return [];
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const followingIds = user.following.filter((id) => mongoose.Types.ObjectId.isValid(id));

    const authorRows = await Post.aggregate([
        {
            $match: {
                author: { $in: followingIds },
                createdAt: { $gte: today },
                isDeleted: { $ne: true },
                isHidden: { $ne: true },
            },
        },
        { $sort: { createdAt: -1 } },
        { $group: { _id: '$author', latestAt: { $first: '$createdAt' } } },
        { $sort: { latestAt: -1 } },
        { $limit: 10 },
    ]);

    if (!authorRows.length) {
        setCachedFeed(cacheKey, []);
        return [];
    }

    const authorIds = authorRows.map((r) => r._id);
    const friends = await User.find({
        _id: { $in: authorIds },
        accountDeletedAt: null,
    })
        .select('name photoUrl userId')
        .lean();

    const orderMap = new Map(authorIds.map((id, i) => [String(id), i]));
    friends.sort(
        (a, b) => (orderMap.get(String(a._id)) ?? 99) - (orderMap.get(String(b._id)) ?? 99),
    );

    const result = friends.map((f) => ({
        _id: f._id,
        name: f.name,
        photoUrl: f.photoUrl,
        userId: f.userId,
    }));

    setCachedFeed(cacheKey, result);
    return result;
}

// ─── Study Buddy Match ──────────────────────────────────────────────────────

export async function getStudyBuddyMatch(userId) {
    const cacheKey = `feed_buddy_${userId}`;
    const cached = getCachedFeed(cacheKey);
    if (cached !== undefined) return cached;

    const user = await User.findById(userId).select('targetExams following blockedUsers').lean();
    if (!user?.targetExams?.length) return [];

    const excludeIds = [
        userId,
        ...(user.following || []),
        ...(user.blockedUsers || []),
    ];

    const buddies = await User.find({
        _id: { $nin: excludeIds },
        targetExams: { $in: user.targetExams },
        accountDeletedAt: null,
    })
        .select('name photoUrl targetExams bio userId feedXp feedLevel')
        .limit(5)
        .lean();

    const result = buddies.map(b => {
        const shared = (b.targetExams || []).filter(e => user.targetExams.includes(e));
        return {
            _id: b._id,
            name: b.name,
            photoUrl: b.photoUrl,
            bio: b.bio,
            userId: b.userId,
            xp: b.feedXp || 0,
            level: b.feedLevel || 1,
            sharedExams: shared,
        };
    });

    setCachedFeed(cacheKey, result);
    return result;
}

// ─── Study Buddy Connect (follow + FCM) ─────────────────────────────────────

export async function connectStudyBuddy(currentUserId, targetId) {
    const rawTarget = String(targetId || "").trim();
    if (!rawTarget) {
        return { ok: false, status: 400, message: "Buddy user id required." };
    }

    const [currentUser, targetUser] = await Promise.all([
        User.findById(currentUserId)
            .select("name photoUrl following blockedUsers targetExams")
            .lean(),
        User.findById(rawTarget)
            .select("+fcmToken +fcmTokens name followers blockedUsers targetExams accountDeletedAt")
            .lean(),
    ]);

    if (!currentUser) {
        return { ok: false, status: 401, message: "Session invalid. Please log in again." };
    }
    if (!targetUser || isDeletedAccount(targetUser)) {
        return { ok: false, status: 404, message: "Study buddy not found." };
    }

    const targetObjId = targetUser._id.toString();
    if (String(currentUserId) === targetObjId) {
        return { ok: false, status: 400, message: "You cannot connect with yourself." };
    }

    if (targetUser.blockedUsers?.some((id) => id.toString() === String(currentUserId))) {
        return { ok: false, status: 403, message: "Action not allowed." };
    }

    const alreadyFollowing = (currentUser.following || []).some(
        (id) => id.toString() === targetObjId,
    );

    if (!alreadyFollowing) {
        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { $addToSet: { following: targetUser._id } }),
            User.findByIdAndUpdate(targetUser._id, { $addToSet: { followers: currentUserId } }),
        ]);
        void syncYoloFollowEdge(currentUserId, targetObjId);
    }

    const sharedExams = (targetUser.targetExams || []).filter((e) =>
        (currentUser.targetExams || []).includes(e),
    );
    const examLabel = sharedExams.slice(0, 2).join(", ") || "the same exams";

    await bufferNotification({
        recipient: targetUser._id,
        sender: currentUserId,
        type: "follow",
        message: `${currentUser.name} connected as your study buddy (${examLabel})`,
        link: `/profile/${currentUserId}`,
    }).catch(() => {});

    void pushEngagementToUserIds(
        [targetUser._id],
        studyBuddyConnectPayload(
            {
                _id: currentUserId,
                name: currentUser.name,
                photoUrl: resolveUserPhotoUrl(currentUser.photoUrl),
            },
            sharedExams,
        ),
        { actorId: String(currentUserId) },
    ).catch(() => {});

    deleteCachedFeed(`feed_buddy_${currentUserId}`);
    deleteCachedFeed(`feed_buddy_${targetObjId}`);

    return {
        ok: true,
        status: 200,
        message: alreadyFollowing ? "Already connected." : "Study buddy connected!",
        isFollowing: true,
        alreadyFollowing,
        sharedExams,
    };
}

// ─── Weekly Rank Stats ──────────────────────────────────────────────────────

export async function getWeeklyRankStats(userId) {
    const user = await User.findById(userId).select('feedStreak name').lean();
    if (!user) return null;

    const window = getWeeklyTopperWindow();
    const { dateKeys: weekKeys, mondayKey, period, phase } = window;
    const oid = new mongoose.Types.ObjectId(userId);

    const [myAgg, leaderboard] = await Promise.all([
        StudyDailyLog.aggregate([
            { $match: { userId: oid, dateKey: { $in: weekKeys } } },
            {
                $group: {
                    _id: null,
                    xp: { $sum: "$xpEarned" },
                    mcq: { $sum: "$mcqDone" },
                },
            },
        ]),
        StudyDailyLog.aggregate([
            { $match: { dateKey: { $in: weekKeys }, ...ACTIVE_LOG_MATCH } },
            {
                $group: {
                    _id: "$userId",
                    xp: { $sum: "$xpEarned" },
                    mcq: { $sum: "$mcqDone" },
                },
            },
        ]),
    ]);

    const weekXp = myAgg[0]?.xp || 0;
    const weekMcq = myAgg[0]?.mcq || 0;
    const activeBoard = leaderboard.filter((r) => (r.xp || 0) > 0 || (r.mcq || 0) > 0);
    const totalUsers = activeBoard.length;
    const sortedBoard = [...activeBoard].sort((a, b) => {
        const xpDiff = (b.xp || 0) - (a.xp || 0);
        if (xpDiff !== 0) return xpDiff;
        return (b.mcq || 0) - (a.mcq || 0);
    });
    const rankIndex = sortedBoard.findIndex((r) => String(r._id) === String(userId));
    const rank = rankIndex >= 0 ? rankIndex + 1 : null;
    const usersAbove = rank != null ? rank - 1 : sortedBoard.length;
    const percentile = totalUsers > 0 && rank != null
        ? Math.max(1, Math.round(((totalUsers - usersAbove) / totalUsers) * 100))
        : (weekXp > 0 || weekMcq > 0 ? 100 : 0);

    return {
        name: user.name,
        xp: weekXp,
        mcqWeek: weekMcq,
        streak: user.feedStreak || 0,
        percentile,
        totalUsers,
        rank: weekXp > 0 || weekMcq > 0 ? rank : null,
        period,
        phase,
        weekKey: mondayKey,
    };
}

// ─── Poll Vote Storage (in-memory for 1GB server — resets on restart) ───────
const pollVotes = new Map();

export function votePoll(pollId, option, userId) {
    const key = `${pollId}_${userId}`;
    if (pollVotes.has(key)) return { alreadyVoted: true, vote: pollVotes.get(key) };
    pollVotes.set(key, option);

    const countsKey = `${pollId}_counts`;
    const counts = pollVotes.get(countsKey) || { A: 0, B: 0 };
    if (option === 'A') counts.A += 1;
    else counts.B += 1;
    pollVotes.set(countsKey, counts);

    return { alreadyVoted: false, vote: option, counts };
}

export function getPollCounts(pollId) {
    const countsKey = `${pollId}_counts`;
    return pollVotes.get(countsKey) || { A: 0, B: 0 };
}

// ─── Trending Hashtags ──────────────────────────────────────────────────────

const TRENDING_TAGS = [
    'Banking', 'SSC', 'Railway', 'IBPS', 'SBI',
    'CurrentAffairs', 'Maths', 'English', 'Reasoning', 'GK',
];

export function getTrendingHashtags() {
    const today = todayIST();
    const seed = today.split('-').reduce((a, b) => a + parseInt(b, 10), 0);
    const shuffled = [...TRENDING_TAGS].sort((a, b) => {
        const ha = ((seed * 17 + TRENDING_TAGS.indexOf(a)) % 53);
        const hb = ((seed * 17 + TRENDING_TAGS.indexOf(b)) % 53);
        return ha - hb;
    });
    return shuffled.slice(0, 5);
}
