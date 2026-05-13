import QuestionBank from "../../models/QuestionBank.js";
import redis from "../../config/redis.js";

const LIST_BANKS_KEY = "aipc:cache:banks:published";
const LIST_BANKS_TTL = 300;

export const getBankData = async (id, isAdmin) => {
    const query = id.match(/^[0-9a-fA-F]{24}$/) ? { _id: id } : { slug: id };
    const bank = QuestionBank.findOne(query);
    if (isAdmin) bank.select("+sections.questions.options.isCorrect");
    return await bank.lean();
};

export const updateBankData = async (id, payload) => {
    try { await redis.del(LIST_BANKS_KEY); } catch {}
    return await QuestionBank.findByIdAndUpdate(id, { $set: payload }, { new: true });
};

export const deleteBankData = async (id) => {
    try { await redis.del(LIST_BANKS_KEY); } catch {}
    return await QuestionBank.findByIdAndDelete(id);
};

export const listBanks = async () => {
    try {
        const cached = await redis.get(LIST_BANKS_KEY);
        if (cached) return JSON.parse(cached);
    } catch {}

    // Platform catalogue only — do not return every tenant’s published banks (use main /banks APIs with auth).
    const banks = await QuestionBank.find({ isPublished: true, isActive: true, isGlobal: true })
        .select("title slug category config createdAt")
        .sort({ createdAt: -1 })
        .lean();

    try { await redis.set(LIST_BANKS_KEY, JSON.stringify(banks), "EX", LIST_BANKS_TTL); } catch {}
    return banks;
};
