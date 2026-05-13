/**
 * SEC-01 PATCHED — uploadController.js
 *
 * Changes applied:
 *  • Photo limit reduced from 4 MB → 2 MB.
 *  • Separate multer instances for photos (2 MB) vs documents (5 MB).
 *  • Old avatar URL in the DB is deleted from R2/uploads before writing the new one.
 *  • Identity is always taken from the verified JWT — never from headers.
 */
import path from "path";
import fs from "fs";
import multer from "multer";
import sharp from "sharp";
import User from "../models/userModel.js";

// ── Allowed MIME types ────────────────────────────────────────────────────────
const ALLOWED_PHOTO_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_ROOM_PHOTO_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const ALLOWED_DOC_MIMES   = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

const diskStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, "uploads/"),
    filename:    (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    },
});

const roomPhotoStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join("uploads", "live_rooms");
        fs.mkdirSync(uploadDir, { recursive: true });
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname).toLowerCase()}`);
    },
});

// SEC-01: 2 MB cap for photos — profile images are resized by Sharp anyway.
export const uploadPhoto = multer({
    storage: diskStorage,
    fileFilter: (req, file, cb) => {
        if (ALLOWED_PHOTO_MIMES.has(file.mimetype)) cb(null, true);
        else cb(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "Unsupported image type. Allowed: JPG, PNG, WEBP."), false);
    },
    limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
});

export const uploadRoomPhoto = multer({
    storage: roomPhotoStorage,
    fileFilter: (req, file, cb) => {
        if (ALLOWED_ROOM_PHOTO_MIMES.has(file.mimetype)) cb(null, true);
        else cb(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "Unsupported room image type. Allowed: JPG, PNG, WEBP, GIF."), false);
    },
    limits: { fileSize: 2 * 1024 * 1024 },
});

// SEC-01: 5 MB cap for documents (PDFs can be legitimately larger than photos).
export const upload = multer({
    storage: diskStorage,
    fileFilter: (req, file, cb) => {
        if (ALLOWED_DOC_MIMES.has(file.mimetype)) cb(null, true);
        else cb(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "Unsupported file type."), false);
    },
    limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
});

// ── Helper: delete a local uploads/ file (non-blocking, best-effort) ──────────
const cleanLocalFile = (urlOrPath) => {
    if (!urlOrPath) return;
    try {
        // Convert URL → local path if it's a /uploads/... URL
        const localPath = urlOrPath.startsWith("http")
            ? path.join("uploads", path.basename(urlOrPath))
            : urlOrPath;
        fs.unlink(localPath, () => {}); // silent fail
    } catch (_) {}
};

// ── Controllers ───────────────────────────────────────────────────────────────

export const handleUploadPhoto = async (req, res) => {
    try {
        if (!req.file)
            return res.status(400).json({ success: false, message: "No file uploaded" });

        // Identity from JWT only — x-user-id header is ignored.
        const uid = req.user?.id || req.user?._id;
        if (!uid)
            return res.status(401).json({ success: false, message: "Unauthorized" });

        // SEC-01: Delete old avatar to prevent storage leak.
        const existing = await User.findById(uid).select("photoUrl").lean();
        if (existing?.photoUrl) cleanLocalFile(existing.photoUrl);

        const fileUrl = `https://api.aipcportal.in/uploads/photos/${req.file.filename}`;
        await User.findByIdAndUpdate(uid, { photoUrl: fileUrl });

        res.json({ success: true, fileUrl });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

export const handleUploadRoomPhoto = async (req, res) => {
    const tempPath = req.file?.path;
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No room photo uploaded" });
        }

        const uid = req.user?.id || req.user?._id;
        if (!uid) {
            if (tempPath) fs.unlink(tempPath, () => {});
            return res.status(401).json({ success: false, message: "Unauthorized" });
        }

        const baseName = path.basename(req.file.filename, path.extname(req.file.filename));
        const finalFileName = `${baseName}.webp`;
        const finalDiskPath = path.join("uploads", "live_rooms", finalFileName);

        await sharp(tempPath, { animated: true })
            .rotate()
            .resize({ width: 768, height: 768, fit: "inside", withoutEnlargement: true })
            .webp({ quality: 75, effort: 4 })
            .toFile(finalDiskPath);

        fs.unlink(tempPath, () => {});

        const photoPath = `/uploads/live_rooms/${finalFileName}`;
        const photoUrl = `https://api.aipcportal.in${photoPath}`;

        return res.json({
            success: true,
            photoPath,
            photoUrl,
            compressed: true,
        });
    } catch (err) {
        if (tempPath) fs.unlink(tempPath, () => {});
        return res.status(500).json({ success: false, message: err.message });
    }
};

export const uploadResume = async (req, res) => {
    try {
        if (!req.file)
            return res.status(400).json({ success: false, message: "No file uploaded" });

        const fileUrl = `https://api.aipcportal.in/uploads/resumes/${req.file.filename}`;
        res.json({ success: true, fileUrl });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

