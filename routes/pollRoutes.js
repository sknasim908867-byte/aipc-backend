import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import { getPollStats, votePoll } from "../controllers/pollController.js";

const router = express.Router();

router.get("/stats/:postId", getPollStats);
router.post("/vote", protect, votePoll);

export default router;
