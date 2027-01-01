/**
 * ======================================================================================
 * 🛣️ BILLING ROUTER — Razorpay Recharge + Wallet Conversion
 * ======================================================================================
 */

import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import * as Middleware from '../middleware/wallet.middleware.js';
import { billingConvertGoldLimiter } from '../middleware/billingConvertRateLimit.js';
import {
    getRechargeOffers,
    createRazorpayOrder,
    verifyRazorpayOrder,
    activateProPass,
    verifyBillingPurchase,
    convertGoldToSilver,
    recoverBillingPurchases,
} from '../controllers/billingController.js';

const router = express.Router();

router.use(Middleware.secureHeaders);

// Public catalog — Admin-managed recharge offers (no JWT needed to browse packs)
router.get('/offers', getRechargeOffers);

router.use(protect);

// Gold → AIPC Pro Pass activation (stacks expiry if already active)
router.post(
    '/pro-pass/activate',
    Middleware.throttle(15),
    activateProPass,
);

// Server-authoritative Razorpay recharge flow
router.post(
    '/razorpay/create-order',
    Middleware.throttle(20),
    createRazorpayOrder,
);

router.post(
    '/razorpay/verify',
    Middleware.throttle(30),
    verifyRazorpayOrder,
);

router.post(
    '/verify',
    Middleware.throttle(30),
    verifyBillingPurchase,
);

router.post(
    '/recover-purchases',
    Middleware.throttle(15),
    recoverBillingPurchases,
);

router.post(
    '/convert-gold',
    billingConvertGoldLimiter,
    convertGoldToSilver,
);

export default router;
