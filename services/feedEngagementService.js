/**
 * Feed Engagement Service — streak, XP, topper spotlight, DYK cards, polls, buddy match.
 * All operations are lightweight (single-doc updates, cached queries) for 1GB RAM hosts.
 */
import User from "../models/userModel.js";
import { getCachedFeed, setCachedFeed } from "./cacheService.js";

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

// ─── Streak ─────────────────────────────────────────────────────────────────

export async function checkInStreak(userId) {
    const today = todayIST();
    const user = await User.findById(userId).select('feedStreak feedStreakLastDate feedXp feedLevel').lean();
    if (!user) return null;

    if (user.feedStreakLastDate === today) {
        const { level, name } = levelFromXp(user.feedXp || 0);
        return { streak: user.feedStreak, alreadyCheckedIn: true, xp: user.feedXp, level, levelName: name };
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

    return { streak: newStreak, alreadyCheckedIn: false, xpGained: streakXpBonus, xp: newXp, level, levelName: name };
}

export async function getStreakInfo(userId) {
    const user = await User.findById(userId).select('feedStreak feedStreakLastDate feedXp feedLevel feedMilestones').lean();
    if (!user) return null;
    const { level, name } = levelFromXp(user.feedXp || 0);
    const nextLevelXp = LEVEL_THRESHOLDS[level] || LEVEL_THRESHOLDS[LEVEL_THRESHOLDS.length - 1];
    const currentLevelXp = LEVEL_THRESHOLDS[level - 1] || 0;
    return {
        streak: user.feedStreak || 0,
        lastDate: user.feedStreakLastDate || '',
        xp: user.feedXp || 0,
        level,
        levelName: name,
        nextLevelXp,
        currentLevelXp,
        progress: nextLevelXp > currentLevelXp ? (user.feedXp - currentLevelXp) / (nextLevelXp - currentLevelXp) : 1,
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
    return { xp: newXp, xpGained: xpGain, level, levelName: name, levelUp: level > oldLevel, milestones };
}

// ─── Topper of the Day ──────────────────────────────────────────────────────

export async function getTopperOfTheDay() {
    const cacheKey = 'feed_topper_of_day';
    const cached = getCachedFeed(cacheKey);
    if (cached !== undefined) return cached;

    const topUsers = await User.find({ feedXp: { $gt: 0 } })
        .sort({ feedXp: -1 })
        .limit(3)
        .select('name photoUrl feedXp feedLevel feedStreak bio userId')
        .lean();

    const result = topUsers.map(u => ({
        _id: u._id,
        name: u.name,
        photoUrl: u.photoUrl,
        xp: u.feedXp,
        level: u.feedLevel,
        streak: u.feedStreak,
        bio: u.bio,
        userId: u.userId,
        levelName: levelFromXp(u.feedXp || 0).name,
    }));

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
    if (!user?.following?.length) return [];

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const friends = await User.find({
        _id: { $in: user.following },
        lastActive: { $gte: today },
    })
        .select('name photoUrl userId')
        .limit(10)
        .lean();

    const result = friends.map(f => ({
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

// ─── Weekly Rank Stats ──────────────────────────────────────────────────────

export async function getWeeklyRankStats(userId) {
    const user = await User.findById(userId).select('feedXp feedLevel feedStreak name').lean();
    if (!user) return null;

    const totalUsers = await User.countDocuments({ feedXp: { $gt: 0 } });
    const usersAbove = await User.countDocuments({ feedXp: { $gt: user.feedXp || 0 } });
    const percentile = totalUsers > 0 ? Math.round(((totalUsers - usersAbove) / totalUsers) * 100) : 100;

    return {
        name: user.name,
        xp: user.feedXp || 0,
        level: user.feedLevel || 1,
        streak: user.feedStreak || 0,
        percentile,
        totalUsers,
        rank: usersAbove + 1,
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
