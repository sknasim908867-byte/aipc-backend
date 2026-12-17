import fs from "fs";
import { promisify } from "util";
import { gunzip as _gunzip } from "zlib";
import path from "path";
import os from "os";
import { randomBytes } from "crypto";
import {
    FEED_IMAGE_MAX_BYTES,
    FEED_VIDEO_MAX_BYTES,
    PDF_MAX_DECOMPRESSED_BYTES,
} from "../constants/feedUploadLimits.js";

const gunzipAsync = promisify(_gunzip);

const VIDEO_SIGNATURES = [
    { bytes: [0x00, 0x00, 0x00, null, 0x66, 0x74, 0x79, 0x70], prefix: "video/" },
    { bytes: [0x1a, 0x45, 0xdf, 0xa3], prefix: "video/webm" },
];

const IMAGE_SIGNATURES = [
    { bytes: [0xff, 0xd8, 0xff], mime: "image/jpeg" },
    { bytes: [0x89, 0x50, 0x4e, 0x47], mime: "image/png" },
    { bytes: [0x47, 0x49, 0x46], mime: "image/gif" },
    { bytes: [0x52, 0x49, 0x46, 0x46], mime: "image/webp" },
    { bytes: [0x50, 0x4b, 0x03, 0x04], mime: "application/zip" },
];

function bytesMatch(buf, pattern) {
    return pattern.every((b, i) => b === null || buf[i] === b);
}

function isWebpRiff(buf) {
    return (
        buf[0] === 0x52 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x46 &&
        buf[8] === 0x57 &&
        buf[9] === 0x45 &&
        buf[10] === 0x42 &&
        buf[11] === 0x50
    );
}

function isPdfHeader(buf) {
    return buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
}

function isGzipHeader(buf) {
    return buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * @param {string} filePath
 * @param {number} [len=16]
 */
export async function readFileHeader(filePath, len = 16) {
    const fd = await fs.promises.open(filePath, "r");
    const header = Buffer.alloc(len);
    await fd.read(header, 0, len, 0);
    await fd.close();
    return header;
}

export function isVideoMime(mime) {
    const m = String(mime || "").toLowerCase();
    return m.startsWith("video/") || m === "application/zip";
}

export function isImageMime(mime) {
    return String(mime || "").toLowerCase().startsWith("image/");
}

/**
 * Validates file content against declared MIME (feed/story/resume uploads).
 * @returns {Promise<boolean>}
 */
export async function verifyMagicBytes(filePath, declaredMime) {
    const mime = String(declaredMime || "").toLowerCase();
    let header;
    try {
        header = await readFileHeader(filePath, 16);
    } catch {
        return false;
    }

    if (mime === "application/pdf") return isPdfHeader(header);
    if (mime === "application/gzip") return isGzipHeader(header);

    if (mime === "application/zip") {
        return bytesMatch(header, IMAGE_SIGNATURES[4].bytes);
    }

    if (mime.startsWith("image/")) {
        if ((mime === "image/jpeg" || mime === "image/jpg") && bytesMatch(header, IMAGE_SIGNATURES[0].bytes)) {
            return true;
        }
        if (mime === "image/png" && bytesMatch(header, IMAGE_SIGNATURES[1].bytes)) return true;
        if (mime === "image/gif" && bytesMatch(header, IMAGE_SIGNATURES[2].bytes)) return true;
        if (mime === "image/webp" && isWebpRiff(header)) return true;
        return false;
    }

    if (mime.startsWith("video/")) {
        for (const sig of VIDEO_SIGNATURES) {
            if (bytesMatch(header, sig.bytes)) return true;
        }
        return false;
    }

    return false;
}

/**
 * Enforce per-type size caps after multer (image ≤5 MB, video/zip ≤15 MB).
 * @returns {{ ok: true } | { ok: false, status: number, message: string }}
 */
export function assertFeedMediaSize(mime, sizeBytes) {
    const size = Number(sizeBytes) || 0;
    if (size <= 0) {
        return { ok: false, status: 400, message: "Empty upload rejected." };
    }
    if (isVideoMime(mime)) {
        if (size > FEED_VIDEO_MAX_BYTES) {
            return {
                ok: false,
                status: 413,
                message: `Video must be ${FEED_VIDEO_MAX_BYTES / (1024 * 1024)} MB or smaller.`,
            };
        }
        return { ok: true };
    }
    if (size > FEED_IMAGE_MAX_BYTES) {
        return {
            ok: false,
            status: 413,
            message: `Image must be ${FEED_IMAGE_MAX_BYTES / (1024 * 1024)} MB or smaller.`,
        };
    }
    return { ok: true };
}

/**
 * Gunzip client PDF with decompressed-size cap + PDF magic-byte check.
 * @returns {Promise<{ uploadPath: string, uploadMime: string, ext: string, cleanupPath: string | null }>}
 */
export async function materializeGzipPdfSafe(tmpPath, originalMimeHeader) {
    const rawGz = await fs.promises.readFile(tmpPath);
    const header = rawGz.subarray(0, 2);
    if (!isGzipHeader(header)) {
        throw new Error("Invalid gzip PDF upload.");
    }

    const pdfBuffer = await gunzipAsync(rawGz);
    if (pdfBuffer.length > PDF_MAX_DECOMPRESSED_BYTES) {
        throw new Error(`PDF exceeds ${PDF_MAX_DECOMPRESSED_BYTES / (1024 * 1024)} MB after decompression.`);
    }
    if (!isPdfHeader(pdfBuffer.subarray(0, 4))) {
        throw new Error("Decompressed file is not a valid PDF.");
    }

    const outPath = path.join(os.tmpdir(), `aipc_pdf_${Date.now()}_${randomBytes(4).toString("hex")}.pdf`);
    await fs.promises.writeFile(outPath, pdfBuffer);
    return {
        uploadPath: outPath,
        uploadMime: String(originalMimeHeader || "application/pdf").toLowerCase(),
        ext: "pdf",
        cleanupPath: outPath,
    };
}

/** Re-export for story controller compatibility. */
export const validateFileMagicBytes = verifyMagicBytes;
