import { gzip, gunzip } from "zlib";
import { promisify } from "util";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Async gzip JSON envelope for FeedPost.storage: { content, metadata }.
 * @param {{ content?: unknown, metadata?: unknown }} payload
 * @returns {Promise<Buffer>}
 */
export async function compressFeedPayload(payload) {
    const json = JSON.stringify(payload ?? {});
    return gzipAsync(Buffer.from(json, "utf8"));
}

/**
 * @param {Buffer | Uint8Array | { type?: string, data?: number[] } | null | undefined} raw
 * @returns {Promise<{ content?: unknown, metadata?: unknown } | null>}
 */
export async function decompressFeedPayload(raw) {
    if (raw == null) return null;
    let buf;
    if (Buffer.isBuffer(raw)) buf = raw;
    else if (raw instanceof Uint8Array) buf = Buffer.from(raw);
    else if (typeof raw === "object" && raw.type === "Buffer" && Array.isArray(raw.data)) {
        buf = Buffer.from(raw.data);
    } else return null;
    if (!buf.length) return null;
    try {
        const str = (await gunzipAsync(buf)).toString("utf8");
        const parsed = JSON.parse(str);
        if (!parsed || typeof parsed !== "object") return null;
        return parsed;
    } catch {
        return null;
    }
}

/**
 * Expand a lean Mongoose doc that may carry `compressedData` into plain JSON fields.
 * @param {Record<string, unknown>} doc
 * @returns {Promise<Record<string, unknown>>}
 */
export async function expandFeedPostIfCompressed(doc) {
    if (!doc || typeof doc !== "object") return doc;
    const copy = { ...doc };
    const raw = copy.compressedMetadata ?? copy.compressedData;
    const unpacked = await decompressFeedPayload(raw);
    delete copy.compressedMetadata;
    delete copy.compressedData;
    if (unpacked) {
        if (unpacked.content !== undefined) copy.content = unpacked.content;
        if (unpacked.metadata !== undefined) copy.metadata = unpacked.metadata;
    }
    return copy;
}
