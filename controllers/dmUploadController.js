import multer from "multer";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { uploadPreGzippedToR2 } from "../config/storage.js";

const DM_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const DM_UPLOAD_DIR = path.join(os.tmpdir(), "aipc-dm-uploads");
const R2_UPLOAD_TIMEOUT_MS = 45_000;

function safeBaseName(name = "file") {
  return String(name || "file")
    .replace(/[^\w.\-()+ ]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 120) || "file";
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]);
}

export const dmUploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdir(DM_UPLOAD_DIR, { recursive: true })
        .then(() => cb(null, DM_UPLOAD_DIR))
        .catch((err) => cb(err));
    },
    filename: (_req, file, cb) => {
      cb(null, `dm_${Date.now()}_${safeBaseName(file.originalname || "file")}`);
    },
  }),
  limits: { fileSize: DM_MAX_UPLOAD_BYTES },
});

/**
 * Multer wrapper — returns 500 immediately on parse/size errors (no hung requests).
 */
export function handleDmUploadRoute(req, res) {
  dmUploadMiddleware.single("file")(req, res, (err) => {
    if (err) {
      console.error("[uploadDmAttachment] multer:", err?.message || err);
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ success: false, message: "File exceeds 5 MB limit." });
      }
      return res.status(500).json({ success: false, message: "Media upload failed" });
    }
    return uploadDmAttachment(req, res);
  });
}

/**
 * POST /social/messages/upload
 * Client sends gzip-compressed file (max 5 MB). Stored on R2 under dm/.
 */
export async function uploadDmAttachment(req, res) {
  const tempPath = req.file?.path;
  try {
    if (!req.user?.id && !req.user?._id) {
      return res.status(401).json({ success: false, message: "Not authorized." });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No file received." });
    }
    if (req.file.size > DM_MAX_UPLOAD_BYTES) {
      return res.status(400).json({ success: false, message: "File exceeds 5 MB limit." });
    }

    const userId = String(req.user.id || req.user._id);
    const originalName = safeBaseName(req.body?.originalName || req.file.originalname || "file");
    const mimeType = String(req.body?.mimeType || req.file.mimetype || "application/octet-stream").slice(0, 120);
    const mediaKindRaw = req.body?.mediaKind === "image"
      ? "image"
      : req.body?.mediaKind === "gif"
        ? "gif"
        : "document";

    const buf = await fs.readFile(req.file.path);
    const key = `dm/${userId}/${Date.now()}_${originalName}.gz`;
    const url = await withTimeout(
      uploadPreGzippedToR2(key, buf, mimeType),
      R2_UPLOAD_TIMEOUT_MS,
      "R2 upload",
    );

    if (!url) {
      return res.status(500).json({ success: false, message: "Media upload failed" });
    }

    return res.status(200).json({
      success: true,
      url,
      mediaFileName: originalName,
      mediaMime: mimeType,
      mediaKind: mediaKindRaw,
      compressedBytes: buf.length,
    });
  } catch (err) {
    console.error("[uploadDmAttachment]", err?.message || err);
    const timedOut = String(err?.message || "").includes("timed out");
    return res.status(500).json({
      success: false,
      message: timedOut ? "Media upload timed out. Please try again." : "Media upload failed",
    });
  } finally {
    if (tempPath) {
      await fs.unlink(tempPath).catch(() => {});
    }
  }
}
