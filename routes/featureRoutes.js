/**
 * ======================================================================================
 * 🎮 FEATURE ROUTES (Gamification & Mistake Vault)
 * ======================================================================================
 * 🎯 Purpose: Mistake tracking, Leaderboards, and Daily Streaks.
 * 🔒 Security: Protected by Auth Middleware.
 * 🔄 Format: ES Module (Fixed for Titan Server)
 * ======================================================================================
 */

import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
    saveMistake,
    getMistakes,
    toggleMistakeMastered,
    deleteMistake,
    submitScore,
    getLeaderboard,
    checkInStreak
} from "../controllers/featureController.js";

const router = express.Router();

// 🔥 Mistake Vault Routes
router.post("/mistakes", protect, saveMistake);
router.get("/mistakes", protect, getMistakes);
router.patch("/mistakes/:questionId/master", protect, toggleMistakeMastered);
router.delete("/mistakes/:questionId", protect, deleteMistake);

// 🏆 Leaderboard Routes
router.post("/leaderboard/submit", protect, submitScore);
router.get("/leaderboard", protect, getLeaderboard);

// 🔥 Streak Route
router.post("/streak/check-in", protect, checkInStreak);

export default router;
