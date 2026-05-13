import redis from "../../config/redis.js";
import QuestionBank from "../../models/QuestionBank.js";

const APP_SECRET = process.env.APP_SECRET || "AIPC_TITAN_SALT";
const ENV = process.env.NODE_ENV || "production";

// 🎲 Helper: Deterministic Shuffle
const getDeterministicShuffle = (array, seedPrefix) => {
    if (!array || array.length <= 1) return array || [];
    const arr = [...array];
    const complexSeed = `${seedPrefix}:${APP_SECRET}`;
    
    let seed = 0;
    for (let i = 0; i < complexSeed.length; i++) {
        seed = (seed << 5) - seed + complexSeed.charCodeAt(i);
        seed |= 0;
    }
    const rng = () => {
        seed = (seed * 9301 + 49297) % 233280;
        return seed / 233280;
    };
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
};

// 🚀 Core Service: Get Practice Batch
export const generatePracticeBatch = async (studentId, bankIdOrSlug, count) => {
    // 1. Fetch Bank
    const bank = await QuestionBank.findOne({ 
        $or: [{ _id: bankIdOrSlug.match(/^[0-9a-fA-F]{24}$/) ? bankIdOrSlug : null }, { slug: bankIdOrSlug }] 
    }).lean();
    
    if (!bank) throw new Error("Bank Not Found");

    // 2. Redis Session Check
    const sessionKey = `aipc:${ENV}:practice:${studentId}:${bank._id}`;
    const allQs = (bank.sections || []).flatMap(s => s.questions || []);
    
    let seenIds = [];
    try { if (redis) seenIds = await redis.smembers(sessionKey); } catch (e) {}

    const unseen = allQs.filter(q => !seenIds.includes(q._id.toString()));

    if (unseen.length === 0) return { finished: true };

    // 3. Shuffle & Select
    const batch = getDeterministicShuffle(unseen, `${studentId}:${bank._id}`).slice(0, count);
    
    const processedBatch = batch.map(q => ({
        ...q,
        options: getDeterministicShuffle(q.options, `${studentId}:${q._id}`)
    }));

    // 4. Update Redis
    if (redis && batch.length > 0) {
        await redis.sadd(sessionKey, ...batch.map(q => q._id.toString()));
        await redis.expire(sessionKey, 86400); // 24 hours
    }

    return { finished: false, questions: processedBatch, title: bank.title };
};

export const resetHistory = async (studentId, bankId) => {
    const bank = await QuestionBank.findOne({ 
        $or: [{ _id: bankId.match(/^[0-9a-fA-F]{24}$/) ? bankId : null }, { slug: bankId }] 
    }).select("_id");

    if (redis && bank) {
        await redis.del(`aipc:${ENV}:practice:${studentId}:${bank._id}`);
    }
    return true;
};
