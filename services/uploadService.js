/**
 * Social feed upload pipeline — magic-byte gate BEFORE disk write, size caps, async I/O.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { randomBytes } from "crypto";
import { fileTypeFromBuffer } from "file-type";
import {
    FEED_DOC_MAX_BYTES,
    FEED_DOC_MIMES,
    FEED_IMAGE_MAX_BYTES,
    FEED_MEDIA_MIMES,
    FEED_VIDEO_MAX_BYTES,
} from "../constants/feedUploadLimits.js";

/** Hard ceiling for all multipart uploads (multer + stream gate). */
export const UPLOAD_HARD_MAX_BYTES = FEED_VIDEO_MAX_BYTES;

const MAGIC_PEEK_BYTES = 4100;

const IMAGE_MIMES = new Set([
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/apng",
]);

const VIDEO_MIMES = new Set([
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-m4v",
    "video/x-matroska",
]);

function sniffLegacyMime(head, category) {
    if (head.length < 4) return null;
    if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
        return "application/pdf";
    }
    if (head[0] === 0x1f && head[1] === 0x8b) {
        return "application/gzip";
    }
    if (category === "media" && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
        return "application/zip";
    }
    if (category === "media") {
        if (head.length >= 8 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
            return "video/mp4";
        }
    }
    return null;
}

/**
 * @param {string} detectedMime
 * @param {"media"|"doc"} category
 */
export function isDetectedMimeAllowed(detectedMime, category) {
    const mime = String(detectedMime || "").toLowerCase();
    if (!mime) return false;

    if (category === "media") {
        if (IMAGE_MIMES.has(mime) || VIDEO_MIMES.has(mime) || mime === "application/zip") {
            return FEED_MEDIA_MIMES.has(mime) || mime === "video/x-m4v" || mime === "video/x-matroska";
        }
        return false;
    }

    if (IMAGE_MIMES.has(mime) || mime === "application/pdf" || mime === "application/gzip") {
        return FEED_DOC_MIMES.has(mime);
    }
    return false;
}

/**
 * Detect true MIME from buffer (ignores client Content-Type).
 */
export async function detectTrueMime(headBuf, category) {
    const slice = headBuf.subarray(0, Math.min(headBuf.length, MAGIC_PEEK_BYTES));
    const ft = await fileTypeFromBuffer(slice);
    if (ft?.mime && isDetectedMimeAllowed(ft.mime, category)) {
        return ft.mime;
    }
    const legacy = sniffLegacyMime(slice, category);
    if (legacy && isDetectedMimeAllowed(legacy, category)) {
        return legacy;
    }
    return null;
}

/**
 * Stream → disk only after magic-byte gate passes (invalid files never touch disk).
 */
export async function streamToDiskWithMagicGate(source, destPath, maxBytes, category) {
    const headParts = [];
    let headLen = 0;
    let total = 0;
    let ws = null;
    let detectedMime = null;

    const abort = async (err) => {
        source.destroy();
        ws?.destroy();
        await fs.promises.unlink(destPath).catch(() => {});
        throw err;
    };

    const openGate = async (headBuf) => {
        detectedMime = await detectTrueMime(headBuf, category);
        if (!detectedMime) {
            const err = new Error("File content does not match allowed types. Upload rejected.");
            err.statusCode = 400;
            await abort(err);
        }
        ws = fs.createWriteStream(destPath);
        await new Promise((resolve, reject) => {
            ws.write(headBuf, (writeErr) => (writeErr ? reject(writeErr) : resolve()));
        });
    };

    for await (const chunk of source) {
        total += chunk.length;
        if (total > maxBytes) {
            const err = new Error(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
            err.code = "LIMIT_FILE_SIZE";
            err.statusCode = 413;
            await abort(err);
        }

        if (!ws) {
            headParts.push(chunk);
            headLen += chunk.length;
            if (headLen >= MAGIC_PEEK_BYTES) {
                await openGate(Buffer.concat(headParts));
                headParts.length = 0;
            }
            continue;
        }

        await new Promise((resolve, reject) => {
            ws.write(chunk, (writeErr) => (writeErr ? reject(writeErr) : resolve()));
        });
    }

    if (!ws) {
        if (headLen >= 4) {
            await openGate(Buffer.concat(headParts));
        } else {
            const err = new Error("File content does not match allowed types. Upload rejected.");
            err.statusCode = 400;
            await abort(err);
        }
    }

    await new Promise((resolve, reject) => {
        ws.end((endErr) => (endErr ? reject(endErr) : resolve()));
    });

    return { path: destPath, size: total, detectedMime };
}

/** Multer storage: magic-byte validation before bytes are persisted. */
export function createMagicByteDiskStorage(opts) {
    const category = opts.category;
    const maxBytes = opts.maxBytes ?? UPLOAD_HARD_MAX_BYTES;
    const prefix = opts.prefix ?? "upload";

    return {
        _handleFile(req, file, cb) {
            const destDir = os.tmpdir();
            const ext = path.extname(file.originalname || "") || ".bin";
            const filename = `${prefix}_${Date.now()}_${randomBytes(8).toString("hex")}${ext}`;
            const destPath = path.join(destDir, filename);

            streamToDiskWithMagicGate(file.stream, destPath, maxBytes, category)
                .then(({ path: filePath, size, detectedMime: trueMime }) => {
                    cb(null, {
                        destination: destDir,
                        filename,
                        path: filePath,
                        size,
                        detectedMime: trueMime,
                        mimetype: trueMime,
                    });
                })
                .catch((err) => cb(err));
        },
        _removeFile(_req, file, cb) {
            if (file?.path) {
                fs.unlink(file.path, cb);
                return;
            }
            cb(null);
        },
    };
}

export function createFeedMediaUpload() {
    return {
        storage: createMagicByteDiskStorage({
            category: "media",
            maxBytes: UPLOAD_HARD_MAX_BYTES,
            prefix: "feed",
        }),
        limits: { fileSize: UPLOAD_HARD_MAX_BYTES, files: 1 },
    };
}

export function createFeedDocUpload() {
    return {
        storage: createMagicByteDiskStorage({
            category: "doc",
            maxBytes: FEED_DOC_MAX_BYTES,
            prefix: "feed_doc",
        }),
        limits: { fileSize: FEED_DOC_MAX_BYTES, files: 1 },
    };
}

export function assertUploadSizeByDetectedMime(detectedMime, sizeBytes) {
    const size = Number(sizeBytes) || 0;
    const mime = String(detectedMime || "").toLowerCase();

    if (size <= 0) {
        return { ok: false, status: 400, message: "Empty upload rejected." };
    }

    const isVideo =
        mime.startsWith("video/") || mime === "application/zip" || VIDEO_MIMES.has(mime);
    if (isVideo) {
        if (size > FEED_VIDEO_MAX_BYTES) {
            return {
                ok: false,
                status: 413,
                message: `Video must be ${FEED_VIDEO_MAX_BYTES / (1024 * 1024)} MB or smaller.`,
            };
        }
        return { ok: true, detectedMime: mime };
    }

    if (size > FEED_IMAGE_MAX_BYTES) {
        return {
            ok: false,
            status: 413,
            message: `Image must be ${FEED_IMAGE_MAX_BYTES / (1024 * 1024)} MB or smaller.`,
        };
    }
    return { ok: true, detectedMime: mime };
}

export async function verifyFileOnDisk(filePath, category) {
    const { fileTypeFromFile } = await import("file-type");
    const ft = await fileTypeFromFile(filePath);
    if (ft?.mime && isDetectedMimeAllowed(ft.mime, category)) {
        return ft.mime;
    }
    const head = Buffer.alloc(16);
    const fh = await fs.promises.open(filePath, "r");
    await fh.read(head, 0, 16, 0);
    await fh.close();
    return detectTrueMime(head, category);
}

export function cleanupTempFile(filePath) {
    if (!filePath) return;
    fs.unlink(filePath, () => {});
}
