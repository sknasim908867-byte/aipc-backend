import express from "express";
import multer from "multer";
import os from "os";
import path from "path";
import { randomBytes } from "crypto";
import { protect } from "../middleware/authMiddleware.js";
import { socialUploadRateLimit } from "../middleware/socialUploadRateLimit.js";
import { getForYouFeed, getSmartFeed, logFeedAction, uploadPost } from "../controllers/feedController.js";
import { engageView, engageLike, engageComment } from "../controllers/engagementController.js";
import {
    streakCheckIn, getStreak, xpAward, topperOfDay, didYouKnow,
    dailyPoll, pollVote, friendsToday, buddyMatch, weeklyRank, trendingTags,
} from "../controllers/feedEngagementController.js";

const router = express.Router();

const upload = multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, os.tmpdir()),
        filename: (_req, file, cb) => {
            const ext = path.extname(file.originalname || "") || ".bin";
            cb(null, `${Date.now()}_${randomBytes(8).toString("hex")}${ext}`);
        },
    }),
    limits: { fileSize: 80 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const mime = file.mimetype || "";
        if (mime.startsWith("image/") || mime.startsWith("video/")) {
            cb(null, true);
            return;
        }
        cb(new Error("Only image or video uploads are allowed"));
    },
});

const handleMulterUpload = (req, res, next) => {
    upload.single("media")(req, res, (err) => {
        if (err) {
            const msg = err.message || "Upload failed";
            const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
            return res.status(status).json({ success: false, message: msg });
        }
        next();
    });
};

router.get("/foryou", protect, getForYouFeed);
router.get("/smart", protect, getSmartFeed);
router.post("/engage/view", protect, engageView);
router.post("/engage/like", protect, engageLike);
router.post("/engage/comment", protect, engageComment);
router.post("/log-action", protect, logFeedAction);
router.post("/upload", protect, socialUploadRateLimit, handleMulterUpload, uploadPost);

// ─── Feed Engagement (streak, XP, gamification) ─────────────────────────────
router.post("/streak/checkin", protect, streakCheckIn);
router.get("/streak", protect, getStreak);
router.post("/xp/award", protect, xpAward);
router.get("/topper", topperOfDay);
router.get("/did-you-know", didYouKnow);
router.get("/poll", protect, dailyPoll);
router.post("/poll/vote", protect, pollVote);
router.get("/friends-today", protect, friendsToday);
router.get("/buddy-match", protect, buddyMatch);
router.get("/weekly-rank", protect, weeklyRank);
router.get("/trending-tags", trendingTags);

export default router;
