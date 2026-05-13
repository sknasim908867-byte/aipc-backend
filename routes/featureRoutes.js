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
import { protect } from "../middleware/authMiddleware.js"; // ✅ Fixed Import
import {
    saveMistake,
    getMistakes,
    submitScore,
    getLeaderboard,
    checkInStreak
} from "../controllers/featureController.js"; // ✅ Fixed Controller Import

const router = express.Router();

// 🔥 Mistake Vault Routes
router.post("/mistakes", protect, saveMistake);
router.get("/mistakes", protect, getMistakes);

// 🏆 Leaderboard Routes
router.post("/leaderboard/submit", protect, submitScore);
router.get("/leaderboard", protect, getLeaderboard); 

// 🔥 Streak Route
router.post("/streak/check-in", protect, checkInStreak);

// ✅ EXPORT DEFAULT (Server crashes without this)
export default router;
