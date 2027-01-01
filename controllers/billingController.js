/**
 * ======================================================================================
 * 💳 BILLING — Google Play IAP verification (server-authoritative)
 * ======================================================================================
 * POST /api/v1/billing/verify
 * - Core verification lives in wallet.controller.js (processGooglePlayPurchaseVerification).
 * ======================================================================================
 */

import mongoose from 'mongoose';
import { Logger } from '../services/wallet.service.js';
import { serror } from '../utils/structuredLog.js';
import User from '../models/userModel.js';
import WalletTransaction from '../models/transactionModel.js';
import {
    logActivity, cacheWallet, ACT,
} from '../services/activityTracker.js';
import { processGooglePlayPurchaseVerification, processGooglePlayRecoverPurchases } from './wallet.controller.js';
import {
    getActiveRechargeOffers,
    createRazorpayRechargeOrder,
    verifyAndCreditRazorpayOrder,
    processRazorpayWebhook,
} from '../services/razorpayService.js';
import { activateProPassWithGold } from '../services/studyJourney/practiceAccessService.js';

const CONVERT_MAX_PER_REQUEST = 1_000_000;
const SILVER_PER_GOLD = 10;

/** POST /api/v1/billing/pro-pass/activate — atomic Gold → Pro Pass activation. */
export const activateProPass = async (req, res) => {
    try {
        const planId = String(req.body?.planId || '').trim();
        const result = await activateProPassWithGold(req.user.id, planId);
        return res.status(200).json({ success: true, ...result });
    } catch (error) {
        const code = Number(error?.statusCode) || 500;
        if (code >= 500) {
            serror('billingController', 'activateProPass', error, { userId: req.user?.id });
        }
        return res.status(code).json({
            success: false,
            code: error?.code || null,
            message: error?.message || 'Could not activate Pro Pass.',
            details: error?.details || null,
        });
    }
};

/** GET /api/v1/billing/offers — public active recharge offers (Admin-managed CoinOffer rows). */
export const getRechargeOffers = async (_req, res) => {
    try {
        const data = await getActiveRechargeOffers();
        return res.status(200).json({ success: true, ...data });
    } catch (error) {
        serror('billingController', 'getRechargeOffers', error, {});
        Logger.push('error', 'getRechargeOffers failed', { err: error.message });
        return res.status(500).json({ success: false, message: 'Could not load offers right now.' });
    }
};

/** POST /api/v1/billing/razorpay/create-order — server-authoritative order creation. */
export const createRazorpayOrder = async (req, res) => {
    try {
        const offerId = req.body?.offerId ?? req.body?.sku ?? '';
        if (!offerId) {
            return res.status(400).json({ success: false, message: 'Please choose a recharge pack.' });
        }
        const order = await createRazorpayRechargeOrder({
            userId: req.user.id,
            offerId,
        });
        return res.status(200).json({ success: true, ...order });
    } catch (error) {
        const code = Number(error?.statusCode) || 500;
        if (code >= 500 && code !== 503) {
            serror('billingController', 'createRazorpayOrder', error, { userId: req.user?.id });
        }
        Logger.push(code >= 500 ? 'error' : 'warn', 'createRazorpayOrder', { err: error.message, code });
        return res.status(code).json({
            success: false,
            message: error?.message || 'Could not start payment. Please try again.',
        });
    }
};

/** POST /api/v1/billing/razorpay/verify — constant-time HMAC signature check + atomic credit. */
export const verifyRazorpayOrder = async (req, res) => {
    try {
        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            orderId,
            paymentId,
            signature,
        } = req.body || {};
        const result = await verifyAndCreditRazorpayOrder({
            userId: req.user.id,
            orderId: razorpay_order_id || orderId,
            paymentId: razorpay_payment_id || paymentId,
            signature: razorpay_signature || signature,
            ip: req.ip,
        });
        return res.status(200).json({ success: true, ...result });
    } catch (error) {
        const code = Number(error?.statusCode) || 500;
        if (code >= 500 && code !== 503) {
            serror('billingController', 'verifyRazorpayOrder', error, { userId: req.user?.id });
        }
        Logger.push(code >= 500 ? 'error' : 'warn', 'verifyRazorpayOrder', { err: error.message, code });
        return res.status(code).json({
            success: false,
            message: error?.message || 'Payment verification failed.',
        });
    }
};

/** POST /api/v1/billing/razorpay/webhook — mounted with express.raw BEFORE express.json(). */
export const razorpayWebhookHandler = async (req, res) => {
    try {
        const signature = req.headers['x-razorpay-signature'] || '';
        const rawBody = req.body;
        const result = await processRazorpayWebhook({ rawBody, signature });
        return res.status(200).json({ success: true, ...result });
    } catch (error) {
        const code = Number(error?.statusCode) || 500;
        if (code >= 500 && code !== 503) {
            serror('billingController', 'razorpayWebhookHandler', error, {});
        }
        Logger.push(code >= 500 ? 'error' : 'warn', 'razorpayWebhookHandler', { err: error.message, code });
        return res.status(code).json({ success: false, message: error?.message || 'Webhook error.' });
    }
};

/**
 * POST /api/v1/billing/verify
 *
 * FLAW-04: Always use `strict` verification mode so that the Redis replay check
 * runs BEFORE the Google Play API call (eliminates TOCTOU window).
 * Both this handler and the `/wallet/google-play/verify` alias share the same code path.
 */
export const verifyBillingPurchase = async (req, res) => {
    try {
        const { productId, purchaseToken, packageName, receiptData } = req.body || {};
        const result = await processGooglePlayPurchaseVerification({
            userId:           req.user.id,
            productId,
            purchaseToken,
            receiptData,
            packageName,
            ip:               req.ip,
            verificationMode: 'strict',
        });
        return res.status(result.status).json(result.body);
    } catch (error) {
        serror('billingController', 'verifyBillingPurchase', error, { userId: req.user?.id });
        Logger.push('error', 'Billing verify controller error', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * Same handler contract as legacy wallet route (drop-in).
 */
export const verifyGooglePlayPurchase = verifyBillingPurchase;

/** POST /api/v1/billing/recover-purchases — batch reconcile (same logic as /wallet/recover-purchases). */
export const recoverBillingPurchases = async (req, res) => {
    try {
        const items = req.body?.items ?? req.body?.purchases ?? req.body?.tokens;
        const result = await processGooglePlayRecoverPurchases({
            userId: req.user.id,
            items,
            ip:     req.ip,
        });
        return res.status(result.status).json(result.body);
    } catch (error) {
        serror('billingController', 'recoverBillingPurchases', error, { userId: req.user?.id });
        Logger.push('error', 'recoverBillingPurchases', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * POST /api/v1/billing/convert-gold
 * Atomically moves Gold → Silver at rate 1:10 (single findOneAndUpdate + $inc).
 */
export const convertGoldToSilver = async (req, res) => {
    try {
        const raw = req.body?.amountToConvert;
        const amount = Math.floor(Number(raw));
        if (!Number.isFinite(amount) || amount < 1) {
            return res.status(400).json({
                success: false,
                message: 'amountToConvert must be a positive whole number.',
            });
        }
        if (amount > CONVERT_MAX_PER_REQUEST) {
            return res.status(400).json({
                success: false,
                message: 'amountToConvert exceeds per-request maximum.',
            });
        }

        const userId = req.user.id;
        const now = new Date();
        const silverDelta = amount * SILVER_PER_GOLD;
        const historyEntry = {
            goldConverted:  amount,
            silverReceived: silverDelta,
            rate:           SILVER_PER_GOLD,
            createdAt:      now,
        };
        const tx = {
            type:        'GOLD_TO_SILVER',
            amount:      -amount,
            unit:        'Gold',
            description: `Converted ${amount} Gold → ${silverDelta} Silver`,
            source:      'billing_convert',
            createdAt:   now,
        };

        const updated = await User.findOneAndUpdate(
            {
                _id:        userId,
                goldBalance: { $gte: amount },
            },
            {
                $inc: {
                    goldBalance:   -amount,
                    silverBalance: silverDelta,
                },
                $push: {
                    conversionHistory: {
                        $each: [historyEntry],
                        $slice: -100,
                    },
                    transactions: {
                        $each: [tx],
                        $slice: -20,
                    },
                },
            },
            {
                new:          true,
                runValidators: true,
                select:       'goldBalance silverBalance',
            },
        );

        if (!updated) {
            const exists = await User.findById(userId).select('goldBalance').lean();
            if (!exists) {
                return res.status(404).json({ success: false, message: 'User not found.' });
            }
            return res.status(400).json({
                success: false,
                message: 'Not enough Gold to convert.',
                gold:    exists.goldBalance ?? 0,
            });
        }

        const uid = new mongoose.Types.ObjectId(String(userId));

        // Log to the standalone WalletTransaction collection and enforce 10-record cap
        await Promise.allSettled([
            cacheWallet(userId, updated),
            logActivity(userId, ACT.GOLD_TO_SILVER_SWAP, {
                goldOut:   amount,
                silverIn:  silverDelta,
                gold:      updated.goldBalance,
                silver:    updated.silverBalance,
                ip:        req.ip,
            }),
            (async () => {
                try {
                    await WalletTransaction.create({
                        userId:      uid,
                        type:        'GOLD_TO_SILVER',
                        amount:      -amount,
                        unit:        'Gold',
                        description: `Converted ${amount} Gold → ${silverDelta} Silver`,
                        source:      'billing_convert',
                    });
                    // Purge all but the 10 most-recent transactions for this user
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
                    serror('billingController', 'convertGoldToSilver/WalletTransaction', e, {
                        userId: String(userId),
                    });
                    Logger.push('warn', 'billingConvert WalletTransaction log failed', { err: e.message });
                }
            })(),
        ]);

        Logger.push('info', 'Gold→Silver convert', {
            uid: userId,
            amount,
            silverDelta,
        });

        return res.status(200).json({
            success:          true,
            gold:             updated.goldBalance,
            silver:           updated.silverBalance,
            goldSpent:        amount,
            silverReceived:   silverDelta,
        });
    } catch (error) {
        serror('billingController', 'convertGoldToSilver', error, { userId: req.user?.id });
        Logger.push('error', 'convertGoldToSilver', { err: error.message });
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};
