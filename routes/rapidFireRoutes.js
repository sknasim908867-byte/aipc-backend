/**
 * ============================================================
 * 🔥 RAPID FIRE ROUTES
 * ============================================================
 */

import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  createGame,
  getGameInfo,
  getGameResult,
  publishToFeed,
  getGlobalLeaderboard,
  followPlayer,
  getMyGames,
} from "../controllers/rapidFireController.js";

const router = express.Router();

// Public (no auth needed to view join info)
router.get("/join/:gameCode", getGameInfo);
router.get("/leaderboard", getGlobalLeaderboard);

// Protected routes (must be logged in)
router.use(protect);
router.post("/create", createGame);
router.get("/result/:gameCode", getGameResult);
router.post("/publish/:gameCode", publishToFeed);
router.post("/follow/:targetUserId", followPlayer);
router.get("/my-games", getMyGames);

export default router;
