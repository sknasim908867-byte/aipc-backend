/**
 * ======================================================================================
 * 🛣️ WALLET ROUTER — Daily Check-in, Ad Rewards, Status
 * ======================================================================================
 */

import express from 'express';
import multer from 'multer';
import * as WalletController from '../controllers/wallet.controller.js';
import { convertGoldToSilver, createRazorpayOrder, verifyRazorpayOrder } from '../controllers/billingController.js';
import { uploadRoomPhoto, handleUploadRoomPhoto } from '../controllers/uploadController.js';
import * as Middleware from '../middleware/wallet.middleware.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

// ─── Global Pipeline ──────────────────────────────────────────────────────────
router.use(Middleware.secureHeaders);

// AdMob SSV: GET /api/v1/wallet/admob/ssv is registered in server.js (before this router)
// so Google's callback never hits router.use(protect). ECDSA verification is in the controller.

router.use(protect);                   // Real JWT auth → populates req.user with DB user

router.use((req, res, next) => {
    console.log(`[WALLET-TRAFFIC] Method: ${req.method} | Path: ${req.path} | User: ${req.user?.id || 'No Auth'}`);
    next();
});

// ─── Endpoints ────────────────────────────────────────────────────────────────

// GET /api/v1/wallet/status  — Gold, Silver, ad progress, recent history
router.get(
    '/status',
    Middleware.throttle(60),
    WalletController.getStatus
);

// GET /api/v1/wallet/history — last 30 days of transactions (newest first)
router.get(
    '/history',
    Middleware.throttle(60),
    WalletController.getHistory
);

// GET /api/v1/wallet/monthly-statement — 12-month aggregated summary
router.get(
    '/monthly-statement',
    Middleware.throttle(30),
    WalletController.getMonthlySummary
);

// POST /api/v1/wallet/daily-checkin  — +5 Gold once per day
router.post(
    '/daily-checkin',
    Middleware.throttle(5),
    WalletController.dailyCheckin
);

// POST /api/v1/wallet/reward-ad  — +10 Silver per ad (max 10/day); canonical dailyAdCount / lastAdWatchedDate
router.post(
    '/reward-ad',
    Middleware.throttle(15),
    WalletController.rewardAd
);

// POST /api/v1/wallet/ads/claim  — +10 Silver per ad (max 10/day); same atomic cap as reward-ad (dailyAdCount)
router.post(
    '/ads/claim',
    Middleware.throttle(15),
    WalletController.claimAdReward
);

// POST /api/v1/wallet/ad-fallback-spend — −2 or −5 Silver (or equivalent Gold) when rewarded ad fails
router.post(
    '/ad-fallback-spend',
    Middleware.throttle(20),
    WalletController.spendAdFallback
);

// POST /api/v1/wallet/spend-silver — whitelisted Silver debits (e.g. KBC replay / second chance)
router.post(
    '/spend-silver',
    Middleware.throttle(20),
    WalletController.spendSilver
);

// POST /api/v1/wallet/unlock-exam  — −5 Silver for premium mock test unlock
router.post(
    '/unlock-exam',
    Middleware.throttle(15),
    WalletController.unlockExam
);

// POST /api/v1/wallet/google-play/verify — Gold from Google Play Billing (Android)
router.post(
    '/google-play/verify',
    Middleware.throttle(30),
    WalletController.verifyGooglePlayPurchase
);

// POST /api/v1/wallet/recover-purchases — batch reconcile unconsumed / failed-credit tokens
router.post(
    '/recover-purchases',
    Middleware.throttle(15),
    WalletController.recoverGooglePlayPurchases
);

// POST /api/v1/wallet/verify-purchase — strict Google Play IAP verify (canonical)
router.post(
    '/verify-purchase',
    Middleware.throttle(30),
    WalletController.verifyPlayPurchase
);

// POST /api/v1/wallet/verify-play-purchase — alias (same handler)
router.post(
    '/verify-play-purchase',
    Middleware.throttle(30),
    WalletController.verifyPlayPurchase
);

// POST /api/v1/wallet/convert — Gold → Silver (1:10) — mirrors /billing/convert-gold
router.post(
    '/convert',
    Middleware.throttle(30),
    convertGoldToSilver,
);

// POST /api/v1/wallet/room-photo  — upload room cover photo (≤ 2 MB)
// The multer middleware is wrapped in a callback so that LIMIT_FILE_SIZE (and any
// other MulterError) returns a proper JSON 413/400 response *before* the server
// destroys the upload stream. Without this wrapper the connection is dropped
// mid-stream, causing React Native's XHR to surface ERR_NETWORK instead of
// receiving the HTTP error — which then needlessly retries the same oversized upload.
router.post(
    '/room-photo',
    Middleware.throttle(10),
    (req, res, next) => {
        uploadRoomPhoto.single('roomPhoto')(req, res, (err) => {
            if (err instanceof multer.MulterError) {
                const status  = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
                const message = err.code === 'LIMIT_FILE_SIZE'
                    ? 'Room photo is too large. Maximum allowed size is 2 MB.'
                    : err.message;
                return res.status(status).json({ success: false, message });
            }
            if (err) return next(err);
            next();
        });
    },
    handleUploadRoomPhoto
);

router.post(
    '/deduct-pk-fee',
    Middleware.throttle(10),
    WalletController.deductPkFee
);

router.post(
    '/create-ai-pk-topic-room',
    Middleware.throttle(8),
    WalletController.createAiPkTopicRoom
);

router.post(
    '/join-pk-room',
    Middleware.throttle(90),
    WalletController.joinPkRoom
);

router.post(
    '/pk-exit-penalty',
    Middleware.throttle(10),
    WalletController.pkExitPenalty
);

// POST /api/v1/wallet/broadcast-pk-join  — push to all followers that user created/joined a room
router.post(
    '/broadcast-pk-join',
    Middleware.throttle(20),
    WalletController.broadcastPkJoin
);

// POST /api/v1/wallet/transaction  (disabled, kept for future)
router.post(
    '/transaction',
    Middleware.throttle(10),
    Middleware.requireIdempotency,
    WalletController.processTransaction
);

// POST /api/v1/wallet/create-order  — Create Cashfree payment session
router.post(
    '/create-order',
    Middleware.throttle(10),
    createRazorpayOrder
);

// POST /api/v1/wallet/verify-order  — Verify Cashfree payment & credit Gold
router.post(
    '/verify-order',
    Middleware.throttle(15),
    verifyRazorpayOrder
);

// GET /api/v1/wallet/health
router.get('/health', WalletController.healthCheck);

// ── Coin Offers (public — authenticated users) ─────────────────────────────
// GET /api/v1/wallet/coin-offers  — live, non-expired offers for the app
router.get(
    '/coin-offers',
    Middleware.throttle(60),
    WalletController.getCoinOffers
);

export default router;
