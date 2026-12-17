import express from "express";
import multer from "multer";
import { protect } from "../middleware/authMiddleware.js";
import { feedUploadRateLimit } from "../middleware/rateLimiter.js";
import { createFeedMediaUpload } from "../services/uploadService.js";
import { decompressFeedPostResponse } from "../middleware/decompressFeedPostResponse.js";
import {
    uploadStory,
    getStoryFeed,
    deleteStory,
    markStoryViewed,
    likeStory,
    commentOnStory,
    listStoryComments,
} from "../controllers/storyController.js";

const router = express.Router();

const upload = multer(createFeedMediaUpload());

const handleMulterUpload = (req, res, next) => {
    upload.single("media")(req, res, (err) => {
        if (err) {
            const msg = err.message || "Upload failed";
            const status = err.code === "LIMIT_FILE_SIZE" || err.statusCode === 413 ? 413 : err.statusCode || 400;
            return res.status(status).json({ success: false, message: msg });
        }
        next();
    });
};

router.post("/upload", protect, feedUploadRateLimit, handleMulterUpload, uploadStory);
router.get("/feed", protect, decompressFeedPostResponse, getStoryFeed);
router.post("/:storyId/view", protect, markStoryViewed);
router.post("/:storyId/like", protect, likeStory);
router.post("/:storyId/comments", protect, commentOnStory);
router.get("/:storyId/comments", protect, listStoryComments);
router.delete("/:storyId", protect, deleteStory);

export default router;
