import redis from "../config/redis.js";

const APP_SECRET = process.env.APP_SECRET || "AIPC_TITAN_SALT_V1";
const ENV = process.env.NODE_ENV || "production";
const REDIS_VERSION = "v1";

// 1. Redis Key Generator
export const generateKey = (type, id) => `aipc:${ENV}:${REDIS_VERSION}:${type}:${id}`;

// 2. Deterministic Shuffle (Anti-Cheat)
export const getDeterministicShuffle = (array, seedPrefix) => {
    if (!array || !Array.isArray(array) || array.length <= 1) return array || [];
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

// 3. Sanitizer (String ID & Answer Removal)
export const sanitizeForStudent = (data) => {
    if (!data) return null;
    const cleanQuestion = (q) => {
        if (!q || !q._id) return null;
        return {
            _id: q._id.toString(), // Force String
            text: q.text || "Missing Text",
            textHindi: q.textHindi || "",
            image: q.image || "",
            type: q.type || "MCQ",
            topic: q.topic || "General",
            difficulty: q.difficulty || "Medium",
            options: (q.options || []).map(o => ({
                id: o.id,
                text: o.text || "",
                textHindi: o.textHindi || "",
                image: o.image || ""
            }))
        };
    };

    if (Array.isArray(data)) return data.map(cleanQuestion).filter(Boolean);

    return {
        _id: data._id ? data._id.toString() : "",
        title: data.title,
        slug: data.slug,
        config: data.config,
        sections: (data.sections || []).map(s => ({
            name: s.name,
            instructions: s.instructions,
            questions: (s.questions || []).map(cleanQuestion).filter(Boolean)
        }))
    };
};

// 4. Cache Purge
export const purgeCache = async (pattern) => {
    if (!redis || !pattern || pattern.includes('*')) return;
    const scopedPattern = `aipc:${ENV}:${REDIS_VERSION}:${pattern}*`; 
    let cursor = '0';
    try {
        do {
            const [next, keys] = await redis.scan(cursor, 'MATCH', scopedPattern, 'COUNT', 100);
            cursor = next;
            if (keys?.length) await redis.del(keys);
        } while (cursor !== '0');
    } catch (e) { console.error("[Cache] Purge Error:", e.message); }
};
