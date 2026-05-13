import { gzip, gunzip, constants as zlibConstants } from "zlib";
import { promisify } from "util";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Best compression (level 9) — trades CPU for smaller payloads on wire and in Mongo. */
const GZIP_OPTS = { level: zlibConstants.Z_BEST_COMPRESSION };

function toBuffer(raw) {
    if (raw == null) return null;
    if (Buffer.isBuffer(raw)) return raw;
    if (raw instanceof Uint8Array) return Buffer.from(raw);
    if (typeof raw === "object" && raw.type === "Buffer" && Array.isArray(raw.data)) {
        return Buffer.from(raw.data);
    }
    return null;
}

/**
 * Gzip JSON (via stringify) or raw bytes. Async to avoid blocking the event loop.
 * @param {unknown} data — Plain object/array → JSON; Buffer/Uint8Array → compressed as-is
 * @returns {Promise<Buffer>}
 */
export async function compressData(data) {
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
        const input = Buffer.isBuffer(data) ? data : Buffer.from(data);
        return gzipAsync(input, GZIP_OPTS);
    }
    const json = JSON.stringify(data ?? null);
    return gzipAsync(Buffer.from(json, "utf8"), GZIP_OPTS);
}

/**
 * Gunzip then parse JSON when possible; otherwise return raw UTF-8 buffer (or binary Buffer).
 * @param {Buffer | Uint8Array | { type?: string, data?: number[] } | null | undefined} buffer
 * @returns {Promise<unknown>}
 */
export async function decompressData(buffer) {
    const buf = toBuffer(buffer);
    if (!buf?.length) {
        throw new Error("decompressData: empty or invalid buffer");
    }
    const raw = await gunzipAsync(buf);
    const str = raw.toString("utf8");
    try {
        return JSON.parse(str);
    } catch {
        return raw;
    }
}
