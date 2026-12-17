/**
 * UGC safety — /api/v1/moderation & /api/moderation
 * POST /report  — persist UserReport
 * POST /block   — add to current user's blockedUsers ($addToSet)
 */

import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import { reportUserOrContent, blockUser, unblockUser } from "../controllers/moderationController.js";

const router = express.Router();

router.post("/report", protect, reportUserOrContent);
router.post("/block", protect, blockUser);
router.delete("/block/:targetId", protect, unblockUser);

export default router;
