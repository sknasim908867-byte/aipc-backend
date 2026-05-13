import { gzip, gunzip, gzipSync, gunzipSync } from "zlib";
import { promisify } from "util";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Async gzip-compress UTF-8 text (non-blocking — libuv thread pool).
 * @param {string} text
 * @returns {Promise<Buffer>}
 */
export async function compressText(text) {
    const buf = Buffer.from(String(text ?? ""), "utf8");
    return gzipAsync(buf, { level: 6 });
}

/**
 * Sync variant — use ONLY at startup or in non-request paths.
 * @param {string} text
 * @returns {Buffer}
 */
export function compressTextSync(text) {
    const buf = Buffer.from(String(text ?? ""), "utf8");
    return gzipSync(buf, { level: 6 });
}

/**
 * Async decompress gzipped buffer to UTF-8 string.
 * @param {Buffer} compressed
 * @returns {Promise<string>}
 */
export async function decompressText(compressed) {
    if (!compressed) return "";
    const buf = Buffer.isBuffer(compressed)
        ? compressed
        : Buffer.from(String(compressed), "base64");
    try {
        return (await gunzipAsync(buf)).toString("utf8");
    } catch {
        return "";
    }
}

/**
 * @param {string} text
 * @returns {Promise<string>} base64-encoded gzip payload (safe for JSON)
 */
export async function compressTextToBase64(text) {
    return (await compressText(text)).toString("base64");
}

/**
 * @param {string} base64 — gzip payload encoded as base64
 * @returns {Promise<string>} UTF-8 plain text
 */
export async function decompressTextFromBase64(base64) {
    if (base64 == null || String(base64).trim() === "") return "";
    return decompressText(Buffer.from(String(base64), "base64"));
}
