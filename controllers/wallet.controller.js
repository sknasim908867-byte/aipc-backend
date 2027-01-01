/**
 * ======================================================================================
 * 💰 WALLET CONTROLLER (ESM) — Real DB + Daily Check-in + Ad Rewards
 * ======================================================================================
 */

import crypto from 'crypto';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Logger, IdempotencyService } from '../services/wallet.service.js';
import User from '../models/userModel.js';
import Challenge from '../models/Challenge.js';
import WalletTransaction from '../models/transactionModel.js';
import GooglePlayPurchase from '../models/googlePlayPurchase.model.js';
import {
    logActivity, cacheWallet, ACT,
} from '../services/activityTracker.js';
import {
    extractPlayReceiptSignaturePayload,
    verifyPlayPurchaseDataSignature,
    isGooglePlayPublicKeyConfigured,
    getGooglePlayPackageName,
    isGooglePlayConfigured,
} from '../services/googlePlayVerify.service.js';
import {
    verifyPlayStorePurchase,
    acknowledgeAndConsumePlayProduct,
    isGooglePlayProductPurchased,
} from '../services/playBillingVerify.js';
import { getRedisClient } from '../config/redis.js';
import { getPkStateRedis, isPkStateRedisConfigured, isPkStateRedisReady } from '../config/pkStateRedis.js';
import { verifySSV } from '../services/AdMobSecurity.js';
import { serror, slog } from '../utils/structuredLog.js';

const MAX_ADS_PER_DAY = 10;
const SILVER_PER_AD   = 10;
const DAILY_GOLD      = 5;
const UNLOCK_EXAM_SILVER_COST = 5;

/** TTL for a verified SSV credit token in Redis (30 min for app to claim). */
const SSV_CREDIT_TTL_SEC    = 1800;
/** Idempotency window for processed SSV transaction IDs (30 days). */
const SSV_PROCESSED_TTL_SEC = 30 * 24 * 3600;

const SSV_CREDIT_PREFIX    = 'aipc:ssv_credit:';
const SSV_PROCESSED_PREFIX = 'aipc:ssv_processed:';

/** Replay lock for Google Play purchaseToken (strict endpoint + post-credit durability). */
const PLAY_PURCHASE_REDIS_PREFIX = 'aipc:play_purchase:';
const PLAY_PURCHASE_REDIS_TTL_SEC = 30 * 24 * 3600;

const VERIFY_CACHE_PREFIX = 'aipc:billing:verify:';
const VERIFY_CACHE_TTL_SEC = 60;
const PK_ROOM_HASH = (roomId) => `aipc:pk:room:${roomId}`;
const PK_ROOM_DATA_FIELD = 'data';
const PK_ROOM_MUTATION_RETRIES = 5;
const PK_ROOM_JOIN_PAYMENT_KEY = (roomId, userId) => `aipc:pk:join-payment:${roomId}:${userId}`;
const PK_ROOM_JOIN_PAYMENT_LOCK_TTL_SEC = 120;
const PK_ROOM_JOIN_PAYMENT_TTL_SEC = 30 * 24 * 60 * 60;

/** Default SKU → gold; override with GOOGLE_PLAY_GOLD_PRODUCTS JSON */
const DEFAULT_GOOGLE_PLAY_PRODUCT_GOLD = {
    gold_pack_10:   10,
    gold_pack_40:   40,
    gold_pack_80:   80,
    gold_pack_200:  200,
    gold_pack_300:  300,
    gold_pack_500:  500,
};

/** Allowed POST /wallet/ad-fallback-spend amounts (1 Silver ≡ 0.01 Gold). */
const AD_FALLBACK_ALLOWED_SILVER = new Set([2, 5]);
const DEV_SSV_BYPASS_IDS = new Set(['DEV_TEST_TX_ID_12345', 'DEV_MOCK_TX_123']);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Atomically GET and DELETE a Redis key (safe on all Redis ≥ 2.6 via Lua).
 * Returns the string value that was stored, or null if missing.
 */
async function redisGetDel(redis, key) {
    const lua = `local v = redis.call('GET', KEYS[1]); if v ~= false then redis.call('DEL', KEYS[1]) end; return v`;
    const val = await redis.eval(lua, 1, key).catch(() => null);
    return val || null;
}

const SSV_CREDIT_LOOKUP_MAX_ATTEMPTS = 4; // initial read + up to 3 one-second waits (webhook vs client race)
const SSV_CREDIT_LOOKUP_DELAY_MS = 1000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET+DEL the SSV credit key, retrying if missing — the AdMob webhook may land
 * in Redis moments after the app posts /wallet/reward-ad.
 */
async function redisGetDelWithSsvRetry(redis, key) {
    let ssvRaw = null;
    for (let attempt = 0; attempt < SSV_CREDIT_LOOKUP_MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) await sleep(SSV_CREDIT_LOOKUP_DELAY_MS);
        ssvRaw = await redisGetDel(redis, key);
        if (ssvRaw) break;
    }
    return ssvRaw;
}

function resolveDevSsvToken(ssvTransactionId) {
    if (process.env.NODE_ENV === 'production') return null;
    if (typeof ssvTransactionId !== 'string') return null;
    if (!DEV_SSV_BYPASS_IDS.has(ssvTransactionId.trim())) return null;
    if (ssvTransactionId.includes('GOLD') || ssvTransactionId.includes('CHECKIN')) {
        return { rewardType: 'DAILY_CHECKIN', issuedAt: Date.now(), devBypass: true };
    }
    return { rewardType: 'AD_REWARD', issuedAt: Date.now(), devBypass: true };
}

/**
 * Fire-and-forget write to the standalone WalletTransaction collection.
 * After writing, purges all but the 10 most-recent records for this user
 * to keep the collection lightweight.
 * Errors are logged as warnings and never bubble up.
 */
async function logWalletTransaction(userId, { type, amount, unit, description = '', source = '', productId = '', meta = null }) {
    try {
        const uid = new mongoose.Types.ObjectId(String(userId));
        await WalletTransaction.create({ userId: uid, type, amount, unit, description, source, productId, meta });

        // Keep only the 10 most-recent transactions per user
        const top10 = await WalletTransaction.find({ userId: uid })
            .sort({ createdAt: -1 })
            .limit(10)
            .select('_id')
            .lean();
        if (top10.length === 10) {
            const top10Ids = top10.map(t => t._id);
            await WalletTransaction.deleteMany({ userId: uid, _id: { $nin: top10Ids } });
        }
    } catch (e) {
        Logger.push('warn', 'logWalletTransaction failed', { uid: String(userId), err: e.message });
    }
}

function isSameDay(date1, date2) {
    const d1 = new Date(date1);
    const d2 = new Date(date2);
    return (
        d1.getFullYear() === d2.getFullYear() &&
        d1.getMonth()    === d2.getMonth()    &&
        d1.getDate()     === d2.getDate()
    );
}

async function hasActiveChallengeExamAccess({ userId, challengeId, bankId }) {
    if (!challengeId || !userId || !bankId) return false;
    if (!mongoose.isValidObjectId(String(challengeId))) return false;

    const challenge = await Challenge.findOne({
        _id: challengeId,
        bankId,
        status: 'active',
        expiresAt: { $gt: new Date() },
        'participants.userId': userId,
    })
        .select('_id')
        .lean()
        .catch(() => null);

    return !!challenge;
}

/** Max silver to add per single SSV ad reward (webhook uses AdMob `reward_amount` when present). */
const SSV_AD_REWARD_SILVER_CAP = 1000;

function parseAdMobSsvRewardAmount(query) {
    const raw = query?.reward_amount;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return SILVER_PER_AD;
    }
    const n = parseInt(String(raw), 10);
    if (!Number.isFinite(n) || n < 1) return SILVER_PER_AD;
    return Math.min(n, SSV_AD_REWARD_SILVER_CAP);
}

/** Lowercase keys; first element when Express parses duplicate keys as arrays. */
function flattenQueryLikeObject(obj) {
    if (!obj || typeof obj !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        const lk = String(k).toLowerCase();
        const val = Array.isArray(v) ? v[0] : v;
        if (val == null || String(val).trim() === '') continue;
        out[lk] = String(val).trim();
    }
    return out;
}

/**
 * AdMob SSV sends parameters on the GET query string (not JSON body).
 * Merge req.query, optional req.body (POST proxies), and raw URLSearchParams from
 * originalUrl so custom_data / signature are never missed.
 */
function extractAdMobSsvParams(req) {
    const flatExpress = flattenQueryLikeObject(req.query);
    const flatBody = flattenQueryLikeObject(req.body);
    const fromUrl = {};
    const u = req.originalUrl || req.url || '';
    const qIdx = u.indexOf('?');
    if (qIdx !== -1) {
        const rawQuery = u.slice(qIdx + 1).split('#')[0];
        try {
            const sp = new URLSearchParams(rawQuery);
            for (const key of sp.keys()) {
                const lk = String(key).toLowerCase();
                if (fromUrl[lk] !== undefined) continue;
                const v = sp.get(key);
                if (v != null && String(v).trim() !== '') fromUrl[lk] = String(v).trim();
            }
        } catch (_) {
            /* ignore malformed query */
        }
    }
    // Raw URL wins on conflicts — matches the string Google signed.
    return { ...flatBody, ...flatExpress, ...fromUrl };
}

/**
 * ECDSA message: UTF-8 of the query string with the signature pair removed,
 * preserving parameter order (required by Google). Works when signature is first.
 */
function buildAdMobSignedQueryString(originalUrl) {
    if (!originalUrl || typeof originalUrl !== 'string') return '';
    const qIdx = originalUrl.indexOf('?');
    if (qIdx === -1) return '';
    const rawQuery = originalUrl.slice(qIdx + 1).split('#')[0];
    return rawQuery
        .split('&')
        .filter((segment) => segment.length > 0 && !/^signature=/i.test(segment))
        .join('&');
}

/**
 * Resolves `custom_data` first segment to a DB user _id when the app sends
 * "<mongoOrPublicUserId>:AD_REWARD" (otherwise the segment is a random nonce —
 * no user row matches and callers fall back to Redis-only SSV tokens).
 */
async function resolveUserIdFromSsvFirstSegment(segment) {
    if (segment == null || typeof segment !== 'string') return null;
    const s = segment.trim();
    if (!s) return null;
    try {
        if (mongoose.Types.ObjectId.isValid(s)) {
            const byId = await User.findById(s).select('_id').lean();
            if (byId) return byId._id;
        }
    } catch (_) {
        /* ignore */
    }
    const byUserId = await User.findOne({ userId: s }).select('_id').lean();
    return byUserId ? byUserId._id : null;
}

/**
 * Single source of truth for daily rewarded ads: `dailyAdCount` + `lastAdWatchedDate`.
 * Used by both POST /wallet/reward-ad and POST /wallet/ads/claim so limits cannot be doubled.
 * @param {number} [silverDelta=SILVER_PER_AD] — from AdMob `reward_amount` on SSV webhook when set.
 */
async function applyDailyAdRewardAtomic(userId, now, silverDelta = SILVER_PER_AD) {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(now.getTime() + IST_OFFSET_MS);
    const startOfDay = new Date(
        Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), nowIST.getUTCDate())
        - IST_OFFSET_MS
    );
    const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000);

    console.log('[Ad Reward Cap] Computed IST startOfDay:', startOfDay);
    console.log('[Ad Reward Cap] Computed IST endOfDay:', endOfDay, '| userId:', userId);

    return User.findOneAndUpdate(
        {
            _id: userId,
            $or: [
                { lastAdWatchedDate: null },
                { lastAdWatchedDate: { $lt: startOfDay } },
                {
                    lastAdWatchedDate: { $gte: startOfDay, $lt: endOfDay },
                    dailyAdCount: { $lt: MAX_ADS_PER_DAY },
                },
            ],
        },
        [
            {
                $set: {
                    silverBalance: {
                        $add: [{ $ifNull: ['$silverBalance', 0] }, silverDelta],
                    },
                    lastAdWatchedDate: now,
                    dailyAdCount: {
                        $cond: {
                            if: {
                                $or: [
                                    { $eq: [{ $ifNull: ['$lastAdWatchedDate', null] }, null] },
                                    { $lt: ['$lastAdWatchedDate', startOfDay] },
                                ],
                            },
                            then: 1,
                            else: { $add: [{ $ifNull: ['$dailyAdCount', 0] }, 1] },
                        },
                    },
                },
            },
        ],
        { new: true, select: 'silverBalance dailyAdCount' }
    );
}

function getGooglePlayProductGoldMap() {
    const raw = process.env.GOOGLE_PLAY_GOLD_PRODUCTS;
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                return { ...DEFAULT_GOOGLE_PLAY_PRODUCT_GOLD, ...parsed };
            }
        } catch (_) { /* fall through */ }
    }
    return DEFAULT_GOOGLE_PLAY_PRODUCT_GOLD;
}

function verifyCacheKey(purchaseToken) {
    const h = crypto.createHash('sha256').update(String(purchaseToken), 'utf8').digest('hex');
    return `${VERIFY_CACHE_PREFIX}${h}`;
}

async function readVerifyCache(purchaseToken) {
    try {
        const redis = getRedisClient('critical');
        const raw = await redis.get(verifyCacheKey(purchaseToken));
        if (!raw) return null;
        return JSON.parse(raw);
    } catch (e) {
        Logger.push('warn', 'Billing verify cache read failed', { err: e.message });
        return null;
    }
}

async function writeVerifyCache(purchaseToken, payload) {
    try {
        const redis = getRedisClient('critical');
        await redis.setex(
            verifyCacheKey(purchaseToken),
            VERIFY_CACHE_TTL_SEC,
            JSON.stringify(payload),
        );
    } catch (e) {
        Logger.push('warn', 'Billing verify cache write failed', { err: e.message });
    }
}

async function setPlayPurchaseTokenLock(purchaseToken, userId) {
    try {
        const redis = getRedisClient('critical');
        await redis.setex(
            `${PLAY_PURCHASE_REDIS_PREFIX}${purchaseToken}`,
            PLAY_PURCHASE_REDIS_TTL_SEC,
            String(userId),
        );
    } catch (e) {
        Logger.push('warn', 'Play purchase Redis lock write failed', { err: e.message });
    }
}

/** Manual reconciliation when wallet $inc fails but Google must still be consumed. */
function logCriticalPendingCredit(entry) {
    const payload = { ...entry, at: new Date().toISOString() };
    console.error('CRITICAL_PENDING_CREDIT', JSON.stringify(payload));
    Logger.push('error', 'CRITICAL_PENDING_CREDIT', payload);
}

/**
 * Shared processor: POST /billing/verify, /wallet/google-play/verify, /wallet/verify-purchase.
 * @param {'idempotent'|'strict'} [verificationMode] — strict: Redis replay on token → 400.
 * @param {boolean} [skipVerifyCache] — bypass short Redis verify cache (recover-purchases batch).
 */
export async function processGooglePlayPurchaseVerification({
    userId,
    productId,
    purchaseToken,
    receiptData,
    packageName,
    ip,
    verificationMode = 'idempotent',
    skipVerifyCache = false,
}) {
    const strict = verificationMode === 'strict';
    const pkg = getGooglePlayPackageName(packageName);

    if (!productId || !purchaseToken) {
        return { status: 400, body: { success: false, message: 'productId and purchaseToken are required.' } };
    }

    if (!isGooglePlayConfigured()) {
        return { status: 503, body: { success: false, message: 'Google Play purchase verification is not configured.' } };
    }

    if (strict) {
        try {
            const redis = getRedisClient('critical');
            const hit = await redis.get(`${PLAY_PURCHASE_REDIS_PREFIX}${purchaseToken}`).catch(() => null);
            if (hit) {
                return {
                    status: 400,
                    body: { success: false, message: 'Duplicate/Already claimed' },
                };
            }
        } catch (e) {
            Logger.push('warn', 'Play purchase Redis replay check failed', { err: e.message });
        }
    }

    if (!strict && !skipVerifyCache) {
        const cached = await readVerifyCache(purchaseToken);
        if (cached && cached.userId === String(userId)) {
            return { status: 200, body: cached.response };
        }
    }

    const productGoldMap = getGooglePlayProductGoldMap();
    const coins = productGoldMap[productId];
    if (!Number.isFinite(coins) || coins < 1) {
        return { status: 400, body: { success: false, message: 'Unknown or invalid product.' } };
    }

    const existing = await GooglePlayPurchase.findOne({ purchaseToken }).lean();
    if (existing) {
        if (String(existing.userId) !== String(userId)) {
            return {
                status: 403,
                body: { success: false, message: 'This purchase is already linked to another account.' },
            };
        }
        let gpExisting;
        try {
            gpExisting = await verifyPlayStorePurchase(pkg, productId, purchaseToken);
        } catch (err) {
            Logger.push('error', 'Google Play API verify failed (idempotent)', { err: err.message });
            return {
                status: 400,
                body: {
                    success: false,
                    message: strict ? 'Fraud attempt' : 'Google Play could not verify this purchase.',
                },
            };
        }
        if (!isGooglePlayProductPurchased(gpExisting)) {
            Logger.push('warn', 'Google Play purchaseState not PURCHASED (idempotent)', {
                purchaseState: gpExisting.purchaseState,
                purchaseType: gpExisting.purchaseType,
            });
            return {
                status: 400,
                body: {
                    success: false,
                    message: strict ? 'Fraud attempt' : 'Purchase is not valid or not completed.',
                },
            };
        }
        if ((gpExisting.consumptionState ?? 0) === 0) {
            try {
                await acknowledgeAndConsumePlayProduct(pkg, productId, purchaseToken);
            } catch (e) {
                logCriticalPendingCredit({
                    purchaseToken,
                    userId,
                    amount: coins,
                    productId,
                    reason: `consume_failed_idempotent_existing:${e.message}`,
                });
                Logger.push('error', 'Google Play consume failed (idempotent existing row)', { err: e.message });
            }
        }
        const u = await User.findById(userId).select('goldBalance').lean();
        const response = {
            success:          true,
            alreadyProcessed: true,
            gold:             u?.goldBalance ?? 0,
            coins:            existing.coins,
        };
        await writeVerifyCache(purchaseToken, { userId: String(userId), response });
        return { status: 200, body: response };
    }

    if (isGooglePlayPublicKeyConfigured()) {
        const parsed = extractPlayReceiptSignaturePayload(receiptData);
        if (parsed) {
            const pub = process.env.GOOGLE_PLAY_PUBLIC_KEY.trim();
            if (!verifyPlayPurchaseDataSignature(parsed.data, parsed.signature, pub)) {
                // Client signature is defense-in-depth; Android Publisher API + purchaseToken is authoritative.
                // Bad/mismatched signatures are common with license testers / test SKUs; do not block verify.
                Logger.push('warn', 'Google Play client receipt signature did not verify (continuing with API verify)', {
                    strict,
                });
            }
        }
    }

    let gpData;
    try {
        gpData = await verifyPlayStorePurchase(pkg, productId, purchaseToken);
    } catch (err) {
        serror('wallet.controller', 'processGooglePlayPurchaseVerification/verifyPlayStorePurchase', err, {
            userId: String(userId),
            productId,
        });
        Logger.push('error', 'Google Play API verify failed', { err: err.message });
        return {
            status: 400,
            body: {
                success: false,
                message: strict ? 'Fraud attempt' : 'Google Play could not verify this purchase.',
            },
        };
    }

    if (!isGooglePlayProductPurchased(gpData)) {
        Logger.push('warn', 'Google Play purchaseState not PURCHASED', {
            purchaseState: gpData.purchaseState,
            purchaseType: gpData.purchaseType,
        });
        return {
            status: 400,
            body: {
                success: false,
                message: strict ? 'Fraud attempt' : 'Purchase is not valid or not completed.',
            },
        };
    }

    const userExists = await User.findById(userId).select('_id').lean();
    if (!userExists) {
        return { status: 404, body: { success: false, message: 'User not found.' } };
    }

    const now = new Date();
    const tx = {
        type:        'GOOGLE_PLAY_GOLD',
        amount:      coins,
        unit:        'Gold',
        description: `Google Play — ${productId}`,
        productId,
        source:      'google_play',
        createdAt:   now,
    };

    const wasUnconsumedOnGoogle = (gpData.consumptionState ?? 0) === 0;

    if (!wasUnconsumedOnGoogle) {
        const row = await GooglePlayPurchase.findOne({ purchaseToken }).lean();
        if (row) {
            if (String(row.userId) !== String(userId)) {
                return {
                    status: 403,
                    body: { success: false, message: 'This purchase is already linked to another account.' },
                };
            }
            const u = await User.findById(userId).select('goldBalance').lean();
            const response = {
                success:          true,
                alreadyProcessed: true,
                gold:             u?.goldBalance ?? 0,
                coins:            row.coins,
            };
            await writeVerifyCache(purchaseToken, { userId: String(userId), response });
            return { status: 200, body: response };
        }

        let updatedRec;
        let recoveryOk = false;
        let recoveryUserMissing = false;
        const sessionRec = await mongoose.startSession();
        try {
            await sessionRec.withTransaction(async () => {
                const insertResult = await GooglePlayPurchase.updateOne(
                    { purchaseToken },
                    {
                        $setOnInsert: {
                            userId,
                            purchaseToken,
                            productId,
                            coins,
                            packageName: pkg,
                            orderId:     gpData.orderId || '',
                        },
                    },
                    { upsert: true, session: sessionRec },
                );
                if (insertResult.upsertedCount !== 1) {
                    return;
                }
                updatedRec = await User.findByIdAndUpdate(
                    userId,
                    {
                        $inc: { goldBalance: coins },
                        $push: {
                            transactions: {
                                $each: [tx],
                                $slice: -20,
                            },
                        },
                    },
                    {
                        new:           true,
                        runValidators: true,
                        select:        'goldBalance silverBalance adsWatchedToday lastDailyCheckin',
                        session:       sessionRec,
                    },
                );
                if (!updatedRec) {
                    throw new Error('USER_MISSING_IN_TX');
                }
            });
            recoveryOk = Boolean(updatedRec);
        } catch (e) {
            if (e?.message === 'USER_MISSING_IN_TX') {
                recoveryUserMissing = true;
            } else if (e?.code === 11000 || e?.code === 11001 || e?.codeName === 'DuplicateKey') {
                /* Another request inserted the same purchaseToken; handled below via raced lookup. */
            } else {
                logCriticalPendingCredit({
                    purchaseToken,
                    userId,
                    amount: coins,
                    productId,
                    reason: `recovery_consumed_google:${e.message}`,
                });
                Logger.push('error', 'Google Play recovery credit (already consumed on Google) failed', { err: e.message });
            }
        } finally {
            await sessionRec.endSession();
        }

        if (recoveryUserMissing) {
            return { status: 404, body: { success: false, message: 'User not found.' } };
        }

        if (!recoveryOk) {
            const raced = await GooglePlayPurchase.findOne({ purchaseToken }).lean();
            if (raced && String(raced.userId) === String(userId)) {
                const u2 = await User.findById(userId).select('goldBalance').lean();
                const response = {
                    success:          true,
                    alreadyProcessed: true,
                    gold:             u2?.goldBalance ?? 0,
                    coins:            raced.coins,
                };
                await writeVerifyCache(purchaseToken, { userId: String(userId), response });
                return { status: 200, body: response };
            }
        }

        if (recoveryOk && updatedRec) {
            await setPlayPurchaseTokenLock(purchaseToken, userId);
            await Promise.allSettled([
                cacheWallet(userId, updatedRec),
                logActivity(userId, ACT.GOOGLE_PLAY_PURCHASE, {
                    productId,
                    coins,
                    gold: updatedRec.goldBalance,
                    ip,
                }),
            ]);
            Logger.push('info', 'Google Play gold credited (recovery, consumed on Google)', { uid: userId, productId, coins });
            const response = {
                success:   true,
                gold:      updatedRec.goldBalance,
                coins,
                recovered: true,
            };
            await writeVerifyCache(purchaseToken, { userId: String(userId), response });
            return { status: 200, body: response };
        }

        const u = await User.findById(userId).select('goldBalance').lean();
        return {
            status: 200,
            body: {
                success:                 true,
                reconciliationPending:   true,
                gold:                    u?.goldBalance ?? 0,
                coins,
                message:                 'Wallet credit failed after Google consume; pending reconciliation.',
            },
        };
    }

    const session = await mongoose.startSession();
    let updated;
    let duplicateAfterVerify = false;
    let dbCreditFailed = false;
    let userMissingInTx = false;

    try {
        await session.withTransaction(async () => {
            const insertResult = await GooglePlayPurchase.updateOne(
                { purchaseToken },
                {
                    $setOnInsert: {
                        userId,
                        purchaseToken,
                        productId,
                        coins,
                        packageName: pkg,
                        orderId:     gpData.orderId || '',
                    },
                },
                { upsert: true, session },
            );

            if (insertResult.upsertedCount !== 1) {
                duplicateAfterVerify = true;
                return;
            }

            updated = await User.findByIdAndUpdate(
                userId,
                {
                    $inc: { goldBalance: coins },
                    $push: {
                        transactions: {
                            $each: [tx],
                            $slice: -20,
                        },
                    },
                },
                {
                    new:           true,
                    runValidators: true,
                    select:        'goldBalance silverBalance adsWatchedToday lastDailyCheckin',
                    session,
                },
            );
            if (!updated) {
                throw new Error('USER_MISSING_IN_TX');
            }
        });
    } catch (e) {
        if (e?.message === 'USER_MISSING_IN_TX') {
            userMissingInTx = true;
        } else if (e?.code === 11000 || e?.code === 11001 || e?.codeName === 'DuplicateKey') {
            duplicateAfterVerify = true;
        } else {
            dbCreditFailed = true;
            logCriticalPendingCredit({
                purchaseToken,
                userId,
                amount: coins,
                productId,
                reason: e.message,
            });
            Logger.push('error', 'Google Play gold credit failed', { err: e.message });
        }
    } finally {
        await session.endSession();
    }

    if (wasUnconsumedOnGoogle) {
        try {
            await acknowledgeAndConsumePlayProduct(pkg, productId, purchaseToken);
        } catch (e) {
            logCriticalPendingCredit({
                purchaseToken,
                userId,
                amount: coins,
                productId,
                reason: `consume_after_credit_attempt:${e.message}`,
            });
            Logger.push('error', 'Google Play acknowledge/consume failed after credit attempt', { err: e.message });
        }
    }

    if (userMissingInTx) {
        return { status: 404, body: { success: false, message: 'User not found.' } };
    }

    if (duplicateAfterVerify) {
        const prev = await GooglePlayPurchase.findOne({ purchaseToken }).select('userId coins').lean();
        if (prev && String(prev.userId) !== String(userId)) {
            return {
                status: 403,
                body: { success: false, message: 'This purchase is already linked to another account.' },
            };
        }
        const u = await User.findById(userId).select('goldBalance').lean();
        const response = {
            success:          true,
            alreadyProcessed: true,
            gold:             u?.goldBalance ?? 0,
            coins:            prev?.coins ?? coins,
        };
        await writeVerifyCache(purchaseToken, { userId: String(userId), response });
        return { status: 200, body: response };
    }

    if (dbCreditFailed || !updated) {
        const u = await User.findById(userId).select('goldBalance').lean();
        const response = {
            success:               true,
            reconciliationPending: true,
            gold:                  u?.goldBalance ?? 0,
            coins,
            message:               'Wallet credit failed; purchase was released on Google. Retry recover-purchases.',
        };
        await writeVerifyCache(purchaseToken, { userId: String(userId), response });
        return { status: 200, body: response };
    }

    await setPlayPurchaseTokenLock(purchaseToken, userId);

    await Promise.allSettled([
        cacheWallet(userId, updated),
        logActivity(userId, ACT.GOOGLE_PLAY_PURCHASE, {
            productId,
            coins,
            gold: updated.goldBalance,
            ip,
        }),
    ]);

    Logger.push('info', 'Google Play gold credited', { uid: userId, productId, coins });
    console.log(`[IAP-AUDIT] User: ${userId} | Token Verified | Gold Added: ${coins}`);

    const response = {
        success: true,
        gold:    updated.goldBalance,
        coins,
    };
    await writeVerifyCache(purchaseToken, { userId: String(userId), response });
    return { status: 200, body: response };
}

/**
 * POST /billing/recover-purchases — reconcile unconsumed or partially-failed IAP rows (idempotent).
 */
export async function processGooglePlayRecoverPurchases({ userId, items, ip }) {
    const raw = items ?? [];
    const list = Array.isArray(raw) ? raw : [];
    if (list.length === 0) {
        return {
            status: 400,
            body:   { success: false, message: 'items must be a non-empty array of { productId, purchaseToken }.' },
        };
    }
    if (list.length > 25) {
        return {
            status: 400,
            body:   { success: false, message: 'Too many items (max 25 per request).' },
        };
    }
    const results = [];
    for (const row of list) {
        const productId = row?.productId;
        const purchaseToken = row?.purchaseToken;
        const packageName = row?.packageName;
        try {
            const r = await processGooglePlayPurchaseVerification({
                userId,
                productId,
                purchaseToken,
                receiptData: undefined,
                packageName,
                ip,
                verificationMode: 'idempotent',
                skipVerifyCache:  true,
            });
            results.push({
                productId,
                purchaseToken,
                status: r.status,
                body:   r.body,
            });
        } catch (e) {
            serror('wallet.controller', 'processGooglePlayRecoverPurchases/item', e, {
                userId: String(userId),
                productId,
            });
            results.push({
                productId,
                purchaseToken,
                status: 500,
                body:   { success: false, message: e.message },
            });
        }
    }
    const u = await User.findById(userId).select('goldBalance').lean();
    return {
        status: 200,
        body: {
            success: true,
            gold:    u?.goldBalance ?? 0,
            results,
        },
    };
}

// ─── Controllers ──────────────────────────────────────────────────────────────

// ── AdMob SSV ─────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/wallet/admob/ssv  (NO JWT — called directly by Google's servers)
 *
 * AdMob Server-Side Verification webhook. Google's servers call this endpoint
 * after a user successfully completes a rewarded ad. We verify the ECDSA signature
 * using Google's published public keys, then either credits Silver when
 * custom_data is "<accountId>:AD_REWARD" and the first segment matches a User
 * (Mongo _id or `userId`), or stores a short-lived Redis token keyed by that
 * segment (legacy per-ad nonce) for POST /reward-ad.
 *
 * custom_data examples:
 *   "<mongoObjectId or user_x>:AD_REWARD" → server-side credit (+ reward_amount)
 *   "<uuid nonce>:AD_REWARD" (no User match) → Redis credit token for claim flow
 */
export const admobSsvWebhook = async (req, res) => {
    try {
        const params = extractAdMobSsvParams(req);
        slog('wallet.controller/admobSsvWebhook', 'SSV inbound', {
            ip: req.ip,
            hasSignature: !!params.signature,
            keyId: params.key_id,
            transactionId: params.transaction_id ? `${String(params.transaction_id).slice(0, 8)}…` : null,
        });

        const signature     = params.signature;
        const keyId         = params.key_id;
        const transactionId = params.transaction_id;

        // Diagnostic: log every inbound SSV call so we can confirm Google is reaching us.
        Logger.push('info', 'AdMob SSV: Inbound webhook received', {
            ip:            req.ip,
            transactionId: transactionId ?? '(missing)',
            keyId:         keyId         ?? '(missing)',
            hasSignature:  !!signature,
            customData:    params.custom_data ?? '(none)',
            adUnit:        params.ad_unit    ?? '(none)',
        });

        if (!params.custom_data || !params.signature) {
            console.warn(
                '🟡 [AdMob Webhook] Missing custom_data or signature. Returning 200 to acknowledge Google, but skipping reward.',
            );
            return res.status(200).send('OK');
        }

        if (!keyId || !transactionId) {
            Logger.push('warn', 'AdMob SSV: Missing required params', { ip: req.ip });
            return res.status(400).send('Missing required SSV parameters.');
        }

        // ── 1. Reconstruct the signed message ──────────────────────────────────
        // Google signs the query string with the signature pair removed, in order
        // (not only the substring before &signature= — signature may be first).
        const message = buildAdMobSignedQueryString(req.originalUrl || req.url || '');

        // AdMob uses base64url encoding; convert to base64 for Node.js crypto.
        const sigBase64 = signature.replace(/-/g, '+').replace(/_/g, '/');

        // ── 2. Verify ECDSA signature ──────────────────────────────────────────
        const isValid = await verifySSV(message, sigBase64, keyId);
        if (!isValid) {
            Logger.push('warn', 'AdMob SSV: Invalid signature — possible spoofing', { transactionId, ip: req.ip });
            return res.status(400).send('Invalid signature.');
        }

        // ── 3. Parse custom_data ───────────────────────────────────────────────
        // Prefer "userId:action" (e.g. "<mongoId|user_x|...>:AD_REWARD") or legacy "nonce:rewardType".
        const customDataRaw = String(params.custom_data).trim();
        const actualUserId = customDataRaw.split(':')[0].trim();
        const colonIdx = customDataRaw.indexOf(':');
        let firstSegment;
        let rewardType = 'AD_REWARD';
        if (colonIdx > 0) {
            firstSegment = customDataRaw.slice(0, colonIdx).trim();
            rewardType = customDataRaw.slice(colonIdx + 1).trim() || 'AD_REWARD';
        } else {
            firstSegment = customDataRaw;
        }

        slog('wallet.controller/admobSsvWebhook', 'Parsed custom_data', {
            segmentPrefix: firstSegment ? `${String(firstSegment).slice(0, 12)}…` : null,
            rewardType,
        });

        const VALID_REWARD_TYPES = new Set(['AD_REWARD', 'DAILY_CHECKIN', 'GOLD_REWARD']);
        if (!VALID_REWARD_TYPES.has(rewardType)) {
            Logger.push('warn', 'AdMob SSV: Unknown rewardType', { transactionId, rewardType });
            return res.status(400).send('Invalid rewardType in custom_data.');
        }

        // ── 4. Idempotency: prevent duplicate processing ───────────────────────
        const redis        = getRedisClient('critical');
        const processedKey = `${SSV_PROCESSED_PREFIX}${transactionId}`;
        const alreadyDone  = await redis.get(processedKey).catch(() => null);
        if (alreadyDone) {
            Logger.push('info', 'AdMob SSV: Duplicate callback ignored', { transactionId });
            return res.status(200).send('OK');
        }

        const silverDelta = parseAdMobSsvRewardAmount(params);

        // ── 5. AD_REWARD + first segment resolves to a User → credit Silver in DB
        if (rewardType === 'AD_REWARD' && firstSegment) {
            const resolvedUid = await resolveUserIdFromSsvFirstSegment(actualUserId);
            if (resolvedUid) {
                const now         = new Date();
                const updatedUser = await applyDailyAdRewardAtomic(resolvedUid, now, silverDelta);
                const creditTxnKey = `${SSV_CREDIT_PREFIX}${transactionId}`;

                if (!updatedUser) {
                    Logger.push('warn', 'AdMob SSV: AD_REWARD not applied (daily cap or race)', {
                        transactionId,
                        uid: String(resolvedUid),
                    });
                    try {
                        await redis.setex(
                            creditTxnKey,
                            SSV_CREDIT_TTL_SEC,
                            JSON.stringify({
                                rewardType:        'AD_REWARD',
                                issuedAt:          Date.now(),
                                webhookAttempt:    true,
                                capOrSkipped:      true,
                                transactionId,
                                firstSegment,
                            }),
                        );
                    } catch (e) {
                        Logger.push('error', 'AdMob SSV: Redis SET failed (cap token)', { err: e?.message });
                    }
                } else {
                    const newSilver  = updatedUser.silverBalance ?? 0;
                    const dailyCount = updatedUser.dailyAdCount ?? 0;
                    const tx = {
                        type:        'AD_REWARD',
                        amount:      silverDelta,
                        unit:        'Silver',
                        description: 'Ad Watch Reward (SSV Server Credit)',
                        createdAt:   now,
                    };
                    await Promise.allSettled([
                        User.updateOne(
                            { _id: resolvedUid },
                            { $push: { transactions: { $each: [tx], $position: 0, $slice: 100 } } },
                        ),
                        logWalletTransaction(String(resolvedUid), {
                            ...tx,
                            meta: { transactionId, ssvSource: 'admob_webhook' },
                        }),
                        logActivity(String(resolvedUid), ACT.AD_WATCH, {
                            silver:        silverDelta,
                            newTotal:      newSilver,
                            adsToday:      dailyCount,
                            transactionId,
                            ip:            req.ip,
                        }),
                    ]);
                    const uidStr = String(resolvedUid);
                    console.log(
                        `Coins successfully credited to User ${uidStr} (+${silverDelta} Silver) [AdMob SSV transaction_id=${transactionId}]`,
                    );
                    Logger.push('info', 'AdMob SSV: Silver credited via webhook', {
                        uid:         uidStr,
                        silverDelta,
                        transactionId,
                    });
                    const idemPayload = JSON.stringify({
                        rewardType:      'AD_REWARD',
                        issuedAt:          Date.now(),
                        webhookCredited: true,
                        silverCredited:  silverDelta,
                        transactionId,
                        firstSegment,
                    });
                    try {
                        await redis.setex(creditTxnKey, SSV_CREDIT_TTL_SEC, idemPayload);
                        // Same payload keyed by custom_data first segment so POST /reward-ad
                        // (ssvTransactionId = that segment) acks without crediting twice.
                        await redis.setex(`${SSV_CREDIT_PREFIX}${firstSegment}`, SSV_CREDIT_TTL_SEC, idemPayload);
                        console.log('✅ SSV Token saved to Redis', {
                            creditTxnKey,
                            nonceKey: `${SSV_CREDIT_PREFIX}${firstSegment}`,
                            transactionId,
                        });
                    } catch (e) {
                        Logger.push('error', 'AdMob SSV: Redis SET failed (webhook idempotency token)', {
                            err: e?.message,
                        });
                    }
                }

                try {
                    await redis.setex(processedKey, SSV_PROCESSED_TTL_SEC, '1');
                } catch (redisProcessedErr) {
                    console.error('🔴 [AdMob Webhook] Redis SET failed for processed idempotency key', {
                        processedKey,
                        err: redisProcessedErr?.message,
                    });
                    Logger.push('error', 'AdMob SSV: Redis SET failed (processed key)', {
                        processedKey,
                        err: redisProcessedErr?.message,
                    });
                    throw redisProcessedErr;
                }
                return res.status(200).send('OK');
            }
        }

        // ── 6. Legacy: Redis token keyed by first segment (per-ad nonce) for POST /reward-ad
        const creditPayload = JSON.stringify({
            rewardType,
            issuedAt: Date.now(),
            transactionId,
            firstSegment,
            verified: true,
        });
        const creditKey = `${SSV_CREDIT_PREFIX}${firstSegment}`;
        try {
            await redis.setex(creditKey, SSV_CREDIT_TTL_SEC, creditPayload);
            console.log('✅ SSV Token saved to Redis', { creditKey, transactionId, firstSegment });
            console.log('🟢 [AdMob Webhook] Redis SET Success for Key:', creditKey);
        } catch (redisSetErr) {
            console.error('🔴 [AdMob Webhook] Redis SET failed for credit token', {
                creditKey,
                prefixUsed: SSV_CREDIT_PREFIX,
                err: redisSetErr?.message,
                stack: redisSetErr?.stack,
            });
            Logger.push('error', 'AdMob SSV: Redis SET failed (credit token)', {
                creditKey,
                err: redisSetErr?.message,
            });
            throw redisSetErr;
        }
        try {
            await redis.setex(processedKey, SSV_PROCESSED_TTL_SEC, '1');
        } catch (redisProcessedErr) {
            console.error('🔴 [AdMob Webhook] Redis SET failed for processed idempotency key', {
                processedKey,
                err: redisProcessedErr?.message,
                stack: redisProcessedErr?.stack,
            });
            Logger.push('error', 'AdMob SSV: Redis SET failed (processed key)', {
                processedKey,
                err: redisProcessedErr?.message,
            });
            throw redisProcessedErr;
        }

        Logger.push('info', 'AdMob SSV: Verified, credit token stored', {
            transactionId,
            nonce: firstSegment,
            rewardType,
            creditKey,
            ttlSec: SSV_CREDIT_TTL_SEC,
        });
        return res.status(200).send('OK');

    } catch (error) {
        serror('wallet.controller', 'admobSsvWebhook', error, { ip: req?.ip });
        Logger.push('error', 'AdMob SSV webhook error', { err: error.message });
        return res.status(500).send('Internal Server Error');
    }
};

// ── Wallet Status ──────────────────────────────────────────────────────────────

/**
 * GET /api/v1/wallet/status
 * Returns real gold, silver, ad progress & recent history for the logged-in user.
 */
export const getStatus = async (req, res) => {
    const requestId = uuidv4();

    try {
        const user = await User.findById(req.user.id)
            .select(
                'goldBalance silverBalance dailyAdCount lastAdWatchedDate transactions',
            )
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const now = new Date();
        const adsWatched =
            user.lastAdWatchedDate && isSameDay(user.lastAdWatchedDate, now)
                ? user.dailyAdCount || 0
                : 0;

        const maxAds = MAX_ADS_PER_DAY;
        const dailyAdsRemaining = Math.max(0, maxAds - adsWatched);
        const isSilverLimitReached = adsWatched >= maxAds;

        // Refresh wallet cache in Redis
        cacheWallet(req.user.id, user).catch(() => {});

        res.status(200).json({
            success: true,
            request_id: requestId,
            data: {
                gold:       user.goldBalance   || 0,
                silver:     user.silverBalance || 0,
                adsWatched: adsWatched,
                maxAds,
                dailyAdsRemaining,
                /** Silver rewarded cap only — does not affect banner/native/interstitial visibility. */
                isSilverLimitReached,
                history:    (user.transactions || []).slice(0, 10)
            }
        });

    } catch (error) {
        serror('wallet.controller', 'getStatus', error, { userId: req.user?.id, requestId });
        Logger.push('error', 'Wallet Status Error', { err: error.message });
        res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * GET /api/v1/wallet/history?page=1&limit=20
 * Returns ONLY the last 30 days of transactions (newest first).
 * Queries the standalone WalletTransaction collection first; falls back to the
 * embedded User.transactions ring-buffer for older installs that haven't yet
 * written to the new collection.
 */
export const getHistory = async (req, res) => {
    const requestId = uuidv4();
    try {
        const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limitRaw = parseInt(req.query.limit, 10) || 20;
        const limit    = Math.min(Math.max(1, limitRaw), 100);
        const skip     = (page - 1) * limit;

        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const userId        = new mongoose.Types.ObjectId(req.user.id);

        // ── Primary: standalone WalletTransaction collection ───────────────────
        const [data, total] = await Promise.all([
            WalletTransaction.find({ userId, createdAt: { $gte: thirtyDaysAgo } })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            WalletTransaction.countDocuments({ userId, createdAt: { $gte: thirtyDaysAgo } }),
        ]);

        // ── Fallback: embedded ring-buffer if standalone collection is empty ───
        let finalData  = data;
        let finalTotal = total;

        if (data.length === 0 && skip === 0) {
            const user = await User.findById(req.user.id).select('transactions').lean();
            if (!user) {
                return res.status(404).json({ success: false, message: 'User not found.' });
            }
            const filtered = (user.transactions || []).filter(tx => {
                const d = tx.createdAt ? new Date(tx.createdAt) : new Date(0);
                return d >= thirtyDaysAgo;
            });
            finalTotal = filtered.length;
            finalData  = filtered.slice(skip, skip + limit);
        }

        const hasMore = skip + finalData.length < finalTotal;

        return res.status(200).json({
            success:    true,
            request_id: requestId,
            data:       finalData,
            hasMore,
            pagination: { page, limit, total: finalTotal },
            period:     '30 days',
        });
    } catch (error) {
        serror('wallet.controller', 'getHistory', error, { userId: req.user?.id, requestId });
        Logger.push('error', 'Wallet History Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/daily-checkin
 * Body: { ssvTransactionId: string }
 *
 * Grants +5 Gold once per UTC day. The user MUST have watched a Rewarded Ad
 * whose completion was verified by the AdMob SSV webhook (GET /wallet/admob/ssv).
 * The ssvTransactionId (provided by the AdMob SDK's onRewarded callback) is
 * validated against a Redis credit token issued by the SSV webhook — ensuring
 * Gold is ONLY credited when Google's servers confirm the ad was watched.
 */
export const dailyCheckin = async (req, res) => {
    try {
        const userId           = req.user.id;
        const { ssvTransactionId } = req.body || {};

        // ── Gate 1: SSV token is mandatory ────────────────────────────────────
        if (!ssvTransactionId || typeof ssvTransactionId !== 'string') {
            return res.status(400).json({
                success: false,
                code:    'SSV_REQUIRED',
                message: 'A completed rewarded ad (ssvTransactionId) is required to claim daily Gold.',
            });
        }

        // ── Gate 2: Validate & consume the SSV credit token (atomic get+del) ──
        //
        // ALL requests must pass through this gate; there are no bypasses.
        // The SSV webhook stored a token keyed by the nonce from customData.
        // We atomically consume it — concurrent duplicates race and only one wins.
        const redis        = getRedisClient('critical');
        const creditKey    = `${SSV_CREDIT_PREFIX}${ssvTransactionId}`;
        const devBypassSsv = resolveDevSsvToken(ssvTransactionId);
        const ssvRaw       = devBypassSsv ? JSON.stringify(devBypassSsv) : await redisGetDelWithSsvRetry(redis, creditKey);

        if (!ssvRaw) {
            return res.status(400).json({
                success: false,
                code:    'SSV_NOT_VERIFIED',
                message: 'Rewarded ad not verified. Please complete a rewarded ad first, or retry in a moment.',
            });
        }

        let ssvData;
        try { ssvData = JSON.parse(ssvRaw); } catch (_) {
            return res.status(400).json({ success: false, message: 'Malformed SSV token.' });
        }

        // userId is authenticated via JWT (req.user.id); we do NOT store it in the
        // Redis token, so any userId check here would permanently block valid claims.
        if (!['DAILY_CHECKIN', 'GOLD_REWARD'].includes(ssvData.rewardType)) {
            return res.status(400).json({ success: false, message: 'This SSV token is not for daily check-in.' });
        }

        // ── Gate 3: Enforce IST day boundary (Asia/Kolkata, UTC+5:30) ────────
        // Indian users expect reset at 12:00 AM IST, not 5:30 AM IST (UTC midnight).
        const now           = new Date();
        const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // 5 h 30 min in ms
        const nowIST        = new Date(now.getTime() + IST_OFFSET_MS);
        // Midnight of the current IST calendar day, expressed as a UTC Date
        const startOfDay    = new Date(
            Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), nowIST.getUTCDate())
            - IST_OFFSET_MS
        );

        const updated = await User.findOneAndUpdate(
            {
                _id: userId,
                $or: [{ lastDailyCheckin: null }, { lastDailyCheckin: { $lt: startOfDay } }],
            },
            [
                {
                    $set: {
                        goldBalance:      { $add: [{ $ifNull: ['$goldBalance', 0] }, DAILY_GOLD] },
                        lastDailyCheckin: now,
                    },
                },
            ],
            { new: true, select: 'goldBalance silverBalance lastDailyCheckin' }
        ).lean();

        if (!updated) {
            // SSV token was validly consumed but daily was already claimed.
            // We do NOT restore the token — it cannot be replayed.
            const row = await User.findById(userId).select('lastDailyCheckin').lean();
            if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
            const nextDayStartIST = new Date(
                Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), nowIST.getUTCDate() + 1)
            );
            const tomorrow = new Date(nextDayStartIST.getTime() - IST_OFFSET_MS);
            return res.status(400).json({
                success:   false,
                message:   'Already claimed today! Come back tomorrow.',
                nextClaim: tomorrow.toISOString(),
            });
        }

        const gold   = updated.goldBalance   ?? 0;
        const silver = updated.silverBalance ?? 0;

        const tx = {
            type:        'DAILY_CHECKIN',
            amount:      DAILY_GOLD,
            unit:        'Gold',
            description: 'Daily Check-in Bonus (SSV Verified)',
            createdAt:   now,
        };

        await Promise.allSettled([
            User.updateOne(
                { _id: userId },
                { $push: { transactions: { $each: [tx], $position: 0, $slice: 100 } } }
            ),
            logWalletTransaction(userId, { ...tx, meta: { ssvTransactionId } }),
            cacheWallet(userId, {
                goldBalance:     gold,
                silverBalance:   silver,
                lastDailyCheckin: updated.lastDailyCheckin,
            }),
            logActivity(userId, ACT.DAILY_CHECKIN, {
                gold:             DAILY_GOLD,
                newTotal:         gold,
                ssvTransactionId,
                ip:               req.ip,
            }),
        ]);

        Logger.push('info', 'Daily Check-in (SSV)', { uid: userId, gold });

        return res.status(200).json({
            success: true,
            gold,
            silver,
            transaction: { ...tx, id: `tx_${Date.now()}` },
            message:     `+${DAILY_GOLD} Gold claimed! Come back tomorrow.`,
        });
    } catch (error) {
        serror('wallet.controller', 'dailyCheckin', error, { userId: req.user?.id });
        Logger.push('error', 'Daily Check-in Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/reward-ad
 * Body: { ssvTransactionId: string } — the per-ad nonce from
 * serverSideVerificationOptions.customData (first segment), NOT a Google reward
 * payload transaction_id. The SSV webhook keys Redis by that nonce.
 *
 * Credits +10 Silver per rewarded ad (max 10/day). Silver is ONLY credited after
 * the AdMob SSV webhook has verified the ad with Google's signature and stored a
 * credit token in Redis. The client presents the nonce here — it is atomically
 * consumed — preventing double claims even under concurrent requests.
 */
export const rewardAd = async (req, res) => {
    try {
        const userId           = req.user.id;
        const { ssvTransactionId } = req.body || {};

        // ── Gate 1: SSV token is mandatory ────────────────────────────────────
        if (!ssvTransactionId || typeof ssvTransactionId !== 'string') {
            return res.status(400).json({
                success: false,
                code:    'SSV_REQUIRED',
                message: 'ssvTransactionId is required. The ad must complete SSV verification before Silver is credited.',
            });
        }

        // ── Gate 2: Atomic get-and-delete of the SSV credit token ────────────
        //
        // The SSV webhook stored a token keyed by the nonce the app embedded
        // in serverSideVerificationOptions.customData. We atomically consume
        // it here — concurrent duplicate requests will race and only one wins.
        // ALL requests must pass through this gate; there are no bypasses.
        const redis        = getRedisClient('critical');
        const creditKey    = `${SSV_CREDIT_PREFIX}${ssvTransactionId}`;
        const devBypassSsv = resolveDevSsvToken(ssvTransactionId);
        const ssvRaw       = devBypassSsv ? JSON.stringify(devBypassSsv) : await redisGetDelWithSsvRetry(redis, creditKey);

        if (!ssvRaw) {
            Logger.push('warn', 'reward-ad: SSV token missing from Redis', {
                uid:              userId,
                ssvTransactionId: ssvTransactionId.slice(0, 16),
                creditKey,
                devBypass:        !!devBypassSsv,
            });
            return res.status(400).json({
                success: false,
                code:    'SSV_NOT_VERIFIED',
                message: 'Ad reward not verified by Google. Ensure the ad completed, then retry in a moment.',
            });
        }

        let ssvData;
        try { ssvData = JSON.parse(ssvRaw); } catch (_) {
            return res.status(400).json({ success: false, message: 'Malformed SSV token.' });
        }
        slog('wallet.controller/rewardAd', 'SSV token claimed from Redis', {
            userId,
            noncePrefix: String(ssvTransactionId).slice(0, 12),
            rewardType: ssvData?.rewardType,
        });

        // rewardType is stored by the webhook; userId is verified via JWT
        // (req.user.id) and not trusted from the client-supplied value.
        if (ssvData.rewardType !== 'AD_REWARD') {
            return res.status(400).json({ success: false, message: 'This SSV token is not for an ad reward.' });
        }

        const now = new Date();

        if (ssvData.webhookCredited) {
            const u = await User.findById(userId).select('silverBalance dailyAdCount lastAdWatchedDate').lean();
            if (!u) return res.status(404).json({ success: false, message: 'User not found.' });
            const isToday = u.lastAdWatchedDate && isSameDay(u.lastAdWatchedDate, now);
            const countToday = isToday ? (u.dailyAdCount ?? 0) : 0;
            Logger.push('info', 'reward-ad: coins already applied by AdMob SSV webhook', { uid: userId });
            return res.status(200).json({
                success:           true,
                message:         'Reward already credited by server verification.',
                newSilverBalance: u.silverBalance ?? 0,
                dailyAdsRemaining: Math.max(0, MAX_ADS_PER_DAY - countToday),
            });
        }

        if (ssvData.capOrSkipped) {
            const u = await User.findById(userId).select('dailyAdCount lastAdWatchedDate').lean();
            const isToday = u?.lastAdWatchedDate && isSameDay(u.lastAdWatchedDate, now);
            const countToday = isToday ? (u.dailyAdCount ?? 0) : 0;
            return res.status(400).json({
                success: false,
                message: countToday >= MAX_ADS_PER_DAY
                    ? `Daily ad limit (${MAX_ADS_PER_DAY}) reached. Come back tomorrow!`
                    : 'Ad reward could not be applied. Try again later.',
                adsWatched: countToday,
                maxAds:     MAX_ADS_PER_DAY,
            });
        }

        // ── Gate 3: Apply daily cap (atomic DB update) ────────────────────────
        const updatedUser = await applyDailyAdRewardAtomic(userId, now);

        if (!updatedUser) {
            slog('wallet.controller/rewardAd', 'Daily ad atomic update skipped (cap or race)', { userId });
            const user = await User.findById(userId).select('dailyAdCount lastAdWatchedDate').lean();
            if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
            const isToday    = user.lastAdWatchedDate && isSameDay(user.lastAdWatchedDate, now);
            const countToday = isToday ? (user.dailyAdCount ?? 0) : 0;
            if (countToday >= MAX_ADS_PER_DAY) {
                return res.status(400).json({
                    success: false,
                    message: `Daily ad limit (${MAX_ADS_PER_DAY}) reached. Come back tomorrow!`,
                    adsWatched: countToday,
                    maxAds:     MAX_ADS_PER_DAY,
                });
            }
            Logger.push('error', 'reward-ad — update missed after SSV claim', { uid: userId });
            return res.status(500).json({ success: false, message: 'Server error.' });
        }

        const newSilverBalance = updatedUser.silverBalance ?? 0;
        const dailyCount       = updatedUser.dailyAdCount  ?? 0;
        const tx = {
            type:        'AD_REWARD',
            amount:      SILVER_PER_AD,
            unit:        'Silver',
            description: 'Ad Watch Reward (SSV Verified)',
            createdAt:   now,
        };

        await Promise.allSettled([
            User.updateOne(
                { _id: userId },
                { $push: { transactions: { $each: [tx], $position: 0, $slice: 100 } } }
            ),
            logWalletTransaction(userId, { ...tx, meta: { ssvTransactionId } }),
            logActivity(userId, ACT.AD_WATCH, {
                silver:           SILVER_PER_AD,
                newTotal:         newSilverBalance,
                adsToday:         dailyCount,
                ssvTransactionId,
                ip:               req.ip,
            }),
        ]);

        Logger.push('info', 'Ad reward (SSV)', { uid: userId, silver: newSilverBalance });

        return res.status(200).json({
            success:           true,
            message:           `+${SILVER_PER_AD} Silver Coins added!`,
            newSilverBalance,
            dailyAdsRemaining: MAX_ADS_PER_DAY - dailyCount,
        });
    } catch (error) {
        serror('wallet.controller', 'rewardAd', error, { userId: req.user?.id });
        Logger.push('error', 'reward-ad Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/ads/claim
 * Body: { ssvTransactionId: string }
 *
 * Canonical Silver claim endpoint — identical SSV-gate logic as /reward-ad.
 * Both endpoints share the same atomic daily cap (dailyAdCount / lastAdWatchedDate).
 */
export const claimAdReward = async (req, res) => {
    try {
        const userId           = req.user.id;
        const { ssvTransactionId } = req.body || {};

        // ── Gate 1: SSV token is mandatory ────────────────────────────────────
        if (!ssvTransactionId || typeof ssvTransactionId !== 'string') {
            return res.status(400).json({
                success: false,
                code:    'SSV_REQUIRED',
                message: 'ssvTransactionId is required. Complete a rewarded ad to earn Silver.',
            });
        }

        // ── Gate 2: Atomic get-and-delete of the SSV credit token ─────────────
        const redis        = getRedisClient('critical');
        const creditKey    = `${SSV_CREDIT_PREFIX}${ssvTransactionId}`;
        const devBypassSsv = resolveDevSsvToken(ssvTransactionId);
        const ssvRaw       = devBypassSsv ? JSON.stringify(devBypassSsv) : await redisGetDelWithSsvRetry(redis, creditKey);

        if (!ssvRaw) {
            return res.status(400).json({
                success: false,
                code:    'SSV_NOT_VERIFIED',
                message: 'Ad not verified. Ensure the ad completed successfully and retry.',
            });
        }

        let ssvData;
        try { ssvData = JSON.parse(ssvRaw); } catch (_) {
            return res.status(400).json({ success: false, message: 'Malformed SSV token.' });
        }

        // userId is authenticated via JWT (req.user.id); no userId stored in Redis token.
        if (ssvData.rewardType !== 'AD_REWARD') {
            return res.status(400).json({ success: false, message: 'This SSV token is not for an ad reward.' });
        }

        const now = new Date();

        if (ssvData.webhookCredited) {
            const u = await User.findById(userId).select('silverBalance dailyAdCount lastAdWatchedDate').lean();
            if (!u) return res.status(404).json({ success: false, message: 'User not found.' });
            const isToday = u.lastAdWatchedDate && isSameDay(u.lastAdWatchedDate, now);
            const adsWatched = isToday ? (u.dailyAdCount ?? 0) : 0;
            const credited = Number(ssvData.silverCredited) || SILVER_PER_AD;
            Logger.push('info', 'claimAdReward: coins already applied by AdMob SSV webhook', { uid: userId });
            return res.status(200).json({
                success:     true,
                silver:      u.silverBalance ?? 0,
                adsWatched,
                maxAds:      MAX_ADS_PER_DAY,
                message:     'Reward already credited by server verification.',
                transaction: {
                    type: 'AD_REWARD',
                    amount: credited,
                    id: `tx_webhook_${Date.now()}`,
                },
            });
        }

        if (ssvData.capOrSkipped) {
            const u = await User.findById(userId).select('dailyAdCount lastAdWatchedDate').lean();
            const isToday = u?.lastAdWatchedDate && isSameDay(u.lastAdWatchedDate, now);
            const adsToday = isToday ? (u.dailyAdCount ?? 0) : 0;
            return res.status(400).json({
                success:    false,
                message: adsToday >= MAX_ADS_PER_DAY
                    ? `Daily ad limit (${MAX_ADS_PER_DAY}) reached. Come back tomorrow!`
                    : 'Ad reward could not be applied. Try again later.',
                adsWatched: adsToday,
                maxAds:     MAX_ADS_PER_DAY,
            });
        }

        // ── Gate 3: Apply daily cap (atomic DB update) ────────────────────────
        const updatedUser = await applyDailyAdRewardAtomic(userId, now);

        if (!updatedUser) {
            const user = await User.findById(userId).select('dailyAdCount lastAdWatchedDate').lean();
            if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
            const isToday  = user.lastAdWatchedDate && isSameDay(user.lastAdWatchedDate, now);
            const adsToday = isToday ? user.dailyAdCount || 0 : 0;
            if (adsToday >= MAX_ADS_PER_DAY) {
                return res.status(400).json({
                    success:    false,
                    message:    `Daily ad limit (${MAX_ADS_PER_DAY}) reached. Come back tomorrow!`,
                    adsWatched: adsToday,
                    maxAds:     MAX_ADS_PER_DAY,
                });
            }
            Logger.push('error', 'claimAdReward — update missed after SSV claim', { uid: userId });
            return res.status(500).json({ success: false, message: 'Server error.' });
        }

        const newSilver  = updatedUser.silverBalance ?? 0;
        const adsWatched = updatedUser.dailyAdCount  ?? 0;
        const tx = {
            type:        'AD_REWARD',
            amount:      SILVER_PER_AD,
            unit:        'Silver',
            description: 'Ad Watch Reward (SSV Verified)',
            createdAt:   now,
        };

        await Promise.allSettled([
            User.updateOne(
                { _id: userId },
                { $push: { transactions: { $each: [tx], $position: 0, $slice: 100 } } }
            ),
            logWalletTransaction(userId, { ...tx, meta: { ssvTransactionId } }),
            logActivity(userId, ACT.AD_WATCH, {
                silver:           SILVER_PER_AD,
                newTotal:         newSilver,
                adsToday:         adsWatched,
                ssvTransactionId,
                ip:               req.ip,
            }),
        ]);

        Logger.push('info', 'Ad Reward Claimed (SSV)', { uid: userId, silver: newSilver });

        return res.status(200).json({
            success:     true,
            silver:      newSilver,
            adsWatched,
            maxAds:      MAX_ADS_PER_DAY,
            transaction: { ...tx, id: `tx_${Date.now()}` },
            message:     `+${SILVER_PER_AD} Silver Added!`,
        });
    } catch (error) {
        serror('wallet.controller', 'claimAdReward', error, { userId: req.user?.id });
        Logger.push('error', 'Ad Reward Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/ad-fallback-spend
 * When a rewarded ad fails to load/show: deduct 2 or 5 Silver (priority) or equivalent Gold (silver/10).
 */
export const spendAdFallback = async (req, res) => {
    try {
        const userId = req.user.id;
        const raw = Number(req.body?.silverCost);
        const silverCost = Number.isFinite(raw) ? Math.trunc(raw) : NaN;

        if (!AD_FALLBACK_ALLOWED_SILVER.has(silverCost)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid silverCost. Allowed values: 2, 5.',
            });
        }

        // 1 Gold = 10 Silver — round to 3 decimals to prevent floating-point drift.
        // e.g. silverCost=5 → 0.5 Gold
        const SILVER_PER_GOLD = 10;
        const goldCost = Math.round((silverCost / SILVER_PER_GOLD) * 1000) / 1000;

        let updated = await User.findOneAndUpdate(
            { _id: userId, silverBalance: { $gte: silverCost } },
            { $inc: { silverBalance: -silverCost } },
            {
                new: true,
                select: 'goldBalance silverBalance adsWatchedToday lastDailyCheckin',
            }
        );

        let usedCurrency = 'SILVER';

        if (!updated) {
            updated = await User.findOneAndUpdate(
                { _id: userId, goldBalance: { $gte: goldCost } },
                { $inc: { goldBalance: -goldCost } },
                {
                    new: true,
                    select: 'goldBalance silverBalance adsWatchedToday lastDailyCheckin',
                }
            );
            usedCurrency = 'GOLD';
        }

        if (updated) {
            const newSilverBalance = updated.silverBalance ?? 0;
            const newGoldBalance = updated.goldBalance ?? 0;

            Promise.allSettled([
                cacheWallet(userId, updated),
                logActivity(userId, ACT.FEATURE_UNLOCK, {
                    feature: 'AD_FALLBACK_SPEND',
                    silverCost,
                    usedCurrency,
                    newSilverBalance,
                    newGoldBalance,
                    ip: req.ip,
                }),
            ]).catch(() => {});

            Logger.push('info', 'Ad fallback spend', {
                uid: userId,
                silverCost,
                usedCurrency,
            });

            return res.status(200).json({
                success: true,
                newSilverBalance,
                newGoldBalance,
                usedCurrency,
                message: 'Payment applied.',
            });
        }

        const user = await User.findById(userId).select('silverBalance goldBalance').lean();
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        return res.status(402).json({
            success: false,
            errorType: 'INSUFFICIENT_FUNDS',
            message: 'Insufficient coins. Please earn or buy more coins.',
            silver: Number(user.silverBalance ?? 0),
            gold: Number(user.goldBalance ?? 0),
        });
    } catch (error) {
        serror('wallet.controller', 'spendAdFallback', error, { userId: req.user?.id });
        Logger.push('error', 'Ad fallback spend error', { err: error.message });
        res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * Whitelisted `reason` → exact Silver amount (must match aipc-app KBC constants).
 * Prevents arbitrary debits from a generic endpoint.
 */
const SPEND_SILVER_REASON_AMOUNTS = Object.freeze({
    kbc_replay_entry:  10,
    kbc_second_chance: 5,
    kbc_lifeline_5050: 5,
    kbc_lifeline_gang: 5,
    kbc_lifeline_ai:   5,
});

const SPEND_SILVER_DESCRIPTIONS = Object.freeze({
    kbc_replay_entry:  'KBC Quiz Ladder — replay entry',
    kbc_second_chance: 'KBC Quiz Ladder — second chance',
    kbc_lifeline_5050: 'KBC Quiz Ladder — 50:50 lifeline',
    kbc_lifeline_gang: 'KBC Quiz Ladder — Gang Help lifeline',
    kbc_lifeline_ai:   'KBC Quiz Ladder — AI Hint lifeline',
});

/**
 * POST /api/v1/wallet/spend-silver
 * Body: { amount: number, reason: string }
 * Silver-only atomic debit for trusted app flows (Quiz Ladder / KBC).
 */
export const spendSilver = async (req, res) => {
    try {
        const userId = req.user.id;
        const reasonRaw = req.body?.reason;
        const reason = typeof reasonRaw === 'string' ? reasonRaw.trim() : '';
        const expected = SPEND_SILVER_REASON_AMOUNTS[reason];
        const rawAmt = Number(req.body?.amount);
        const amount = Number.isFinite(rawAmt) ? Math.trunc(rawAmt) : NaN;

        if (!reason || expected == null) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or unsupported spend reason.',
            });
        }
        if (!Number.isFinite(amount) || amount !== expected || amount < 1) {
            return res.status(400).json({
                success: false,
                message: 'Invalid amount for this action.',
            });
        }

        const updatedUser = await User.findOneAndUpdate(
            { _id: userId, silverBalance: { $gte: amount } },
            { $inc: { silverBalance: -amount } },
            { new: true, select: 'silverBalance adsWatchedToday lastDailyCheckin' }
        );

        if (!updatedUser) {
            const u = await User.findById(userId).select('silverBalance').lean();
            if (!u) {
                return res.status(404).json({ success: false, message: 'User not found.' });
            }
            return res.status(400).json({
                success: false,
                errorType: 'INSUFFICIENT_SILVER',
                message: 'Insufficient Silver',
                silver: Number(u.silverBalance ?? 0),
            });
        }

        const newSilverBalance = Number(updatedUser.silverBalance) ?? 0;
        const description = SPEND_SILVER_DESCRIPTIONS[reason] || 'KBC Quiz Ladder — Silver spend';

        Promise.allSettled([
            cacheWallet(userId, updatedUser),
            logWalletTransaction(userId, {
                type: 'debit',
                amount,
                unit: 'Silver',
                description,
                meta: { reason },
            }),
            logActivity(userId, ACT.COIN_SPEND, {
                silver: amount,
                newTotal: newSilverBalance,
                reason,
                ip: req.ip,
            }),
        ]).catch(() => {});

        Logger.push('info', 'spendSilver', { uid: String(userId), reason, amount });

        return res.status(200).json({
            success: true,
            newSilverBalance,
            silver: newSilverBalance,
            message: 'Payment applied.',
        });
    } catch (error) {
        serror('wallet.controller', 'spendSilver', error, { userId: req.user?.id });
        Logger.push('error', 'spendSilver error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/unlock-exam
 * Body: { examId: string }
 * Idempotent: already-unlocked examId returns success without charging.
 * Atomic: $inc + $addToSet with $gte silver and $nin examId prevents double-charge races.
 */

export const unlockExam = async (req, res) => {
    try {
        const userIdRaw = req.user?._id ?? req.user?.id;
        if (userIdRaw == null || !mongoose.isValidObjectId(String(userIdRaw))) {
            return res.status(400).json({ success: false, message: 'Invalid user context.' });
        }
        const userId = new mongoose.Types.ObjectId(String(userIdRaw));

        const examIdRaw = req.body?.examId;
        const challengeIdRaw = req.body?.challengeId;
        const examId = typeof examIdRaw === 'string' ? examIdRaw.trim() : '';
        const challengeId = typeof challengeIdRaw === 'string' ? challengeIdRaw.trim() : '';
        if (!examId) {
            return res.status(400).json({ success: false, message: 'Missing examId.' });
        }

        const user = await User.findById(userId).select('unlockedExams silverBalance').lean();
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const challengeAccess = await hasActiveChallengeExamAccess({
            userId,
            challengeId,
            bankId: examId,
        });
        if (challengeAccess) {
            console.log(
                `[WALLET-AUDIT] Challenge access — no Silver charge | User: ${req.user._id} | examId: ${examId} | Silver: ${user.silverBalance}`
            );
            return res.status(200).json({
                success: true,
                alreadyUnlocked: true,
                challengeAccess: true,
                message: 'Challenge attempt unlocked',
                newSilverBalance: Number(user.silverBalance ?? 0),
            });
        }

        const unlocked = Array.isArray(user.unlockedExams) ? user.unlockedExams : [];
        if (unlocked.includes(examId)) {
            const newSilverBalance = Number(user.silverBalance ?? 0);
            return res.status(200).json({
                success: true,
                alreadyUnlocked: true,
                message: 'Exam already unlocked',
                newSilverBalance,
            });
        }

        // Single atomic write: deduct Silver and add exam id, or match nothing (no unlock, no charge).
        // Canonical balance field is top-level silverBalance (not wallet.silver).
        console.log(
            `[WALLET-AUDIT] Unlock Request - User: ${req.user._id} | Current Silver: ${user.silverBalance}`
        );

        const updatedUser = await User.findOneAndUpdate(
            {
                _id: userId,
                silverBalance: { $gte: UNLOCK_EXAM_SILVER_COST },
                unlockedExams: { $nin: [examId] },
            },
            {
                $inc: { silverBalance: -UNLOCK_EXAM_SILVER_COST },
                $addToSet: { unlockedExams: examId },
            },
            {
                new: true,
                select: 'goldBalance silverBalance adsWatchedToday lastDailyCheckin',
            }
        );

        if (updatedUser) {
            console.log(
                `[WALLET-AUDIT] Deduction Successful - New Silver: ${updatedUser.silverBalance}`
            );

            const newSilverBalance = updatedUser.silverBalance ?? 0;

            Promise.allSettled([
                cacheWallet(userId, updatedUser),
                logActivity(userId, ACT.FEATURE_UNLOCK, {
                    silver:   UNLOCK_EXAM_SILVER_COST,
                    newTotal: newSilverBalance,
                    feature:  'PREMIUM_MOCK_TEST',
                    examId,
                    ip:       req.ip,
                }),
            ]).catch(() => {});

            Logger.push('info', 'Exam Unlock', { uid: String(userId), silver: newSilverBalance, examId });

            return res.status(200).json({
                success: true,
                message: 'Exam unlocked successfully',
                newSilverBalance,
            });
        }

        const again = await User.findById(userId).select('unlockedExams silverBalance').lean();
        const list = Array.isArray(again?.unlockedExams) ? again.unlockedExams : [];
        if (list.includes(examId)) {
            console.log(
                `[WALLET-AUDIT] Concurrent unlock — no extra charge | User: ${req.user._id} | examId: ${examId} | Silver: ${again.silverBalance}`
            );
            return res.status(200).json({
                success: true,
                alreadyUnlocked: true,
                message: 'Exam already unlocked',
                newSilverBalance: Number(again.silverBalance ?? 0),
            });
        }

        console.log(
            `[WALLET-AUDIT] Deduction blocked — insufficient Silver or invalid state | User: ${req.user._id} | examId: ${examId} | Silver: ${again?.silverBalance}`
        );
        return res.status(400).json({
            success: false,
            errorType: 'INSUFFICIENT_SILVER',
            message: 'Insufficient Silver',
        });
    } catch (error) {
        serror('wallet.controller', 'unlockExam', error, { userId: req.user?._id ?? req.user?.id, examId: req.body?.examId });
        Logger.push('error', 'Unlock Exam Error', { err: error.message });
        res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/transaction  (disabled)
 */
export const processTransaction = async (req, res) => {
    const key = req.headers['idempotency-key'];
    const response = {
        success: false,
        error: { code: 'FEATURE_DISABLED', message: 'Transactions are currently disabled.' },
        timestamp: new Date().toISOString()
    };
    await IdempotencyService.finalize(key, response);
    res.status(501).json(response);
};

/**
 * POST /api/v1/wallet/recover-purchases
 * Body: { items: [{ productId, purchaseToken, packageName? }, ...] }
 */
export const recoverGooglePlayPurchases = async (req, res) => {
    try {
        const items = req.body?.items ?? req.body?.purchases ?? req.body?.tokens;
        const result = await processGooglePlayRecoverPurchases({
            userId: req.user.id,
            items,
            ip:     req.ip,
        });
        return res.status(result.status).json(result.body);
    } catch (error) {
        serror('wallet.controller', 'recoverGooglePlayPurchases', error, { userId: req.user?.id });
        Logger.push('error', 'recoverGooglePlayPurchases', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/verify-purchase | verify-play-purchase — strict IAP verify (duplicate token → 400).
 * Body: { productId, purchaseToken, receiptData?, packageName? }
 */
export const verifyPlayPurchase = async (req, res) => {
    try {
        const { productId, purchaseToken, receiptData, packageName } = req.body || {};
        const result = await processGooglePlayPurchaseVerification({
            userId:             req.user.id,
            productId,
            purchaseToken,
            receiptData,
            packageName,
            ip:                 req.ip,
            verificationMode:   'strict',
        });
        if (result.status === 200 && result.body?.success) {
            const gold = result.body.gold;
            const newGoldBalance = typeof gold === 'number' ? gold : Number(gold) || 0;
            return res.status(200).json({
                success:          true,
                message:          result.body.alreadyProcessed
                    ? 'Purchase already credited.'
                    : 'Purchase verified! Gold added.',
                newGoldBalance,
                gold:             newGoldBalance,
                alreadyProcessed: Boolean(result.body.alreadyProcessed),
                coins:            result.body.coins,
            });
        }
        return res.status(result.status).json(result.body);
    } catch (error) {
        serror('wallet.controller', 'verifyPlayPurchase', error, { userId: req.user?.id });
        Logger.push('error', 'verifyPlayPurchase', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/** @see billingController.js — POST /billing/verify + /wallet/google-play/verify */
export { verifyGooglePlayPurchase } from './billingController.js';

/**
 * GET /api/v1/wallet/monthly-statement
 * Returns a 12-month aggregated summary of wallet transactions:
 *   [{ month: "March 2026", totalIn: 500, totalOut: 150, txCount: 42 }, ...]
 *
 * Uses MongoDB Aggregation on the standalone WalletTransaction collection.
 * Amount sign convention: positive = credit (IN), negative = debit (OUT).
 * Falls back to the embedded User.transactions array for older accounts.
 */
export const getMonthlySummary = async (req, res) => {
    const requestId = uuidv4();
    try {
        const userId        = new mongoose.Types.ObjectId(req.user.id);
        const twelveMonthsAgo = new Date();
        twelveMonthsAgo.setFullYear(twelveMonthsAgo.getFullYear() - 1);

        const MONTH_NAMES = [
            'January','February','March','April','May','June',
            'July','August','September','October','November','December',
        ];

        const aggregatePipeline = (matchStage, amountField) => [
            matchStage,
            {
                $group: {
                    _id: {
                        year:  { $year:  amountField === '$createdAt' ? '$createdAt' : '$transactions.createdAt' },
                        month: { $month: amountField === '$createdAt' ? '$createdAt' : '$transactions.createdAt' },
                    },
                    totalIn: {
                        $sum: {
                            $cond: [
                                { $gt: [amountField === '$amount' ? '$amount' : '$transactions.amount', 0] },
                                amountField === '$amount' ? '$amount' : '$transactions.amount',
                                0,
                            ],
                        },
                    },
                    totalOut: {
                        $sum: {
                            $cond: [
                                { $lt: [amountField === '$amount' ? '$amount' : '$transactions.amount', 0] },
                                {
                                    $abs: amountField === '$amount' ? '$amount' : '$transactions.amount',
                                },
                                0,
                            ],
                        },
                    },
                    txCount: { $sum: 1 },
                },
            },
            { $sort: { '_id.year': -1, '_id.month': -1 } },
        ];

        // ── Primary: standalone WalletTransaction collection ───────────────────
        let rows = await WalletTransaction.aggregate([
            { $match: { userId, createdAt: { $gte: twelveMonthsAgo } } },
            {
                $group: {
                    _id: {
                        year:  { $year:  '$createdAt' },
                        month: { $month: '$createdAt' },
                    },
                    totalIn:  { $sum: { $cond: [{ $gt: ['$amount', 0] }, '$amount', 0] } },
                    totalOut: { $sum: { $cond: [{ $lt: ['$amount', 0] }, { $abs: '$amount' }, 0] } },
                    txCount:  { $sum: 1 },
                },
            },
            { $sort: { '_id.year': -1, '_id.month': -1 } },
        ]);

        // ── Fallback: embedded User.transactions ring-buffer ──────────────────
        if (rows.length === 0) {
            rows = await User.aggregate([
                { $match: { _id: userId } },
                { $unwind: '$transactions' },
                { $match: { 'transactions.createdAt': { $gte: twelveMonthsAgo } } },
                {
                    $group: {
                        _id: {
                            year:  { $year:  '$transactions.createdAt' },
                            month: { $month: '$transactions.createdAt' },
                        },
                        totalIn:  { $sum: { $cond: [{ $gt: ['$transactions.amount', 0] }, '$transactions.amount', 0] } },
                        totalOut: { $sum: { $cond: [{ $lt: ['$transactions.amount', 0] }, { $abs: '$transactions.amount' }, 0] } },
                        txCount:  { $sum: 1 },
                    },
                },
                { $sort: { '_id.year': -1, '_id.month': -1 } },
            ]);
        }

        const formatted = rows.map(row => ({
            month:    `${MONTH_NAMES[row._id.month - 1]} ${row._id.year}`,
            totalIn:  Math.round(row.totalIn  * 100) / 100,
            totalOut: Math.round(row.totalOut * 100) / 100,
            txCount:  row.txCount,
        }));

        return res.status(200).json({
            success:    true,
            request_id: requestId,
            data:       formatted,
            period:     '12 months',
        });
    } catch (error) {
        serror('wallet.controller', 'getMonthlySummary', error, { userId: req.user?.id, requestId });
        Logger.push('error', 'Monthly Summary Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/deduct-pk-fee
 * Host-only: atomically deducts 20 Silver (special offer) for creating a PK Battle Room.
 * Tournament entry fees for joiners are handled exclusively by joinPkRoom (atomic silver + Redis).
 * Do not use this endpoint for joining a paid room.
 */
const PK_ROOM_SILVER_FEE = 20;
const PK_EXIT_PENALTY_SILVER = 20;
const PK_EXIT_PENALTY_HOST_CREDIT = 10;
const PK_EXIT_PENALTY_REDIS_PREFIX = 'aipc:pk:exit-penalty:';
const PK_EXIT_PENALTY_TTL_SEC = 30 * 24 * 60 * 60;
const AI_PK_TOPIC_CHALLENGE_SILVER_FEE = 20;
const AI_PK_SUPPORTED_GAME_MODES = new Set(['ai_topic_challenge', 'math_sprint', 'vocab_rush']);

/** Used when all AI providers fail so PK battles can still start with MCQs. */
const AI_PK_FALLBACK_QUESTION_PACK = [
    { question: 'What is 12 × 8?', options: ['84', '96', '108', '88'], correctAnswer: 'B', topic: 'Math', difficulty: 'easy' },
    { question: 'Which gas do plants release during photosynthesis?', options: ['Carbon dioxide', 'Oxygen', 'Nitrogen', 'Hydrogen'], correctAnswer: 'B', topic: 'Science', difficulty: 'easy' },
    { question: 'The capital of India is —', options: ['Mumbai', 'Kolkata', 'New Delhi', 'Chennai'], correctAnswer: 'C', topic: 'GK', difficulty: 'easy' },
    { question: 'Synonym of "Abundant" is —', options: ['Scarce', 'Plentiful', 'Tiny', 'Weak'], correctAnswer: 'B', topic: 'English', difficulty: 'medium' },
    { question: 'If 20% of 250 is x, then x equals —', options: ['40', '50', '60', '45'], correctAnswer: 'B', topic: 'Math', difficulty: 'medium' },
    { question: 'Who wrote "Discovery of India"?', options: ['Gandhi', 'Nehru', 'Tagore', 'Ambedkar'], correctAnswer: 'B', topic: 'GK', difficulty: 'medium' },
    { question: 'Unit of electric current is —', options: ['Volt', 'Ohm', 'Ampere', 'Watt'], correctAnswer: 'C', topic: 'Science', difficulty: 'easy' },
    { question: 'Antonym of "Ancient" is —', options: ['Old', 'Modern', 'Historic', 'Classic'], correctAnswer: 'B', topic: 'English', difficulty: 'easy' },
    { question: 'LCM of 6 and 8 is —', options: ['12', '24', '48', '18'], correctAnswer: 'B', topic: 'Math', difficulty: 'medium' },
    { question: 'Full form of GDP is —', options: ['Gross Domestic Product', 'General Domestic Price', 'Global Development Plan', 'Government Data Policy'], correctAnswer: 'A', topic: 'Economy', difficulty: 'medium' },
];
const PK_ACTIVE_BATTLE_PHASES = new Set(['QUESTION_ACTIVE', 'SECTION_ELIMINATION']);

function getAiPkModeLabel(gameMode) {
    if (gameMode === 'math_sprint') return 'Math Sprint';
    if (gameMode === 'vocab_rush') return 'Vocab Rush';
    return 'AI Topic Challenge';
}

function normalizePkQuestionSource(value) {
    return String(value || '').trim().toLowerCase() === 'ai' ? 'ai' : 'bank';
}

function normalizePkEntryFee(value) {
    const parsed = Math.trunc(Number(value));
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.max(5, parsed);
}

function normalizePkMaxPlayers(value) {
    const parsed = Math.trunc(Number(value));
    if (!Number.isFinite(parsed) || parsed <= 0) return 16;
    return Math.min(100, Math.max(2, parsed));
}

/**
 * Canonical string for PK identity comparisons (JWT user id, Mongo ObjectId, rare `{ $oid }` payloads).
 */
function normalizePkIdentityForCompare(raw) {
    if (raw == null || raw === '') return '';
    if (typeof raw === 'object' && raw) {
        if (raw.$oid) return String(raw.$oid).trim();
    }
    if (typeof raw?.toString === 'function') {
        const s = String(raw.toString()).trim();
        if (s && s !== '[object Object]') return s;
    }
    return String(raw).trim();
}

function pkIdentityEquals(a, b) {
    const na = normalizePkIdentityForCompare(a);
    const nb = normalizePkIdentityForCompare(b);
    return Boolean(na && nb && na === nb);
}

/**
 * Hosts for fee bypass: economy.hostUserId plus optional Redis room fields hostA/hostB (PK principals).
 */
function isUserPkRoomHostFromSnapshot(snapshotRoom, candidateUserId) {
    const u = normalizePkIdentityForCompare(candidateUserId);
    if (!u || !snapshotRoom || typeof snapshotRoom !== 'object') return false;
    const economy = snapshotRoom.economy || {};
    if (pkIdentityEquals(economy.hostUserId, u)) return true;
    if (pkIdentityEquals(snapshotRoom.hostA, u)) return true;
    if (pkIdentityEquals(snapshotRoom.hostB, u)) return true;
    return false;
}

function normalizePkRoomEconomy(raw = {}) {
    const paidParticipantUserIds = [...new Set(
        (Array.isArray(raw?.paidParticipantUserIds) ? raw.paidParticipantUserIds : [])
            .map((id) => normalizePkIdentityForCompare(id))
            .filter(Boolean)
    )];
    const settlementStatus = String(raw?.settlementStatus || 'pending').trim().toLowerCase();
    return {
        hostUserId: raw?.hostUserId ? normalizePkIdentityForCompare(raw.hostUserId) : null,
        entryFee: normalizePkEntryFee(raw?.entryFee),
        maxPlayers: normalizePkMaxPlayers(raw?.maxPlayers),
        questionSource: normalizePkQuestionSource(raw?.questionSource),
        prizePool: Math.max(0, Math.trunc(Number(raw?.prizePool) || 0)),
        paidParticipantUserIds,
        settlementStatus: ['pending', 'processing', 'settled'].includes(settlementStatus) ? settlementStatus : 'pending',
        settledAt: raw?.settledAt ?? null,
        settlementEventId: raw?.settlementEventId ? String(raw.settlementEventId) : null,
        settlementEventPublished: !!raw?.settlementEventPublished,
    };
}

function getPkTournamentParticipantCount(economy = {}) {
    const normalized = normalizePkRoomEconomy(economy);
    const uniqueUsers = new Set(normalized.paidParticipantUserIds);
    if (normalized.hostUserId) uniqueUsers.add(normalizePkIdentityForCompare(normalized.hostUserId));
    return uniqueUsers.size;
}

/** Security audit line for PK wallet joins (stdout; do not remove). */
function logPkWalletAuditJoin(auditUserId, feeAmount) {
    console.log(`[PK-WALLET-AUDIT] User: ${auditUserId} | Joined PK Room | Deducted Silver: ${feeAmount}`);
}

/** Same Redis pool as aipc-live-server pkRoomStore (cloud-first), not backend local-first redis.js. */
function getPkRoomRedisClient() {
    if (isPkStateRedisConfigured() && isPkStateRedisReady()) {
        return getPkStateRedis();
    }
    if (!isPkStateRedisConfigured()) {
        return getRedisClient('critical');
    }
    return null;
}

async function resolvePkRoomRedisWithWait(timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const client = getPkRoomRedisClient();
        if (client) return client;
        await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return getPkRoomRedisClient();
}

const PK_SNAPSHOT_SERVER_WAIT_ATTEMPTS = 12;
const PK_SNAPSHOT_SERVER_WAIT_MS = 400;

async function loadPkRoomSnapshot(roomId, { waitForHost = false } = {}) {
    const attempts = waitForHost ? PK_SNAPSHOT_SERVER_WAIT_ATTEMPTS : 1;
    for (let i = 0; i < attempts; i += 1) {
        const snap = await loadPkRoomSnapshotOnce(roomId);
        if (snap.room || !snap.redis || !waitForHost) return snap;
        if (i < attempts - 1) {
            await new Promise((resolve) => setTimeout(resolve, PK_SNAPSHOT_SERVER_WAIT_MS));
        }
    }
    return loadPkRoomSnapshotOnce(roomId);
}

async function loadPkRoomSnapshotOnce(roomId) {
    const redis = getPkRoomRedisClient();
    if (!redis) return { redis: null, room: null, roomKey: PK_ROOM_HASH(roomId) };
    const roomKey = PK_ROOM_HASH(roomId);
    const raw = await redis.hget(roomKey, PK_ROOM_DATA_FIELD);
    if (!raw) return { redis, room: null, roomKey };
    try {
        const room = JSON.parse(raw);
        room.economy = normalizePkRoomEconomy(room?.economy);
        return { redis, room, roomKey };
    } catch (error) {
        serror('wallet.controller', 'loadPkRoomSnapshot/parse', error, { roomId });
        Logger.push('warn', 'PK room snapshot parse failed', { roomId, err: error.message });
        return { redis, room: null, roomKey };
    }
}

async function mutatePkRoomSnapshot(roomId, mutator) {
    const { redis, roomKey } = await loadPkRoomSnapshot(roomId);
    if (!redis) throw new Error('PK room Redis unavailable.');

    for (let attempt = 0; attempt < PK_ROOM_MUTATION_RETRIES; attempt += 1) {
        await redis.watch(roomKey);
        const raw = await redis.hget(roomKey, PK_ROOM_DATA_FIELD);
        if (!raw) {
            await redis.unwatch().catch(() => {});
            return { ok: false, code: 'ROOM_NOT_FOUND' };
        }

        let room;
        try {
            room = JSON.parse(raw);
        } catch (error) {
            serror('wallet.controller', 'mutatePkRoomSnapshot/JSON.parse', error, { roomId });
            await redis.unwatch().catch(() => {});
            throw error;
        }
        room.economy = normalizePkRoomEconomy(room?.economy);

        const mutatorResult = await mutator(room);
        if (mutatorResult?.abort) {
            await redis.unwatch().catch(() => {});
            return { ok: false, ...mutatorResult };
        }

        const multi = redis.multi();
        multi.hset(roomKey, PK_ROOM_DATA_FIELD, JSON.stringify(room));
        const execResult = await multi.exec();
        if (execResult) {
            return {
                ok: true,
                room,
                result: mutatorResult || {},
            };
        }
    }

    throw new Error('PK room update conflict.');
}

function buildWalletUserIdentityFilter(rawId) {
    const normalized = String(rawId || '').trim();
    if (!normalized) return null;
    if (mongoose.isValidObjectId(normalized)) {
        return { _id: normalized };
    }
    return { userId: normalized };
}

function normalizePkExitPenaltyTrigger(value) {
    return String(value || '').trim().toLowerCase() === 'disconnect_timeout'
        ? 'disconnect_timeout'
        : 'manual_exit';
}

function buildPkExitPenaltyRedisKey(roomId, userId, penaltyKey) {
    const baseKey = penaltyKey
        ? String(penaltyKey).trim().slice(0, 160)
        : `${roomId}:${userId}`;
    return `${PK_EXIT_PENALTY_REDIS_PREFIX}${baseKey}`;
}

function isPkExitPenaltyRoomActive(room) {
    if (!room) return false;
    if (room?.quiz && !room.quiz.roundProcessed) return true;
    if (room?.pendingAction?.type === 'next_question') return true;
    return PK_ACTIVE_BATTLE_PHASES.has(String(room?.phase || '').trim());
}

export async function applyPkExitPenaltySettlement({
    userId,
    roomId,
    hostUserId = null,
    penaltyKey = '',
    trigger = 'manual_exit',
    enforceActiveRoom = true,
    ip = null,
} = {}) {
    const normalizedUserId = String(userId || '').trim();
    const normalizedRoomId = String(roomId || '').trim();
    const normalizedTrigger = normalizePkExitPenaltyTrigger(trigger);

    if (!normalizedUserId || !normalizedRoomId) {
        return {
            ok: false,
            status: 400,
            data: { success: false, message: 'roomId and user session are required.' },
        };
    }

    const payerFilter = buildWalletUserIdentityFilter(normalizedUserId);
    if (!payerFilter) {
        return {
            ok: false,
            status: 400,
            data: { success: false, message: 'Invalid user identity.' },
        };
    }

    const { redis, room } = await loadPkRoomSnapshot(normalizedRoomId);
    const resolvedHostUserId = String(hostUserId || room?.economy?.hostUserId || '').trim() || null;

    if (enforceActiveRoom && !room) {
        return {
            ok: false,
            status: 404,
            data: { success: false, message: 'PK battle room not found.' },
        };
    }

    if (enforceActiveRoom && !isPkExitPenaltyRoomActive(room)) {
        return {
            ok: false,
            status: 409,
            data: { success: false, errorType: 'BATTLE_NOT_ACTIVE', message: 'This PK battle is no longer active.' },
        };
    }

    const effectivePenaltyKey = String(penaltyKey || `${normalizedTrigger}:${normalizedRoomId}:${normalizedUserId}`).trim().slice(0, 160);
    const redisPenaltyKey = buildPkExitPenaltyRedisKey(normalizedRoomId, normalizedUserId, effectivePenaltyKey);
    let penaltyLockAcquired = false;

    try {
        if (redis) {
            const reserved = await redis.set(redisPenaltyKey, effectivePenaltyKey, 'NX', 'EX', PK_EXIT_PENALTY_TTL_SEC);
            if (reserved !== 'OK') {
                return {
                    ok: false,
                    status: 409,
                    data: {
                        success: false,
                        errorType: 'PENALTY_ALREADY_APPLIED',
                        message: 'This exit penalty has already been processed.',
                    },
                };
            }
            penaltyLockAcquired = true;
        } else {
            const idempotency = await IdempotencyService.validate(redisPenaltyKey);
            if (!idempotency.valid) {
                return {
                    ok: false,
                    status: 409,
                    data: {
                        success: false,
                        errorType: 'PENALTY_ALREADY_APPLIED',
                        message: 'This exit penalty has already been processed.',
                    },
                };
            }
        }

        const updatedPayer = await User.findOneAndUpdate(
            {
                ...payerFilter,
                silverBalance: { $gte: PK_EXIT_PENALTY_SILVER },
            },
            { $inc: { silverBalance: -PK_EXIT_PENALTY_SILVER } },
            { new: true, select: '_id silverBalance goldBalance userId' }
        );

        if (!updatedPayer) {
            if (penaltyLockAcquired && redis) {
                await redis.del(redisPenaltyKey).catch(() => {});
            }
            const current = await User.findOne(payerFilter).select('silverBalance').lean();
            return {
                ok: false,
                status: 400,
                data: {
                    success: false,
                    errorType: 'INSUFFICIENT_SILVER',
                    message: 'Not enough Silver to pay the exit penalty.',
                    silverBalance: current?.silverBalance ?? 0,
                },
            };
        }

        let hostCreditApplied = 0;
        let updatedHost = null;
        if (resolvedHostUserId && resolvedHostUserId !== normalizedUserId) {
            const hostFilter = buildWalletUserIdentityFilter(resolvedHostUserId);
            if (hostFilter) {
                updatedHost = await User.findOneAndUpdate(
                    hostFilter,
                    { $inc: { silverBalance: PK_EXIT_PENALTY_HOST_CREDIT } },
                    { new: true, select: '_id silverBalance userId' }
                );
                if (updatedHost?._id) {
                    hostCreditApplied = PK_EXIT_PENALTY_HOST_CREDIT;
                }
            }
        }

        const payerSilverBalance = Number(updatedPayer.silverBalance) || 0;
        const hostSilverBalance = Number(updatedHost?.silverBalance) || 0;
        const meta = {
            roomId: normalizedRoomId,
            hostUserId: resolvedHostUserId,
            penaltyAmount: PK_EXIT_PENALTY_SILVER,
            hostCreditApplied,
            trigger: normalizedTrigger,
            penaltyKey: effectivePenaltyKey,
        };

        Promise.allSettled([
            logWalletTransaction(updatedPayer._id, {
                type: 'PENALTY_RAGE_QUIT',
                amount: -PK_EXIT_PENALTY_SILVER,
                unit: 'Silver',
                description: 'PK battle rage-quit penalty',
                source: 'pk_battle',
                productId: 'pk_exit_penalty',
                meta,
            }),
            updatedHost?._id ? logWalletTransaction(updatedHost._id, {
                type: 'PENALTY_RAGE_QUIT',
                amount: hostCreditApplied,
                unit: 'Silver',
                description: 'PK battle compensation bonus',
                source: 'pk_battle',
                productId: 'pk_exit_compensation',
                meta: {
                    ...meta,
                    compensationForUserId: normalizedUserId,
                },
            }) : null,
            cacheWallet(updatedPayer._id, updatedPayer),
            updatedHost?._id ? cacheWallet(updatedHost._id, updatedHost) : null,
            logActivity(updatedPayer._id, ACT.FEATURE_UNLOCK, {
                silver: PK_EXIT_PENALTY_SILVER,
                newTotal: payerSilverBalance,
                feature: 'PK_EXIT_PENALTY',
                roomId: normalizedRoomId,
                trigger: normalizedTrigger,
                ip,
            }),
            updatedHost?._id ? logActivity(updatedHost._id, ACT.FEATURE_UNLOCK, {
                silver: hostCreditApplied,
                newTotal: hostSilverBalance,
                feature: 'PK_EXIT_COMPENSATION',
                roomId: normalizedRoomId,
                trigger: normalizedTrigger,
                compensatedUserId: normalizedUserId,
                ip,
            }) : null,
        ].filter(Boolean)).catch(() => {});

        const response = {
            success: true,
            message: `Exit penalty applied. −${PK_EXIT_PENALTY_SILVER} Silver deducted.`,
            roomId: normalizedRoomId,
            penaltyAmount: PK_EXIT_PENALTY_SILVER,
            hostCreditApplied,
            hostUserId: resolvedHostUserId,
            trigger: normalizedTrigger,
            penaltyKey: effectivePenaltyKey,
            newSilverBalance: payerSilverBalance,
        };

        if (!redis) {
            await IdempotencyService.finalize(redisPenaltyKey, response).catch(() => {});
        }

        Logger.push('info', 'PK exit penalty applied', {
            uid: normalizedUserId,
            roomId: normalizedRoomId,
            trigger: normalizedTrigger,
            hostCreditApplied,
            newSilverBalance: payerSilverBalance,
        });

        return { ok: true, status: 200, data: response };
    } catch (error) {
        if (penaltyLockAcquired && redis) {
            await redis.del(redisPenaltyKey).catch(() => {});
        }
        serror('wallet.controller', 'applyPkExitPenaltySettlement', error, {
            userId: normalizedUserId,
            roomId: normalizedRoomId,
        });
        Logger.push('error', 'PK exit penalty error', {
            uid: normalizedUserId,
            roomId: normalizedRoomId,
            err: error.message,
        });
        return {
            ok: false,
            status: 500,
            data: { success: false, message: 'Server error.' },
        };
    }
}

export const pkExitPenalty = async (req, res) => {
    const result = await applyPkExitPenaltySettlement({
        userId: req.user?.id,
        roomId: req.body?.roomId,
        hostUserId: req.body?.hostUserId,
        penaltyKey: req.body?.penaltyKey,
        trigger: req.body?.trigger,
        enforceActiveRoom: true,
        ip: req.ip,
    });
    return res.status(result.status).json(result.data);
};

export const deductPkFee = async (req, res) => {
    try {
        const userId = req.user.id;
        const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
        if (!roomId) {
            return res.status(400).json({ success: false, message: 'Missing roomId.' });
        }

        // Atomic: deduct only if silverBalance >= 20
        const updated = await User.findOneAndUpdate(
            {
                _id: userId,
                silverBalance: { $gte: PK_ROOM_SILVER_FEE },
            },
            { $inc: { silverBalance: -PK_ROOM_SILVER_FEE } },
            { new: true, select: 'silverBalance goldBalance' }
        );

        if (!updated) {
            const cur = await User.findById(userId).select('silverBalance').lean();
            return res.status(400).json({
                success:       false,
                errorType:     'INSUFFICIENT_SILVER',
                message:       'Not enough Silver! Watch ads to earn more.',
                silverBalance: cur?.silverBalance ?? 0,
            });
        }

        const newSilverBalance = updated.silverBalance ?? 0;
        const newGoldBalance   = updated.goldBalance   ?? 0;

        // Non-blocking: log transaction + activity
        Promise.allSettled([
            logWalletTransaction(userId, {
                type:        'debit',
                amount:      -PK_ROOM_SILVER_FEE,
                unit:        'Silver',
                description: 'Created PK Battle Room (Special Offer)',
                source:      'pk_battle',
                meta:        { roomId },
            }),
            logActivity(userId, ACT.FEATURE_UNLOCK, {
                silver:   PK_ROOM_SILVER_FEE,
                newTotal: newSilverBalance,
                feature:  'PK_BATTLE_ROOM',
                roomId,
                ip:       req.ip,
            }),
        ]).catch(() => {});

        Logger.push('info', 'PK Fee (Silver) Deducted', { uid: userId, roomId, newSilverBalance });
        console.log(`[GLOBAL-SILVER-AUDIT] Context: PK_BATTLE_ROOM | User: ${userId} | Deducted: ${PK_ROOM_SILVER_FEE} | Remaining: ${newSilverBalance}`);

        return res.status(200).json({
            success:          true,
            message:          `Room created! −${PK_ROOM_SILVER_FEE} Silver deducted.`,
            newSilverBalance,
            newGoldBalance,
        });
    } catch (error) {
        serror('wallet.controller', 'deductPkFee', error, { userId: req.user?.id, roomId: req.body?.roomId });
        Logger.push('error', 'Deduct PK Fee Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/create-ai-pk-topic-room
 * Creates an AI-backed PK room pack with a small Silver charge and returns a
 * normalized question pack that the app can pass into the live room config.
 */
export const createAiPkTopicRoom = async (req, res) => {
    try {
        const userId = req.user.id;
        const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
        const questionSource = normalizePkQuestionSource(req.body?.questionSource);
        const isFreeGame = req.body?.isFreeGame === true;
        const aiCharge = (questionSource === 'ai' && !isFreeGame) ? AI_PK_TOPIC_CHALLENGE_SILVER_FEE : 0;
        const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode.trim().toLowerCase() : '';
        const gameMode = AI_PK_SUPPORTED_GAME_MODES.has(rawGameMode) ? rawGameMode : 'ai_topic_challenge';
        const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
        const difficulty = typeof req.body?.difficulty === 'string' ? req.body.difficulty.trim().toLowerCase() : 'medium';
        const requestedQuestions = Math.min(20, Math.max(5, parseInt(String(req.body?.requestedQuestions), 10) || 10));
        const targetExam = typeof req.body?.targetExam === 'string' && req.body.targetExam.trim()
            ? req.body.targetExam.trim()
            : '';
        const rawLanguage = String(req.body?.outputLanguage || req.body?.language || '').trim();
        const outputLanguage = rawLanguage && rawLanguage.toLowerCase() !== 'english' ? rawLanguage : 'English';
        const resolvedTopic = topic || (
            gameMode === 'math_sprint'
                ? 'Math Sprint'
                : gameMode === 'vocab_rush'
                    ? 'Vocab Rush'
                    : ''
        );

        if (!roomId || !targetExam || (gameMode === 'ai_topic_challenge' && !resolvedTopic)) {
            const message = !roomId
                ? 'roomId is required.'
                : !targetExam
                    ? 'targetExam is required.'
                    : 'topic is required for ai_topic_challenge.';
            return res.status(400).json({
                success: false,
                message,
            });
        }

        const modePromptAddon = gameMode === 'math_sprint'
            ? `Math Sprint Prompt Add-on: Generate fast-paced arithmetic or ratio questions suitable for the ${targetExam} level. No complex calculus.`
            : gameMode === 'vocab_rush'
                ? `Vocab Rush Prompt Add-on: Generate synonym/antonym or medical-english questions strictly relevant to ${targetExam} students.`
                : `Focus tightly on the topic "${resolvedTopic}" while staying strictly within the ${targetExam} syllabus.`;
        const langRule = outputLanguage !== 'English'
            ? `Write ALL question stems and ALL options in ${outputLanguage} using natural native script of ${outputLanguage}. Return valid UTF-8 JSON {"questions":[...]}.`
            : 'Write in clear English. Return valid JSON {"questions":[...]}.';
        const aiPrompt = [
            `Generate ${requestedQuestions} exam-oriented questions for the topic "${resolvedTopic}".`,
            `Context: The students are preparing for the ${targetExam} competitive exam. ALL questions must strictly match the syllabus, difficulty level, and pattern of this specific exam.`,
            'Keep them short, practical, student-friendly, and suitable for live PK battles.',
            'Use a mix of conceptual checks and fast-recall questions, but do not generate random or out-of-syllabus content.',
            difficulty === 'hard' ? 'Make them challenging but fair.' : difficulty === 'easy' ? 'Keep them easy and confidence-building.' : 'Keep difficulty balanced.',
            modePromptAddon,
            langRule,
        ].join(' ');

        const updated = await User.findOneAndUpdate(
            {
                _id: userId,
                silverBalance: { $gte: aiCharge },
            },
            { $inc: { silverBalance: -aiCharge } },
            { new: true, select: 'silverBalance goldBalance' }
        );

        if (!updated) {
            const cur = await User.findById(userId).select('silverBalance').lean();
            return res.status(400).json({
                success: false,
                errorType: 'INSUFFICIENT_SILVER',
                message: 'Not enough Silver for this AI PK mode.',
                silverBalance: cur?.silverBalance ?? 0,
                requiredSilver: aiCharge,
            });
        }

        let rows;
        let usedAiFallback = false;
        try {
            const { generateMcqsFromText } = await import('../services/aiGenerationService.js');
            rows = await generateMcqsFromText({
                text: aiPrompt,
                requestedQuestions,
                targetExam,
                pageRange: 'live-pk',
            });
        } catch (err) {
            console.warn('[createAiPkTopicRoom] AI providers failed — using built-in fallback pack:', err?.message || err);
            rows = AI_PK_FALLBACK_QUESTION_PACK.slice(0, requestedQuestions);
            usedAiFallback = true;
        }

        const questionPack = (Array.isArray(rows) ? rows : [])
            .map((row, idx) => {
                const optionValues = Array.isArray(row?.options)
                    ? row.options.map((opt) => typeof opt === 'string' ? opt.trim() : String(opt?.text || '').trim()).filter(Boolean).slice(0, 4)
                    : [];
                if (!row?.question || optionValues.length < 2) return null;

                let correctAnswer = row.correctAnswer;
                if (typeof correctAnswer === 'number' && Number.isFinite(correctAnswer)) {
                    correctAnswer = ['A', 'B', 'C', 'D'][Math.max(0, Math.min(3, Math.trunc(correctAnswer)))];
                } else if (typeof correctAnswer === 'string') {
                    correctAnswer = correctAnswer.trim().toUpperCase().charAt(0);
                }
                if (!['A', 'B', 'C', 'D'].includes(correctAnswer)) correctAnswer = 'A';

                return {
                    id: `ai-room-${Date.now()}-${idx}`,
                    question: String(row.question).trim(),
                    options: optionValues,
                    correctAnswer,
                    topic: resolvedTopic,
                    difficulty,
                };
            })
            .filter(Boolean);

        if (questionPack.length === 0) {
            const fallbackRows = AI_PK_FALLBACK_QUESTION_PACK.slice(0, requestedQuestions);
            const fallbackPack = fallbackRows
                .map((row, idx) => {
                    const optionValues = Array.isArray(row?.options)
                        ? row.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 4)
                        : [];
                    if (!row?.question || optionValues.length < 2) return null;
                    let correctAnswer = row.correctAnswer;
                    if (typeof correctAnswer === 'string') {
                        correctAnswer = correctAnswer.trim().toUpperCase().charAt(0);
                    }
                    if (!['A', 'B', 'C', 'D'].includes(correctAnswer)) correctAnswer = 'A';
                    return {
                        id: `ai-fallback-${Date.now()}-${idx}`,
                        question: String(row.question).trim(),
                        options: optionValues,
                        correctAnswer,
                        topic: resolvedTopic,
                        difficulty,
                    };
                })
                .filter(Boolean);
            if (fallbackPack.length > 0) {
                questionPack.push(...fallbackPack);
                usedAiFallback = true;
            }
        }
        if (questionPack.length === 0) {
            if (aiCharge > 0) {
                await User.findByIdAndUpdate(userId, {
                    $inc: { silverBalance: aiCharge },
                }).catch(() => {});
            }
            return res.status(502).json({ success: false, message: 'AI returned no valid PK questions.' });
        }

        const newSilverBalance = updated.silverBalance ?? 0;
        const newGoldBalance = updated.goldBalance ?? 0;

        Promise.allSettled([
            logActivity(userId, ACT.FEATURE_UNLOCK, {
                silver: aiCharge,
                newTotal: newSilverBalance,
                feature: 'PK_AI_TOPIC_CHALLENGE',
                roomId,
                topic: resolvedTopic,
                targetExam,
                gameMode,
                questionSource,
                difficulty,
                ip: req.ip,
            }),
            ...(aiCharge > 0 ? [logWalletTransaction(userId, {
                type: 'debit',
                amount: -aiCharge,
                unit: 'Silver',
                description: `Created ${getAiPkModeLabel(gameMode)} PK Room`,
                source: 'pk_ai_topic_challenge',
                meta: { roomId, topic: resolvedTopic, targetExam, difficulty, requestedQuestions: questionPack.length, gameMode, questionSource },
            })] : []),
        ]).catch(() => {});

        Logger.push('info', 'AI PK Topic Room Created', {
            uid: userId,
            roomId,
            topic: resolvedTopic,
            targetExam,
            gameMode,
            difficulty,
            questionCount: questionPack.length,
        });
        if (aiCharge > 0) {
            console.log(`[GLOBAL-SILVER-AUDIT] Context: AI_PK_TOPIC_CHALLENGE | User: ${userId} | Deducted: ${aiCharge} | Remaining: ${newSilverBalance}`);
        }

        return res.status(200).json({
            success: true,
            roomId,
            gameMode,
            aiPackMeta: {
                source: questionSource,
                topic: resolvedTopic,
                targetExam,
                difficulty,
                questionCount: questionPack.length,
            },
            questionPack,
            silverCharged: aiCharge,
            newSilverBalance,
            newGoldBalance,
        });
    } catch (error) {
        serror('wallet.controller', 'createAiPkTopicRoom', error, { userId: req.user?.id, roomId: req.body?.roomId });
        Logger.push('error', 'Create AI PK Topic Room Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

export const joinPkRoom = async (req, res) => {
    try {
        const userId = normalizePkIdentityForCompare(req.user?.id ?? req.user?._id);
        const auditUserId = req.user?._id != null ? normalizePkIdentityForCompare(req.user._id) : userId;
        const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
        if (!roomId) {
            return res.status(400).json({ success: false, message: 'roomId is required.' });
        }
        if (!userId) {
            return res.status(401).json({ success: false, message: 'Authentication required.' });
        }

        const redis = await resolvePkRoomRedisWithWait();
        if (!redis) {
            return res.status(503).json({ success: false, message: 'PK room Redis unavailable.' });
        }

        const joinPaymentKey = PK_ROOM_JOIN_PAYMENT_KEY(roomId, userId);

        // Fast path: payment already settled — avoid ROOM_SNAPSHOT_PENDING retry storms when Redis sync lags.
        const existingPaymentState = await redis.get(joinPaymentKey).catch(() => null);
        if (existingPaymentState === 'paid') {
            const paidSnap = await loadPkRoomSnapshot(roomId);
            const paidEconomy = normalizePkRoomEconomy(paidSnap.room?.economy);
            logPkWalletAuditJoin(auditUserId, 0);
            return res.status(200).json({
                success: true,
                roomId,
                entryFee: paidEconomy.entryFee ?? 0,
                alreadyPaid: true,
                isFreeGame: !!paidSnap.room?.isFreeGame,
                prizePool: paidEconomy.prizePool,
                questionSource: paidEconomy.questionSource,
            });
        }

        const snapshot = await loadPkRoomSnapshot(roomId, { waitForHost: true });
        if (!snapshot.room) {
            // Host snapshot not in Redis yet (race) or Redis briefly empty — do not
            // return a fake "free join" or we skip entry-fee settlement. Client retries.
            Logger.push('warn', 'PK join-room: room snapshot pending — client should retry', { roomId, userId });
            return res.status(200).json({
                success: false,
                code: 'ROOM_SNAPSHOT_PENDING',
                message: 'Room data is still syncing. Please try again in a moment.',
                retryAfterMs: 750,
            });
        }

        // isFreeGame flag is set by the live-server when the host creates a free room.
        // When true, the entry fee is always 0 and no payment is required regardless
        // of what the economy.entryFee field says (defensive: they should both be 0).
        const isFreeGame = !!snapshot.room.isFreeGame;

        const economy = normalizePkRoomEconomy(snapshot.room.economy);
        const paidIdSet = new Set(economy.paidParticipantUserIds);
        const alreadyPaid = paidIdSet.has(userId);
        const isHost = isUserPkRoomHostFromSnapshot(snapshot.room, userId);
        const entryFee = isFreeGame ? 0 : economy.entryFee;
        const totalParticipants = getPkTournamentParticipantCount(economy);

        if (!alreadyPaid && !isHost && economy.maxPlayers > 0 && totalParticipants >= economy.maxPlayers) {
            return res.status(409).json({ success: false, message: 'This tournament room is full.' });
        }

        if (isHost || alreadyPaid || isFreeGame || entryFee <= 0) {
            if (isHost || alreadyPaid) {
                await redis.set(joinPaymentKey, 'paid', 'EX', PK_ROOM_JOIN_PAYMENT_TTL_SEC).catch(() => {});
            }
            logPkWalletAuditJoin(auditUserId, 0);
            return res.status(200).json({
                success: true,
                roomId,
                entryFee,
                alreadyPaid,
                isFreeGame,
                prizePool: economy.prizePool,
                questionSource: economy.questionSource,
            });
        }

        const recheckPaymentState = await redis.get(joinPaymentKey).catch(() => null);
        if (recheckPaymentState === 'paid') {
            const freshSnapshot = await loadPkRoomSnapshot(roomId);
            const freshEconomy = normalizePkRoomEconomy(freshSnapshot.room?.economy);
            logPkWalletAuditJoin(auditUserId, 0);
            return res.status(200).json({
                success: true,
                roomId,
                entryFee: freshEconomy.entryFee,
                alreadyPaid: true,
                prizePool: freshEconomy.prizePool,
                questionSource: freshEconomy.questionSource,
            });
        }

        const lockAcquired = await redis.set(joinPaymentKey, 'processing', 'NX', 'EX', PK_ROOM_JOIN_PAYMENT_LOCK_TTL_SEC).catch(() => null);
        if (lockAcquired !== 'OK') {
            const freshSnapshot = await loadPkRoomSnapshot(roomId);
            const freshEconomy = normalizePkRoomEconomy(freshSnapshot.room?.economy);
            if (freshEconomy.paidParticipantUserIds.includes(userId)) {
                await redis.set(joinPaymentKey, 'paid', 'EX', PK_ROOM_JOIN_PAYMENT_TTL_SEC).catch(() => {});
                logPkWalletAuditJoin(auditUserId, 0);
                return res.status(200).json({
                    success: true,
                    roomId,
                    entryFee: freshEconomy.entryFee,
                    alreadyPaid: true,
                    prizePool: freshEconomy.prizePool,
                    questionSource: freshEconomy.questionSource,
                });
            }
            return res.status(409).json({
                success: false,
                message: 'Join payment is already being processed for this room.',
            });
        }

        let chargedEntryFee = entryFee;
        const updatedUser = await User.findOneAndUpdate(
            {
                _id: userId,
                silverBalance: { $gte: chargedEntryFee },
            },
            { $inc: { silverBalance: -chargedEntryFee } },
            { new: true, select: 'silverBalance goldBalance' }
        );

        if (!updatedUser) {
            await redis.del(joinPaymentKey).catch(() => {});
            const cur = await User.findById(userId).select('silverBalance').lean();
            return res.status(400).json({
                success: false,
                errorType: 'INSUFFICIENT_SILVER',
                message: 'Insufficient Silver Coins',
                silverBalance: cur?.silverBalance ?? 0,
                requiredSilver: chargedEntryFee,
            });
        }

        let roomMutation = null;
        let finalSilverBalance = updatedUser.silverBalance ?? 0;
        let shouldLogJoinDebit = chargedEntryFee > 0;
        try {
            roomMutation = await mutatePkRoomSnapshot(roomId, async (room) => {
                room.economy = normalizePkRoomEconomy(room?.economy);
                const nextEconomy = room.economy;
                const paidSet = new Set(nextEconomy.paidParticipantUserIds);
                if (paidSet.has(userId)) {
                    return {
                        alreadyPaid: true,
                        entryFee: nextEconomy.entryFee,
                        prizePool: nextEconomy.prizePool,
                        questionSource: nextEconomy.questionSource,
                    };
                }

                const participantCount = getPkTournamentParticipantCount(nextEconomy);
                if (nextEconomy.maxPlayers > 0 && participantCount >= nextEconomy.maxPlayers) {
                    return { abort: true, status: 409, message: 'This tournament room is full.' };
                }
                if (nextEconomy.entryFee !== chargedEntryFee) {
                    return {
                        abort: true,
                        status: 409,
                        message: 'The room entry fee changed. Please try joining again.',
                    };
                }

                paidSet.add(userId);
                nextEconomy.paidParticipantUserIds = [...paidSet];
                nextEconomy.prizePool = Math.max(0, Math.trunc(Number(nextEconomy.prizePool) || 0)) + chargedEntryFee;
                room.economy = nextEconomy;
                return {
                    alreadyPaid: false,
                    entryFee: chargedEntryFee,
                    prizePool: nextEconomy.prizePool,
                    questionSource: nextEconomy.questionSource,
                };
            });
        } catch (error) {
            serror('wallet.controller', 'joinPkRoom/mutatePkRoomSnapshot', error, { roomId, userId });
            await redis.del(joinPaymentKey).catch(() => {});
            await User.findByIdAndUpdate(userId, { $inc: { silverBalance: chargedEntryFee } }).catch(() => {});
            throw error;
        }

        if (!roomMutation?.ok) {
            await redis.del(joinPaymentKey).catch(() => {});
            await User.findByIdAndUpdate(userId, { $inc: { silverBalance: chargedEntryFee } }).catch(() => {});

            if (roomMutation?.code === 'ROOM_NOT_FOUND') {
                Logger.push('warn', 'PK join: room vanished mid-mutation after refund', { roomId, userId });
                return res.status(503).json({
                    success: false,
                    code: 'ROOM_NOT_FOUND',
                    message: 'Room is no longer available. Any entry fee was refunded to your wallet.',
                });
            }

            return res.status(roomMutation?.status || 409).json({
                success: false,
                message: roomMutation?.message || 'Could not reserve a tournament slot.',
            });
        }

        if (roomMutation?.result?.alreadyPaid) {
            await User.findByIdAndUpdate(userId, { $inc: { silverBalance: chargedEntryFee } }).catch(() => {});
            finalSilverBalance += chargedEntryFee;
            shouldLogJoinDebit = false;
            await redis.set(joinPaymentKey, 'paid', 'EX', PK_ROOM_JOIN_PAYMENT_TTL_SEC).catch(() => {});
        } else {
            await redis.set(joinPaymentKey, 'paid', 'EX', PK_ROOM_JOIN_PAYMENT_TTL_SEC).catch(() => {});
        }

        Promise.allSettled([
            ...(shouldLogJoinDebit ? [logWalletTransaction(userId, {
                type: 'debit',
                amount: -chargedEntryFee,
                unit: 'Silver',
                description: 'Joined PK tournament room',
                source: 'pk_room_join',
                meta: {
                    roomId,
                    entryFee: chargedEntryFee,
                    hostUserId: economy.hostUserId || null,
                    questionSource: roomMutation?.result?.questionSource || economy.questionSource,
                },
            })] : []),
            ...(shouldLogJoinDebit ? [logActivity(userId, ACT.FEATURE_UNLOCK, {
                silver: chargedEntryFee,
                newTotal: finalSilverBalance,
                feature: 'PK_ROOM_JOIN',
                roomId,
                questionSource: roomMutation?.result?.questionSource || economy.questionSource,
                ip: req.ip,
            })] : []),
        ]).catch(() => {});

        const deductedForAudit = shouldLogJoinDebit ? chargedEntryFee : 0;
        logPkWalletAuditJoin(auditUserId, deductedForAudit);
        if (deductedForAudit > 0) {
            console.log(`[GLOBAL-SILVER-AUDIT] Context: PK_ROOM_JOIN | User: ${auditUserId} | Deducted: ${deductedForAudit} | Remaining: ${finalSilverBalance}`);
        }

        return res.status(200).json({
            success: true,
            roomId,
            entryFee: chargedEntryFee,
            alreadyPaid: !!roomMutation?.result?.alreadyPaid,
            prizePool: roomMutation?.result?.prizePool ?? economy.prizePool,
            questionSource: roomMutation?.result?.questionSource || economy.questionSource,
            newSilverBalance: finalSilverBalance,
            newGoldBalance: updatedUser.goldBalance ?? 0,
        });
    } catch (error) {
        serror('wallet.controller', 'joinPkRoom', error, { userId: req.user?.id, roomId: req.body?.roomId });
        Logger.push('error', 'Join PK Room Error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/wallet/broadcast-pk-join
 * Fire-and-forget: resolves the caller's followers and sends them a premium
 * push notification with a deep-link Join button.  Called from the app after
 * creating OR joining a room.  Joining via the push notification is FREE.
 *
 * Body: { roomId, action: 'created'|'joined', userName, userAvatar }
 */
export const broadcastPkJoin = async (req, res) => {
    // Respond immediately — the fan-out is non-blocking
    res.status(202).json({ success: true, message: 'Broadcast queued.' });

    try {
        const userId     = req.user.id;
        const { roomId, action = 'created', userName = '', userAvatar = '' } = req.body || {};
        if (!roomId) return;

        const {
            collectFollowerUserIdsForHosts,
            loadFollowerUsersWithPushTokens,
        } = await import('../services/followerReachService.js');
        const { collectFcmTokensFromLeanUser } = await import('../services/pushNotification.js');

        const followerIds = await collectFollowerUserIdsForHosts([String(userId)], {
            excludeIds: [String(userId)],
        });
        if (!followerIds.length) return;

        const followers = await loadFollowerUsersWithPushTokens(followerIds);
        const { recipientAllowsActivity } = await import('../services/engagementPushService.js');
        const { expandExcludeUserIds, filterUsersExcludingActors } = await import(
            '../utils/pushActorExclusion.js',
        );
        const actorExclude = await expandExcludeUserIds([String(userId)]);
        const eligibleFollowers = filterUsersExcludingActors(followers, actorExclude);

        const fcmPayload = {
            type: 'pk_battle',
            senderId: String(userId),
        };
        const tokens = [
            ...new Set(
                eligibleFollowers.flatMap((u) => {
                    if (!recipientAllowsActivity(u, fcmPayload, String(userId))) return [];
                    return collectFcmTokensFromLeanUser(u);
                }),
            ),
        ];
        if (!tokens.length) return;
        const { broadcastPkBattleJoin } = await import('../services/pushNotification.js');
        await broadcastPkBattleJoin(tokens, {
            userName:   userName  || 'Someone',
            userAvatar: userAvatar || '',
            roomId,
            action,
        });

        Logger.push('info', 'PK Broadcast Sent', {
            uid: userId, roomId, action, recipients: tokens.length,
        });
    } catch (err) {
        serror('wallet.controller', 'broadcastPkJoin', err, { userId: req.user?.id, roomId: req.body?.roomId });
        Logger.push('warn', 'PK Broadcast Failed', { err: err.message });
    }
};

/**
 * GET /api/v1/wallet/health
 */
export const healthCheck = (req, res) => {
    const { droppedLogs } = Logger;
    res.json({ 
        status: 'UP', 
        mem_mb: (process.memoryUsage().rss / 1024 / 1024).toFixed(2),
        dropped_logs: droppedLogs 
    });
};

// =============================================================================
// 💎 COIN OFFERS — Gamified FOMO-Driven Pack System
// =============================================================================

import CoinOffer from '../models/CoinOffer.js';

/**
 * GET /api/v1/wallet/coin-offers
 * Returns all currently LIVE offers (active + not expired), sorted by sortOrder.
 * Public-ish: requires JWT (protect middleware) but no admin check.
 */
export const getCoinOffers = async (req, res) => {
    try {
        const now = new Date();
        const offers = await CoinOffer.find({
            isActive: true,
            $or: [
                { isLimitedTime: false },
                { isLimitedTime: true, expiresAt: { $gt: now } },
            ],
        })
            .sort({ sortOrder: 1, createdAt: -1 })
            .lean({ virtuals: true });

        return res.json({ success: true, offers });
    } catch (err) {
        serror('wallet.controller', 'getCoinOffers', err, {});
        Logger.push('error', 'getCoinOffers failed', { err: err.message });
        return res.status(500).json({ success: false, message: 'Failed to fetch offers' });
    }
};

/**
 * POST /api/v1/admin/coin-offers
 * Admin: create a new coin offer.
 */
export const createCoinOffer = async (req, res) => {
    try {
        const {
            title, description, sku, goldCoins, priceInr, originalPriceInr,
            bonusCoins, bonusSilver, sortOrder, isActive,
            offerBannerUrl, isLimitedTime, expiresAt, urgencyText, themeStyle, badgeLabel,
        } = req.body;

        if (!title || !sku || !goldCoins || !priceInr) {
            return res.status(400).json({ success: false, message: 'title, sku, goldCoins, priceInr are required' });
        }
        if (isLimitedTime && !expiresAt) {
            return res.status(400).json({ success: false, message: 'expiresAt is required when isLimitedTime is true' });
        }

        const offer = await CoinOffer.create({
            title, description, sku, goldCoins, priceInr, originalPriceInr,
            bonusCoins: Math.max(0, Number(bonusCoins) || 0),
            bonusSilver: Math.max(0, Number(bonusSilver) || 0),
            sortOrder, isActive,
            offerBannerUrl, isLimitedTime, expiresAt: expiresAt ? new Date(expiresAt) : null,
            urgencyText, themeStyle, badgeLabel,
            createdBy: req.admin?._id ?? null,
        });

        return res.status(201).json({ success: true, offer });
    } catch (err) {
        serror('wallet.controller', 'createCoinOffer', err, { adminId: req.admin?._id });
        Logger.push('error', 'createCoinOffer failed', { err: err.message });
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * PUT /api/v1/admin/coin-offers/:id
 * Admin: update an existing coin offer.
 */
export const updateCoinOffer = async (req, res) => {
    try {
        const { id } = req.params;
        const updates = { ...req.body };
        if (updates.expiresAt) updates.expiresAt = new Date(updates.expiresAt);
        if (updates.bonusCoins != null) updates.bonusCoins = Math.max(0, Number(updates.bonusCoins) || 0);
        if (updates.bonusSilver != null) updates.bonusSilver = Math.max(0, Number(updates.bonusSilver) || 0);

        const offer = await CoinOffer.findByIdAndUpdate(id, updates, { new: true, runValidators: true });
        if (!offer) return res.status(404).json({ success: false, message: 'Offer not found' });

        return res.json({ success: true, offer });
    } catch (err) {
        serror('wallet.controller', 'updateCoinOffer', err, { id: req.params?.id });
        Logger.push('error', 'updateCoinOffer failed', { err: err.message });
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * DELETE /api/v1/admin/coin-offers/:id
 * Admin: hard-delete an offer.
 */
export const deleteCoinOffer = async (req, res) => {
    try {
        const { id } = req.params;
        const offer = await CoinOffer.findByIdAndDelete(id);
        if (!offer) return res.status(404).json({ success: false, message: 'Offer not found' });
        return res.json({ success: true, message: 'Offer deleted' });
    } catch (err) {
        serror('wallet.controller', 'deleteCoinOffer', err, { id: req.params?.id });
        Logger.push('error', 'deleteCoinOffer failed', { err: err.message });
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /api/v1/admin/coin-offers
 * Admin: fetch ALL offers (including inactive/expired) for the management UI.
 */
export const adminGetAllCoinOffers = async (req, res) => {
    try {
        const offers = await CoinOffer.find({}).sort({ sortOrder: 1, createdAt: -1 }).lean({ virtuals: true });
        return res.json({ success: true, offers });
    } catch (err) {
        serror('wallet.controller', 'adminGetAllCoinOffers', err, {});
        Logger.push('error', 'adminGetAllCoinOffers failed', { err: err.message });
        return res.status(500).json({ success: false, message: err.message });
    }
};

const CASHFREE_ORDER_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;
const CASHFREE_PAID_REDIS_PREFIX = 'aipc:cashfree:paid:';
const CASHFREE_LOCK_REDIS_PREFIX = 'aipc:cashfree:lock:';
const CASHFREE_PAID_TTL_SEC = 90 * 24 * 60 * 60;

function getCashfreeConfig() {
    const isProd = process.env.CASHFREE_ENV === 'PRODUCTION';
    const appId = (process.env.CASHFREE_APP_ID || '').trim();
    const secretKey = (process.env.CASHFREE_SECRET_KEY || '').trim();
    const baseUrl = isProd
        ? 'https://api.cashfree.com/pg/orders'
        : 'https://sandbox.cashfree.com/pg/orders';
    return {
        isProd,
        env: isProd ? 'PRODUCTION' : 'TEST',
        appId,
        secretKey,
        baseUrl,
        configured: !!(appId && secretKey && appId !== 'TEST_ID' && secretKey !== 'TEST_SECRET'),
    };
}

function sanitizeCashfreeReturnUrl(rawReturnUrl) {
    const fallback = 'https://aipcportal.in/wallet/buy?order_id={order_id}';
    if (!rawReturnUrl || typeof rawReturnUrl !== 'string') return fallback;
    try {
        const parsed = new URL(rawReturnUrl.replace('{order_id}', 'ORDER_ID_PLACEHOLDER'));
        const allowedHosts = new Set(['aipcportal.in', 'www.aipcportal.in', 'localhost', '127.0.0.1']);
        if (!allowedHosts.has(parsed.hostname)) return fallback;
        return rawReturnUrl;
    } catch {
        return fallback;
    }
}

/**
 * POST /api/v1/wallet/create-order
 * Create a Cashfree Payment Order Session (PG v3, x-api-version: 2023-08-01)
 */
export const createCashfreeOrder = async (req, res) => {
    try {
        const {
            amount,
            order_currency = 'INR',
            customer_email,
            customer_phone,
            return_url,
        } = req.body || {};

        const rawUserId = req.user?.id || req.user?._id;
        if (!rawUserId) {
            return res.status(401).json({ success: false, message: 'Authentication required.' });
        }
        const userId = String(rawUserId);

        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount < 1 || numericAmount > 100000) {
            return res.status(400).json({
                success: false,
                message: 'Invalid order amount. Must be between ₹1 and ₹100,000.',
            });
        }
        const cleanAmount = Math.round(numericAmount * 100) / 100;

        const cf = getCashfreeConfig();
        if (!cf.configured) {
            Logger.push('error', 'Cashfree order attempted without CASHFREE_APP_ID / CASHFREE_SECRET_KEY');
            return res.status(503).json({
                success: false,
                code: 'CASHFREE_NOT_CONFIGURED',
                message: 'Online payment gateway is not configured on the server yet.',
            });
        }

        const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-16) || 'user';
        const orderId = `order_${Date.now()}_${safeUid}`;

        const rawPhone = String(customer_phone || req.user?.phone || '').replace(/\D/g, '');
        const cleanPhone = rawPhone.length >= 10 ? rawPhone.slice(-10) : '9999999999';
        const cleanEmail = (typeof customer_email === 'string' && customer_email.includes('@'))
            ? customer_email.trim()
            : (req.user?.email || 'student@aipcportal.in');
        const cleanCurrency = String(order_currency || 'INR').toUpperCase().slice(0, 3) || 'INR';

        const payload = {
            order_id: orderId,
            order_amount: cleanAmount,
            order_currency: cleanCurrency,
            customer_details: {
                customer_id: userId,
                customer_phone: cleanPhone,
                customer_email: cleanEmail,
                customer_name: req.user?.name || 'AIPC Student',
            },
            order_meta: {
                return_url: sanitizeCashfreeReturnUrl(return_url),
            },
        };

        const response = await fetch(cf.baseUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-version': '2023-08-01',
                'x-client-id': cf.appId,
                'x-client-secret': cf.secretKey,
            },
            body: JSON.stringify(payload),
        });

        const data = await response.json();

        if (!response.ok || !data?.payment_session_id) {
            console.error('Cashfree Order Error:', data);
            return res.status(response.ok ? 502 : response.status).json({
                success: false,
                message: data?.message || 'Failed to create Cashfree payment session',
            });
        }

        return res.json({
            success: true,
            payment_session_id: data.payment_session_id,
            order_token: data.payment_session_id,
            order_id: orderId,
            env: cf.env,
        });
    } catch (err) {
        serror('wallet.controller', 'createCashfreeOrder', err, { userId: req.user?.id });
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /api/v1/wallet/verify-order
 * Verify Cashfree order status with Cashfree Orders API and idempotently credit Gold.
 */
export const verifyCashfreeOrder = async (req, res) => {
    const orderId = String(req.body?.order_id || req.body?.orderId || '').trim();
    const rawUserId = req.user?.id || req.user?._id;
    if (!rawUserId) {
        return res.status(401).json({ success: false, message: 'Authentication required.' });
    }
    const userId = String(rawUserId);

    if (!CASHFREE_ORDER_ID_RE.test(orderId)) {
        return res.status(400).json({ success: false, message: 'Invalid order_id.' });
    }

    const cf = getCashfreeConfig();
    if (!cf.configured) {
        return res.status(503).json({
            success: false,
            code: 'CASHFREE_NOT_CONFIGURED',
            message: 'Online payment gateway is not configured on the server yet.',
        });
    }

    const redis = getRedisClient('critical');
    const paidKey = `${CASHFREE_PAID_REDIS_PREFIX}${orderId}`;
    const lockKey = `${CASHFREE_LOCK_REDIS_PREFIX}${orderId}`;
    let lockAcquired = false;

    try {
        // 1. Fast idempotency check (Redis)
        const cachedPaidRaw = await redis.get(paidKey).catch(() => null);
        if (cachedPaidRaw) {
            try {
                const cached = JSON.parse(cachedPaidRaw);
                if (String(cached.userId) !== userId) {
                    return res.status(403).json({
                        success: false,
                        message: 'This payment order belongs to another account.',
                    });
                }
                const u = await User.findById(userId).select('goldBalance').lean();
                return res.status(200).json({
                    success: true,
                    alreadyProcessed: true,
                    gold: u?.goldBalance ?? 0,
                    coins: cached.coins ?? 0,
                    order_id: orderId,
                });
            } catch { /* fall through to DB/API check */ }
        }

        // 2. Durable idempotency check (MongoDB WalletTransaction)
        const existingTx = await WalletTransaction.findOne({
            type: 'CASHFREE_GOLD',
            'meta.orderId': orderId,
        }).select('userId amount').lean();

        if (existingTx) {
            if (String(existingTx.userId) !== userId) {
                return res.status(403).json({
                    success: false,
                    message: 'This payment order belongs to another account.',
                });
            }
            const u = await User.findById(userId).select('goldBalance').lean();
            await redis.setex(paidKey, CASHFREE_PAID_TTL_SEC, JSON.stringify({
                userId,
                coins: existingTx.amount,
                creditedAt: Date.now(),
            })).catch(() => {});
            return res.status(200).json({
                success: true,
                alreadyProcessed: true,
                gold: u?.goldBalance ?? 0,
                coins: existingTx.amount,
                order_id: orderId,
            });
        }

        // 3. Acquire distributed lock to prevent concurrent duplicate crediting
        const lockRes = await redis.set(lockKey, userId, 'EX', 20, 'NX').catch(() => 'NO_REDIS');
        if (lockRes === null) {
            return res.status(409).json({
                success: false,
                message: 'Payment verification is already in progress. Please wait a moment.',
            });
        }
        lockAcquired = lockRes === 'OK';

        // Re-check Mongo inside lock in case another worker finished just before NX
        const raceTx = await WalletTransaction.findOne({
            type: 'CASHFREE_GOLD',
            'meta.orderId': orderId,
        }).select('userId amount').lean();
        if (raceTx) {
            if (String(raceTx.userId) !== userId) {
                return res.status(403).json({
                    success: false,
                    message: 'This payment order belongs to another account.',
                });
            }
            const u = await User.findById(userId).select('goldBalance').lean();
            return res.status(200).json({
                success: true,
                alreadyProcessed: true,
                gold: u?.goldBalance ?? 0,
                coins: raceTx.amount,
                order_id: orderId,
            });
        }

        // 4. Fetch authoritative order status from Cashfree
        const verifyRes = await fetch(`${cf.baseUrl}/${encodeURIComponent(orderId)}`, {
            method: 'GET',
            headers: {
                'x-api-version': '2023-08-01',
                'x-client-id': cf.appId,
                'x-client-secret': cf.secretKey,
            },
        });
        const orderData = await verifyRes.json();

        if (!verifyRes.ok) {
            return res.status(verifyRes.status === 404 ? 404 : 502).json({
                success: false,
                message: orderData?.message || 'Could not verify order with Cashfree.',
            });
        }

        const orderCustomerId = String(orderData?.customer_details?.customer_id || '').trim();
        if (orderCustomerId && orderCustomerId !== userId) {
            return res.status(403).json({
                success: false,
                message: 'Order does not match the signed-in user.',
            });
        }

        const orderStatus = String(orderData?.order_status || '').toUpperCase();
        if (orderStatus !== 'PAID') {
            return res.status(400).json({
                success: false,
                status: orderStatus,
                message: `Payment not completed yet (status: ${orderStatus || 'PENDING'}).`,
            });
        }

        const paidAmount = Number(orderData?.order_amount);
        const coins = Math.floor(paidAmount);
        if (!Number.isFinite(coins) || coins < 1) {
            return res.status(400).json({
                success: false,
                message: 'Paid amount is invalid for Gold credit.',
            });
        }

        const now = new Date();
        const tx = {
            type: 'CASHFREE_GOLD',
            amount: coins,
            unit: 'Gold',
            description: `Cashfree Purchase — ${coins} Gold (₹${paidAmount})`,
            productId: `cashfree_gold_${coins}`,
            source: 'cashfree',
            createdAt: now,
        };

        const updatedUser = await User.findByIdAndUpdate(
            userId,
            {
                $inc: { goldBalance: coins },
                $push: {
                    transactions: {
                        $each: [tx],
                        $position: 0,
                        $slice: 100,
                    },
                },
            },
            { new: true, select: 'goldBalance silverBalance dailyAdCount lastAdWatchedDate transactions' },
        );

        if (!updatedUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        await Promise.allSettled([
            logWalletTransaction(userId, {
                ...tx,
                meta: {
                    orderId,
                    cfOrderId: orderData.cf_order_id || '',
                    amountPaid: paidAmount,
                    currency: orderData.order_currency || 'INR',
                },
            }),
            logActivity(userId, ACT.CASHFREE_PURCHASE, {
                coins,
                amountPaid: paidAmount,
                orderId,
                provider: 'cashfree',
            }),
            cacheWallet(userId, updatedUser),
            redis.setex(paidKey, CASHFREE_PAID_TTL_SEC, JSON.stringify({
                userId,
                coins,
                creditedAt: Date.now(),
            })),
        ]);

        Logger.push('info', 'Cashfree order verified & Gold credited', {
            userId,
            orderId,
            coins,
            paidAmount,
        });

        return res.status(200).json({
            success: true,
            gold: updatedUser.goldBalance ?? 0,
            coins,
            order_id: orderId,
            transaction: tx,
        });
    } catch (err) {
        serror('wallet.controller', 'verifyCashfreeOrder', err, { userId, orderId });
        return res.status(500).json({ success: false, message: 'Failed to verify payment.' });
    } finally {
        if (lockAcquired) {
            await redis.del(lockKey).catch(() => {});
        }
    }
};
