import express from "express";
import multer from "multer";
import os from "os";
import path from "path";
import { randomBytes } from "crypto";
import { protect } from "../middleware/authMiddleware.js";
import { socialUploadRateLimit } from "../middleware/socialUploadRateLimit.js";
import { decompressFeedPostResponse } from "../middleware/decompressFeedPostResponse.js";
import { uploadStory, getStoryFeed, deleteStory } from "../controllers/storyController.js";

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
    fileFilter: (req, file, cb) => {
        const mime = file.mimetype || "";
        if (
            mime.startsWith("image/") ||
            mime.startsWith("video/") ||
            mime === "application/zip"
        ) {
            cb(null, true);
            return;
        }
        cb(new Error("Only image, video, or ZIP-packaged video uploads are allowed"));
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

router.post("/upload", protect, socialUploadRateLimit, handleMulterUpload, uploadStory);
router.get("/feed", protect, decompressFeedPostResponse, getStoryFeed);
router.delete("/:storyId", protect, deleteStory);

export default router;
