/**
 * ======================================================================================
 * ⚔️  PK BATTLE ROUTES
 * ======================================================================================
 * Mounted at /api/v1/pk-battles (and legacy /api/pk-battles) in server.js.
 *
 * Route ordering rules (same as challengeRoutes.js):
 *   1. Static paths first  (/pending, /history, /request)
 *   2. Dynamic sub-resource paths (/:id/accept, /:id/decline) last
 * ======================================================================================
 */

import express from "express";
import rateLimit from "express-rate-limit";
import { protect } from "../middleware/authMiddleware.js";
import {
    getPendingBattles,
    getBattleHistory,
    requestBattle,
    acceptBattle,
    declineBattle,
    submitBattleResult,
} from "../controllers/pkBattleController.js";

const router = express.Router();

const readLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: { success: false, message: "Too many requests." },
    validate: { trustProxy: false },
});

const writeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: { success: false, message: "Too many requests." },
    validate: { trustProxy: false },
});

// ── PROTECTED — static paths (must come before /:id routes) ──────────────────

// GET  /pk-battles/pending  → incoming + outgoing pending requests
router.get("/pending",  protect, readLimiter,  getPendingBattles);

// GET  /pk-battles/history  → completed battles (paginated)
router.get("/history",  protect, readLimiter,  getBattleHistory);

// POST /pk-battles/request  → send a new challenge request
router.post("/request", protect, writeLimiter, requestBattle);

// ── PROTECTED — dynamic sub-resource paths ────────────────────────────────────

// POST /pk-battles/:id/submit   → record exam score (completes when both submitted)
router.post("/:id/submit",  protect, writeLimiter, submitBattleResult);

// POST /pk-battles/:id/accept   → opponent accepts
router.post("/:id/accept",  protect, writeLimiter, acceptBattle);

// POST /pk-battles/:id/decline  → opponent declines
router.post("/:id/decline", protect, writeLimiter, declineBattle);

export default router;
