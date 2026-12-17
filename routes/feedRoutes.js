import express from "express";
import multer from "multer";
import { protect } from "../middleware/authMiddleware.js";
import { feedUploadRateLimit } from "../middleware/rateLimiter.js";
import {
    createFeedDocUpload,
    createFeedMediaUpload,
} from "../services/uploadService.js";
import { getForYouFeed, getTrendingFeedHandler, getSmartFeed, logFeedAction, uploadPost, uploadExamCountdown, uploadShareNotes, getExamCountdownAuthorStatus } from "../controllers/feedController.js";
import { engageView, engageLike, engageComment } from "../controllers/engagementController.js";
import {
    streakCheckIn, getStreak, xpAward, topperOfDay, didYouKnow,
    dailyPoll, pollVote, friendsToday, buddyMatch, buddyConnect, weeklyRank, trendingTags,
} from "../controllers/feedEngagementController.js";
import { getYoutubeClassPlayback } from "../controllers/youtubeStreamController.js";

const router = express.Router();

const upload = multer(createFeedMediaUpload());
const examCountdownUpload = multer(createFeedDocUpload());

function multerErrorResponse(err) {
    const msg = err.message || "Upload failed";
    const status = err.code === "LIMIT_FILE_SIZE" || err.statusCode === 413 ? 413 : err.statusCode || 400;
    return { status, body: { success: false, message: msg } };
}

const handleMulterUpload = (req, res, next) => {
    upload.single("media")(req, res, (err) => {
        if (err) {
            const { status, body } = multerErrorResponse(err);
            return res.status(status).json(body);
        }
        next();
    });
};

const handleExamCountdownUpload = (req, res, next) => {
    examCountdownUpload.single("media")(req, res, (err) => {
        if (err) {
            const { status, body } = multerErrorResponse(err);
            return res.status(status).json(body);
        }
        next();
    });
};

router.get("/foryou", protect, getForYouFeed);
router.get("/trending", protect, getTrendingFeedHandler);
router.get("/smart", protect, getSmartFeed);
router.post("/engage/view", protect, engageView);
router.post("/engage/like", protect, engageLike);
router.post("/engage/comment", protect, engageComment);
router.post("/log-action", protect, logFeedAction);
router.post("/upload", protect, feedUploadRateLimit, handleMulterUpload, uploadPost);
router.post("/exam-countdown", protect, feedUploadRateLimit, handleExamCountdownUpload, uploadExamCountdown);
router.post("/share-notes", protect, feedUploadRateLimit, handleExamCountdownUpload, uploadShareNotes);
router.get("/exam-countdown/status", protect, getExamCountdownAuthorStatus);

router.post("/streak/checkin", protect, streakCheckIn);
router.get("/streak", protect, getStreak);
router.post("/xp/award", protect, xpAward);
router.get("/topper", topperOfDay);
router.get("/did-you-know", didYouKnow);
router.get("/poll", protect, dailyPoll);
router.post("/poll/vote", protect, pollVote);
router.get("/friends-today", protect, friendsToday);
router.get("/buddy-match", protect, buddyMatch);
router.post("/buddy-connect/:targetId", protect, buddyConnect);
router.get("/weekly-rank", protect, weeklyRank);
router.get("/trending-tags", trendingTags);

router.get("/youtube-playback/:videoId", protect, getYoutubeClassPlayback);

export default router;
