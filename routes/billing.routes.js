/**
 * ======================================================================================
 * 🛣️ BILLING ROUTER — Google Play IAP (canonical /billing/verify)
 * ======================================================================================
 */

import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import * as Middleware from '../middleware/wallet.middleware.js';
import { billingConvertGoldLimiter } from '../middleware/billingConvertRateLimit.js';
import { verifyBillingPurchase, convertGoldToSilver, recoverBillingPurchases } from '../controllers/billingController.js';

const router = express.Router();

router.use(Middleware.secureHeaders);
router.use(protect);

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
