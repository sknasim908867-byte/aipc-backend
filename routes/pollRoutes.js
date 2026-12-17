import express from "express";
import { protect, optionalAuth } from "../middleware/authMiddleware.js";
import { getPollStats, votePoll } from "../controllers/pollController.js";

const router = express.Router();

router.get("/stats/:postId", optionalAuth, getPollStats);
router.post("/vote", protect, votePoll);

export default router;
