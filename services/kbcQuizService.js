/**
 * Quiz Ladder — daily non-repeating question set from R2/Mongo bank + AI Examiner waterfall.
 * R2 banks: Mongo holds only metadata (title, tags, fileUrl); questions load from gzip JSON on R2.
 */

import crypto from 'crypto';
import mongoose from 'mongoose';
import zlib from 'zlib';
import { promisify } from 'util';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import QuestionBank from '../models/QuestionBank.js';
import MarketplaceBankPurchase from '../models/MarketplaceBankPurchase.js';
import BankPurchase from '../models/BankPurchase.js';
import UserKbcProgress from '../models/UserKbcProgress.js';
import { getRedisClient } from '../config/redis.js';
import { runKbcAiExaminerWaterfall, parseKbcJsonArray } from './kbcAiExaminerWaterfall.js';

const gunzip = promisify(zlib.gunzip);

const LADDER_COUNT = 15;
const R2_BUCKET = process.env.R2_BUCKET_NAME;
const SEEN_CAP = 3500;

const r2 = (process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY)
    ? new S3Client({
        region: 'auto',
        endpoint: process.env.R2_ENDPOINT,
        credentials: {
            accessKeyId: process.env.R2_ACCESS_KEY_ID,
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
    })
    : null;

function getIstYmd() {
    const now = new Date();
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(now.getTime() + IST_OFFSET_MS);
    const y = nowIST.getUTCFullYear();
    const m = String(nowIST.getUTCMonth() + 1).padStart(2, '0');
    const d = String(nowIST.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function fpQuestion(q) {
    if (q?._id) return `id:${String(q._id)}`;
    const t = (q?.text || q?.questionText || q?.question || '').trim();
    const a = (q?.options?.[0]?.text || q?.options?.[0] || '').trim();
    const h = crypto.createHash('sha256').update(`${t}|${a}`).digest('hex').slice(0, 24);
    return `h:${h}`;
}

function flattenBank(bank) {
    let qs = [];
    if (Array.isArray(bank?.questions) && bank.questions.length) qs = [...bank.questions];
    if (Array.isArray(bank?.sections)) {
        qs = [...qs, ...bank.sections.flatMap((s) => s.questions || [])];
    }
    return qs;
}

function normalizeQuestionsPayload(parsed) {
    if (Array.isArray(parsed)) return { questions: parsed, sections: [] };
    if (parsed && typeof parsed === 'object') {
        return {
            questions: Array.isArray(parsed.questions) ? parsed.questions : [],
            sections: Array.isArray(parsed.sections) ? parsed.sections : [],
        };
    }
    return { questions: [], sections: [] };
}

async function fetchQuestionsFromR2(fileUrl) {
    if (!r2) throw new Error('R2 not configured');
    const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
    if (!keyMatch) throw new Error(`Bad fileUrl: ${fileUrl}`);
    const fileKey = keyMatch[0];
    const isGzipped = fileKey.endsWith('.json.gz');
    const altKey = isGzipped ? fileKey.replace(/\.gz$/, '') : `${fileKey}.gz`;
    const keysToTry = [fileKey, altKey];
    let rawBuffer = null;
    let usedKey = null;
    for (const key of keysToTry) {
        try {
            const response = await r2.send(new GetObjectCommand({
                Bucket: R2_BUCKET,
                Key: key,
            }));
            const chunks = [];
            for await (const chunk of response.Body) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            rawBuffer = Buffer.concat(chunks);
            usedKey = key;
            break;
        } catch (err) {
            if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) continue;
            throw err;
        }
    }
    if (!rawBuffer) throw new Error('R2 key not found');
    let jsonBuffer = rawBuffer;
    if (usedKey.endsWith('.gz')) {
        jsonBuffer = await gunzip(rawBuffer);
    }
    const parsed = JSON.parse(jsonBuffer.toString('utf-8'));
    return normalizeQuestionsPayload(parsed);
}

const DIFF_MAP = {
    easy: new Set(['Easy', 'easy']),
    medium: new Set(['Moderate', 'Medium', 'medium']),
    hard: new Set(['Hard', 'Expert', 'hard']),
};

function matchesDifficulty(q, difficulty) {
    if (!difficulty) return true;
    const d = String(difficulty).toLowerCase();
    const set = DIFF_MAP[d];
    if (!set) return true;
    const qd = (q.difficulty || 'Moderate').toString();
    return set.has(qd);
}

function normalizeToClient(q, idx) {
    const text = (q.text || q.questionText || q.question || '').trim();
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts.map((o) => {
        if (typeof o === 'string') return o.trim();
        return (o?.text || o?.label || '').trim();
    }).filter(Boolean);
    if (options.length < 4 || !text) return null;
    let answer = 0;
    const correctIdx = rawOpts.findIndex((o) => {
        if (typeof o === 'object' && o && 'isCorrect' in o) return !!o.isCorrect;
        return false;
    });
    if (correctIdx >= 0) answer = correctIdx;
    else if (typeof q.correctIndex === 'number') answer = q.correctIndex;
    else if (typeof q.answerIndex === 'number') answer = q.answerIndex;
    if (answer < 0 || answer > 3) answer = 0;
    return {
        _fp: fpQuestion(q),
        question: text,
        options: options.slice(0, 4),
        answer,
        __order: idx,
    };
}

/** Seeded shuffle (deterministic daily variety). */
function seededShuffle(arr, seedStr) {
    const seed = crypto.createHash('sha256').update(seedStr).digest();
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = (seed[i % seed.length] + seed[(i * 7) % seed.length] + i) % (i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function toObjectId(id) {
    if (!mongoose.isValidObjectId(id)) return null;
    return new mongoose.Types.ObjectId(String(id));
}

async function getSeenSet(userId, bankId) {
    const uid = toObjectId(userId);
    const bid = toObjectId(bankId);
    if (!uid || !bid) return new Set();
    const row = await UserKbcProgress.findOne({ userId: uid, bankId: bid }).lean();
    return new Set((row?.seenQuestionIds || []).map(String));
}

export async function clearKbcProgress(userId, bankId) {
    const uid = toObjectId(userId);
    const bid = toObjectId(bankId);
    if (!uid || !bid) return { ok: false };
    await UserKbcProgress.updateOne(
        { userId: uid, bankId: bid },
        { $set: { seenQuestionIds: [] } },
        { upsert: true }
    );
    const redis = getRedisClient('critical');
    const istYmd = getIstYmd();
    if (redis) {
        try {
            await redis.del(`kbc:daybundle:${userId}:${bankId}:${istYmd}`);
            await redis.del(`kbc:replay:${userId}:${bankId}`);
        } catch (_) { /* ignore */ }
    }
    return { ok: true };
}

async function appendSeenIds(userId, bankId, fps) {
    const uid = toObjectId(userId);
    const bid = toObjectId(bankId);
    if (!uid || !bid || !fps?.length) return;
    const row = await UserKbcProgress.findOne({ userId: uid, bankId: bid }).lean();
    const merged = [...new Set([...(row?.seenQuestionIds || []), ...fps.map(String)])];
    const trimmed = merged.length > SEEN_CAP ? merged.slice(-SEEN_CAP) : merged;
    await UserKbcProgress.updateOne(
        { userId: uid, bankId: bid },
        { $set: { seenQuestionIds: trimmed } },
        { upsert: true }
    );
}

/** Rows from AI waterfall → client questions; unique fps vs seen. */
function parsedRowsToQuestions(parsedRows, seen, startIdx) {
    const out = [];
    if (!Array.isArray(parsedRows)) return out;
    for (let i = 0; i < parsedRows.length; i++) {
        const row = parsedRows[i];
        const opts = Array.isArray(row.options) ? row.options.map((x) => String(x || '').trim()).filter(Boolean) : [];
        if (opts.length < 4) continue;
        let stem = String(row.question || row.text || '').trim();
        const note = String(row.explanation || row.pyqNote || '').trim();
        const hint = String(row.hint || '').trim();
        const metaParts = [];
        if (hint) metaParts.push(`💡 Hint: ${hint.length > 200 ? `${hint.slice(0, 197)}...` : hint}`);
        if (note) metaParts.push(`📚 ${note.length > 400 ? `${note.slice(0, 397)}...` : note}`);
        if (metaParts.length) stem = `${stem}\n\n${metaParts.join('\n')}`;
        const q = {
            text: stem,
            options: opts.slice(0, 4).map((t) => ({ text: t, isCorrect: false })),
            difficulty: 'Moderate',
        };
        const ci = Number.isFinite(row.correctAnswer) ? Math.max(0, Math.min(3, Math.floor(row.correctAnswer))) : 0;
        q.options[ci].isCorrect = true;
        const n = normalizeToClient(q, startIdx + out.length);
        if (!n) continue;
        if (seen.has(n._fp)) continue;
        n._fp = `ai:${getIstYmd()}:${crypto.randomBytes(5).toString('hex')}:${out.length}`;
        out.push(n);
    }
    return out;
}

export async function generateQuestionsAiWaterfall({
    count,
    syllabusText,
    bankTitle,
    seen,
    mode = 'ladder',
}) {
    const isDailyRankMode = mode === 'ca' || mode === 'gk';
    // Groq free tier caps ~6000 TPM — batch CA/GK so prompts stay under limit.
    const batchSize = isDailyRankMode ? 7 : Math.min(18, count + 4);
    let attempts = 0;
    const acc = [];
    const localSeen = new Set(seen);
    const maxAttempts = isDailyRankMode ? 10 : 5;

    while (acc.length < count && attempts < maxAttempts) {
        attempts += 1;
        const remaining = count - acc.length;
        const need = isDailyRankMode
            ? Math.min(batchSize, remaining + 2)
            : Math.min(18, count + 4);
        let text;
        try {
            text = await runKbcAiExaminerWaterfall({
                syllabusText: syllabusText || 'General competitive exam mix',
                count: need,
                bankTitle: bankTitle || '',
                mode,
            });
        } catch (e) {
            console.warn('[kbcQuizService] AI waterfall', e?.message);
            if (isDailyRankMode && acc.length >= 10) break;
            if (!isDailyRankMode) break;
            continue;
        }
        const parsed = parseKbcJsonArray(text);
        const chunk = parsedRowsToQuestions(parsed, localSeen, acc.length);
        for (const q of chunk) {
            if (acc.length >= count) break;
            localSeen.add(q._fp);
            acc.push(q);
        }
    }
    return acc.slice(0, count);
}

export async function loadBankDocument(bankId, { userId } = {}) {
    const query = mongoose.isValidObjectId(bankId)
        ? { _id: new mongoose.Types.ObjectId(bankId) }
        : { slug: bankId };

    /** Metadata-only from Mongo for R2 banks; questions load from `fileUrl` (gzip JSON). */
    const meta = await QuestionBank.collection.findOne(query, {
        projection: {
            fileUrl: 1,
            title: 1,
            tags: 1,
            paidConfig: 1,
            createdBy: 1,
        },
    });
    if (!meta) return null;

    const bank = {
        ...meta,
        questions: [],
        sections: [],
    };

    if (meta.fileUrl) {
        try {
            const r2Data = await fetchQuestionsFromR2(meta.fileUrl);
            bank.questions = r2Data.questions || [];
            bank.sections = r2Data.sections || [];
        } catch (e) {
            console.warn('[kbcQuizService] R2 load failed', e?.message);
        }
    } else {
        const rest = await QuestionBank.collection.findOne(query, {
            projection: { questions: 1, sections: 1 },
        });
        bank.questions = rest?.questions || [];
        bank.sections = rest?.sections || [];
    }

    const creatorId = String(bank.createdBy || '');
    const uid = userId ? String(userId) : '';
    const isOwner = uid && creatorId && uid === creatorId;
    if (bank.paidConfig?.isPaid && !isOwner && uid) {
        const [marketplacePurchase, currencyUnlock] = await Promise.all([
            MarketplaceBankPurchase.findOne({ bankId: bank._id, buyerId: uid }).lean(),
            BankPurchase.findOne({ bankId: bank._id, userId: uid }).lean(),
        ]);
        const hasPurchased = !!(marketplacePurchase || currencyUnlock);
        if (!hasPurchased) {
            const freeCount = bank.paidConfig.freePreviewCount || 10;
            bank.questions = (bank.questions || []).slice(0, freeCount);
            bank.sections = [];
        }
    }

    return bank;
}

async function saveReplayBundle(userId, bankId, payload) {
    const redis = getRedisClient('critical');
    if (!redis) return;
    try {
        await redis.set(
            `kbc:replay:${userId}:${bankId}`,
            JSON.stringify(payload),
            'EX',
            7 * 24 * 3600
        );
    } catch (e) {
        console.warn('[kbcQuizService] replay set', e?.message);
    }
}

/**
 * Build or return cached daily 15-question bundle for Quiz Ladder.
 */
export async function getOrBuildDailyLadderQuestions({
    userId,
    bankId,
    category = 'gk',
    difficulty = 'medium',
    examYear = new Date().getFullYear(),
    customSyllabus = '',
    replayLastBundle = false,
    mode = 'ladder',
}) {
    const redis = getRedisClient('critical');
    const istYmd = getIstYmd();
    const quizMode = String(mode || 'ladder').toLowerCase();
    const isDailyRankMode = quizMode === 'ca' || quizMode === 'gk';
    const rankCategory = quizMode === 'gk' ? 'gk' : String(category || 'gk').toLowerCase();

    // ── Daily CA / GK — one shared AI bank per IST date (all users, no repeat) ──
    if (isDailyRankMode) {
        const { getOrBuildSharedDailyBank } = await import('./kbcDailySharedBankService.js');
        const shared = await getOrBuildSharedDailyBank({
            mode: quizMode,
            category: rankCategory,
        });
        return {
            questions: shared.questions || [],
            source: shared.source || 'shared',
            istYmd: shared.istYmd || istYmd,
            bankTitle: shared.bankTitle || '',
            mode: quizMode,
        };
    }

    const bundleKey = `kbc:daybundle:${userId}:${bankId}:${istYmd}`;
    const syllabus = String(customSyllabus || '').trim();

    if (replayLastBundle && redis) {
        try {
            const raw = await redis.get(`kbc:replay:${userId}:${bankId}`);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed?.questions) && parsed.questions.length >= 10) {
                    const stripped = parsed.questions.map(({ _fp, ...r }) => r);
                    return {
                        questions: stripped,
                        source: 'replay',
                        istYmd,
                        bankTitle: parsed.bankTitle || '',
                    };
                }
            }
        } catch (_) { /* build fresh */ }
    }

    let cached;
    if (redis) {
        try {
            cached = await redis.get(bundleKey);
        } catch (e) {
            console.warn('[kbcQuizService] redis get bundle', e?.message);
        }
    }
    if (cached) {
        try {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed?.questions) && parsed.questions.length >= 10) {
                const stripped = parsed.questions.map(({ _fp, ...r }) => r);
                return {
                    questions: stripped,
                    source: 'cache',
                    istYmd,
                    bankTitle: parsed.bankTitle || '',
                    mode: quizMode,
                };
            }
        } catch (_) { /* rebuild */ }
    }

    const bank = await loadBankDocument(bankId, { userId });
    if (!bank) {
        return { questions: [], source: 'none', error: 'BANK_NOT_FOUND' };
    }

    const seen = await getSeenSet(userId, bankId);

    let picked = [];

    if (syllabus.length >= 12 && (category === 'others' || category === 'other')) {
        picked = await generateQuestionsAiWaterfall({
            count: LADDER_COUNT,
            syllabusText: syllabus,
            bankTitle: bank.title || '',
            seen,
        });
    } else {
        let flat = flattenBank(bank).filter((q) => (q.type || 'MCQ') === 'MCQ');
        flat = flat.filter((q) => matchesDifficulty(q, difficulty));
        let pool = flat.filter((q) => !seen.has(fpQuestion(q)));
        const seed = `${userId}:${bankId}:${istYmd}:${category}`;
        pool = seededShuffle(pool, seed);
        picked = pool.slice(0, LADDER_COUNT).map((q, i) => normalizeToClient(q, i)).filter(Boolean);

        if (picked.length < LADDER_COUNT) {
            const syllabusFallback = [bank.title, ...(bank.tags || []), category, String(examYear)]
                .filter(Boolean)
                .join('; ');
            const need = LADDER_COUNT - picked.length;
            const more = await generateQuestionsAiWaterfall({
                count: need,
                syllabusText: syllabus || syllabusFallback,
                bankTitle: bank.title || '',
                seen: new Set([...seen, ...picked.map((p) => p._fp)]),
            });
            picked = [...picked, ...more].slice(0, LADDER_COUNT);
        }
    }

    picked = picked.slice(0, LADDER_COUNT);

    const payload = {
        questions: picked,
        fingerprints: picked.map((q) => q._fp),
        bankTitle: bank.title || '',
        istYmd,
    };

    if (redis) {
        try {
            await redis.set(bundleKey, JSON.stringify(payload), 'EX', 36 * 3600);
        } catch (e) {
            console.warn('[kbcQuizService] redis set bundle', e?.message);
        }
    }
    await saveReplayBundle(userId, bankId, payload);

    const stripped = picked.map(({ _fp, ...rest }) => rest);
    return { questions: stripped, source: 'fresh', istYmd, bankTitle: bank.title || '' };
}

/**
 * After a completed ladder run, mark questions as seen and drop bundle.
 */
export async function markLadderQuestionsSeen(userId, bankId) {
    const redis = getRedisClient('critical');
    const istYmd = getIstYmd();
    const bundleKey = `kbc:daybundle:${userId}:${bankId}:${istYmd}`;

    let raw;
    try {
        raw = redis ? await redis.get(bundleKey) : null;
    } catch (_) { /* ignore */ }

    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            const fps = parsed?.fingerprints || parsed?.questions?.map((q) => q._fp).filter(Boolean);
            if (Array.isArray(fps) && fps.length) {
                await appendSeenIds(userId, bankId, fps);
            }
        } catch (e) {
            console.warn('[kbcQuizService] mark seen parse', e?.message);
        }
        try {
            if (redis) await redis.del(bundleKey);
        } catch (_) { /* ignore */ }
    }
}

/**
 * Admin-only: generate a small batch of KBC-style questions from tag/syllabus text via AI waterfall.
 * Does not persist to MongoDB or R2 (preview / ops trigger).
 */
export async function adminGenerateKbcAiPreview({ tags = [], bankTitle = '', count = 8 }) {
    const syllabusText = Array.isArray(tags)
        ? tags.map((t) => String(t || '').trim()).filter(Boolean).join('; ')
        : String(tags || '').trim();
    const n = Math.min(20, Math.max(1, Number(count) || 8));
    return generateQuestionsAiWaterfall({
        count: n,
        syllabusText: syllabusText || 'General competitive exam mix',
        bankTitle: bankTitle || 'KBC Admin Preview',
        seen: new Set(),
    });
}
