/**
 * ☁️ CLOUDFLARE R2 STORAGE SERVICE
 * Handles two upload types:
 *   1. uploadAuditToR2      — IT Act compliance audit logs (plain JSON)
 *   2. uploadUserSnapshotToR2 — Full user profile snapshot (gzip-compressed JSON)
 *
 * Oracle stores only the R2 path (reference pointer), not the raw data.
 * This keeps Oracle lean while R2 holds the full compressed snapshots.
 */

import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { gzip } from "zlib";
import { promisify } from "util";

const gzipAsync = promisify(gzip);

// Lazy-init S3 client — avoids crash if R2 env vars are not set (local dev)
let _s3 = null;
const getS3 = () => {
    if (!_s3 && process.env.R2_ENDPOINT && process.env.R2_ACCESS_KEY_ID) {
        _s3 = new S3Client({
            region: "auto",
            endpoint: process.env.R2_ENDPOINT,
            credentials: {
                accessKeyId:     process.env.R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
            },
        });
    }
    return _s3;
};

// ─── 1. AUDIT LOG UPLOAD ────────────────────────────────────────────────────
export const uploadAuditToR2 = async (userId, telemetryData) => {
    try {
        const s3 = getS3();
        if (!s3 || !process.env.R2_BUCKET_NAME) return null;

        const month = new Date().toISOString().slice(0, 7);
        const key = `audits/${month}/audit_${userId}_${Date.now()}.json`;

        await s3.send(new PutObjectCommand({
            Bucket:      process.env.R2_BUCKET_NAME,
            Key:         key,
            Body:        Buffer.from(JSON.stringify(telemetryData, null, 2)),
            ContentType: "application/json",
        }));

        return key;
    } catch (err) {
        console.error("❌ [R2-AUDIT] Upload Failed:", err.message);
        return null;
    }
};

// ─── 2. USER SNAPSHOT UPLOAD (Gzip compressed) ──────────────────────────────
// Compresses full user profile JSON → uploads as .json.gz to R2.
// Oracle stores only the returned R2 key (lightweight pointer).
// Returns: R2 key string, e.g. "users/snapshots/2026-02/user_abc123_1706789.json.gz"
// Returns: null if R2 is not configured (local dev — Oracle sync skipped too).
export const uploadUserSnapshotToR2 = async (userId, userProfile) => {
    try {
        const s3 = getS3();
        if (!s3 || !process.env.R2_BUCKET_NAME) return null;

        const month    = new Date().toISOString().slice(0, 7);
        const key      = `users/snapshots/${month}/user_${userId}_${Date.now()}.json.gz`;
        const jsonBody = JSON.stringify({ userId, ...userProfile, _syncedAt: new Date().toISOString() });
        const compressed = await gzipAsync(Buffer.from(jsonBody, "utf8"));

        await s3.send(new PutObjectCommand({
            Bucket:           process.env.R2_BUCKET_NAME,
            Key:              key,
            Body:             compressed,
            ContentType:      "application/json",
            ContentEncoding:  "gzip",
            Metadata: {
                userId:        String(userId),
                email:         String(userProfile.email || ''),
                originalBytes: String(Buffer.byteLength(jsonBody)),
                compressedBytes: String(compressed.length),
            },
        }));

        return key; // This goes into Oracle as R2_SNAPSHOT_PATH
    } catch (err) {
        console.error("❌ [R2-SNAPSHOT] Upload Failed:", err.message);
        return null;
    }
};

// ─── 3. OTA ASSET ZIP (raw buffer — never extracted on server) ─────────────
/** @param {string} key R2 object key */
export const buildOtaAssetPublicUrl = (key) => {
    const base = (process.env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, "");
    if (!base) throw new Error("R2_PUBLIC_BASE_URL is not configured");
    const k = String(key).replace(/^\//, "");
    return `${base}/${k}`;
};

/**
 * Derive R2 object key from the stored public URL (must match buildOtaAssetPublicUrl).
 * Falls back to URL pathname if the URL does not start with R2_PUBLIC_BASE_URL.
 */
export const otaKeyFromZipUrl = (zipUrl) => {
    const base = (process.env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, "");
    if (!base) throw new Error("R2_PUBLIC_BASE_URL is not configured");
    if (typeof zipUrl !== "string" || !zipUrl.trim()) throw new Error("Invalid zipUrl");
    const u = zipUrl.trim();
    if (u.startsWith(base + "/")) return u.slice(base.length + 1);
    try {
        const parsed = new URL(u);
        return parsed.pathname.replace(/^\//, "");
    } catch {
        throw new Error("Could not parse zipUrl for R2 delete");
    }
};

/** Upload raw .zip bytes to R2 (no unzip / extraction). */
export const uploadOtaAssetZip = async (key, buffer) => {
    const s3 = getS3();
    if (!s3 || !process.env.R2_BUCKET_NAME) {
        throw new Error("R2 storage is not configured (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_BUCKET_NAME)");
    }
    await s3.send(
        new PutObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: key,
            Body: buffer,
            ContentType: "application/zip",
            CacheControl: "public, max-age=31536000",
        })
    );
};

export const deleteOtaAssetFromR2 = async (key) => {
    const s3 = getS3();
    if (!s3 || !process.env.R2_BUCKET_NAME) {
        console.warn("⚠️ [R2-OTA] Skip delete — R2 not configured");
        return;
    }
    await s3.send(
        new DeleteObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: key,
        })
    );
};
