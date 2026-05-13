/**
 * ======================================================================================
 * ⚔️ CHALLENGE ROUTES (v2.0)
 * ======================================================================================
 */

import express from "express";
import rateLimit from "express-rate-limit";
import { protect } from "../middleware/authMiddleware.js";
import {
    createChallenge,
    getPublicChallenge,
    getPublicResult,
    joinChallenge,
    joinChallengeByToken,
    getChallenges,
    getChallengeDetail,
    getChallengeLeaderboard,
    recordChallengeResult,
    shareResultToFeed,
    getMyChallenges,
    getCompetitorAnalysis
} from "../controllers/challengeController.js";

const router = express.Router();

const readLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 150,
    message: { success: false, message: "Too many requests." },
    validate: { trustProxy: false },
});

const writeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    message: { success: false, message: "Too many requests." },
    validate: { trustProxy: false },
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE ORDERING RULES (DO NOT CHANGE):
//   1. All fully-static paths  (e.g. /mine, /public/...) MUST come first.
//   2. Sub-resource dynamics   (e.g. /:id/leaderboard)   come second.
//   3. The bare /:id catch-all                            MUST be last.
// Violating this order causes Express to match static segments as ObjectIds
// and Mongoose throws a 500 CastError.
// ─────────────────────────────────────────────────────────────────────────────

// ── PUBLIC (no auth) — static paths first ─────────────────────────────────────

// Get challenge details by shareToken (external share page)
router.get("/public/:shareToken",          readLimiter, getPublicChallenge);

// Get public result by shareToken (external result share page)
router.get("/result/public/:shareToken",   readLimiter, getPublicResult);

// ── PROTECTED — static paths ──────────────────────────────────────────────────

// List active challenges (challenge page)
router.get("/",                protect, readLimiter,  getChallenges);

// My created + joined challenges — MUST be above GET /:id
router.get("/mine",            protect, readLimiter,  getMyChallenges);

// Create a challenge
router.post("/",               protect, writeLimiter, createChallenge);

// Share result to feed — static prefix /result/... before /:id
router.post("/result/:resultId/share", protect, writeLimiter, shareResultToFeed);

// Join by shareToken — static prefix /join/... before /:id
router.post("/join/:shareToken", protect, writeLimiter, joinChallengeByToken);

// ── PROTECTED — dynamic sub-resource paths (/:id/...) ─────────────────────────

// Join by challenge _id
router.post("/:id/join",       protect, writeLimiter, joinChallenge);

// Submit result into a challenge
router.post("/:id/result",     protect, writeLimiter, recordChallengeResult);

// Challenge leaderboard
router.get("/:id/leaderboard", protect, readLimiter,  getChallengeLeaderboard);

// Competitor analysis (must be after completing the challenge)
router.get("/:id/competitors", protect, readLimiter,  getCompetitorAnalysis);

// ── PROTECTED — bare /:id catch-all — MUST BE LAST ───────────────────────────

// Full challenge detail — keep this as the final GET route
router.get("/:id",             protect, readLimiter,  getChallengeDetail);

export default router;
