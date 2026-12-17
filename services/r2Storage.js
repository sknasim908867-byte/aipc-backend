import {
    S3Client,
    PutObjectCommand,
    DeleteObjectCommand,
    DeleteObjectsCommand,
    ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { createReadStream } from "fs";
import { randomBytes } from "crypto";
import { gzip, createGzip, constants as zlibConstants } from "zlib";
import { promisify } from "util";

const gzipAsync = promisify(gzip);

export const STORIES_PREFIX = "stories/";

/** Social / feed uploads (posts, stories, HLS) — isolated bucket. */
export const R2_CONTEXT_FEED = "feed";
export const R2_CONTEXT_DEFAULT = "default";

let _clientDefault = null;
let _clientFeed = null;

/** Default compression balances CPU on small VPS; prefer client-side resize before upload when possible. */
const GZIP_UPLOAD_OPTS = { level: zlibConstants.Z_DEFAULT_COMPRESSION };

function requireR2Credentials() {
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) {
        throw new Error("R2 is not configured. Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.");
    }
    return { accessKeyId, secretAccessKey };
}

/** Feed bucket lives on a separate Cloudflare account — use dedicated keys when set. */
function getFeedR2Credentials() {
    const accessKeyId = process.env.FEED_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.FEED_R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) {
        throw new Error("R2 is not configured. Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.");
    }
    return { accessKeyId, secretAccessKey };
}

export function isFeedR2Configured() {
    return Boolean(process.env.FEED_R2_ENDPOINT && process.env.FEED_R2_BUCKET);
}

export function isR2AccessDenied(err) {
    const code = String(err?.name || err?.Code || "").trim();
    const msg = String(err?.message || "").toLowerCase();
    return code === "AccessDenied" || msg.includes("access denied") || msg.includes("not authorized");
}

function resolveFeedUploadContext() {
    return isFeedR2Configured() ? R2_CONTEXT_FEED : R2_CONTEXT_DEFAULT;
}

/**
 * @param {typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED} [context]
 */
export function getClient(context = R2_CONTEXT_DEFAULT) {
    if (context === R2_CONTEXT_FEED) {
        if (!isFeedR2Configured()) {
            return getClient(R2_CONTEXT_DEFAULT);
        }
        if (_clientFeed) return _clientFeed;
        const endpoint = process.env.FEED_R2_ENDPOINT;
        const { accessKeyId, secretAccessKey } = getFeedR2Credentials();
        _clientFeed = new S3Client({
            region: "auto",
            endpoint,
            credentials: { accessKeyId, secretAccessKey },
            maxAttempts: 2,          // default is 3; fail fast on R2 errors so hung uploads free memory sooner
        });
        return _clientFeed;
    }
    if (_clientDefault) return _clientDefault;
    const endpoint = process.env.R2_ENDPOINT;
    const { accessKeyId, secretAccessKey } = requireR2Credentials();
    if (!endpoint) {
        throw new Error("R2 is not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY.");
    }
    _clientDefault = new S3Client({
        region: "auto",
        endpoint,
        credentials: { accessKeyId, secretAccessKey },
        maxAttempts: 2,          // fail fast on R2 errors so hung uploads free memory sooner
    });
    return _clientDefault;
}

/**
 * @param {typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED} context
 */
export function getBucketName(context = R2_CONTEXT_DEFAULT) {
    if (context === R2_CONTEXT_FEED) {
        if (!isFeedR2Configured()) {
            return getBucketName(R2_CONTEXT_DEFAULT);
        }
        return process.env.FEED_R2_BUCKET;
    }
    const bucket = process.env.R2_BUCKET_NAME;
    if (!bucket) throw new Error("R2_BUCKET_NAME is not set.");
    return bucket;
}

/**
 * Public base URL for building CDN links (no trailing slash).
 * @param {typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED} context
 */
export function getR2PublicBase(context = R2_CONTEXT_DEFAULT) {
    if (context === R2_CONTEXT_FEED) {
        if (!isFeedR2Configured()) {
            return getR2PublicBase(R2_CONTEXT_DEFAULT);
        }
        const feedBase = (process.env.FEED_R2_PUBLIC_URL || "").replace(/\/+$/, "");
        return feedBase || getR2PublicBase(R2_CONTEXT_DEFAULT);
    }
    return (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
}

/**
 * @param {string} key
 * @param {typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED} [context]
 */
export function publicUrlForKey(key, context = R2_CONTEXT_FEED) {
    const base = getR2PublicBase(context);
    const k = String(key || "").replace(/^\/+/, "");
    return base && k ? `${base}/${k}` : "";
}

function normalizeStoriesKey(filename) {
    if (!filename || typeof filename !== "string") {
        throw new Error("Invalid R2 object key");
    }
    return filename.startsWith(STORIES_PREFIX) ? filename : `${STORIES_PREFIX}${filename}`;
}

/**
 * Stream a file from disk into the **default** R2 bucket (no full-file buffer).
 * @param {string} filePath
 * @param {string} mimetype
 * @param {string} extension - without or with leading dot (e.g. "jpg" or ".jpg")
 * @returns {Promise<string>} Object key under stories/ (e.g. stories/1709123456789_abcd.jpg)
 */
export async function uploadFileToR2(filePath, mimetype, extension) {
    if (!filePath) {
        throw new Error("Missing file path");
    }
    const readStream = createReadStream(filePath);
    return uploadStreamToR2(readStream, mimetype, extension, { context: R2_CONTEXT_DEFAULT });
}

/**
 * Stream a **raw** file (no gzip) into the **feed** R2 bucket — use for video/image (already compressed codecs).
 * Gzip does not shrink MP4/JPEG meaningfully and wastes CPU on upload and at read time.
 * @param {string} filePath
 * @param {string} mimetype
 * @param {string} extension
 * @returns {Promise<string>} stories/… key (e.g. stories/1709123456789_abcd.mp4)
 */
/**
 * @returns {Promise<{ key: string, context: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED }>}
 */
export async function uploadRawFileStreamToFeedR2(filePath, mimetype, extension) {
    if (!filePath) {
        throw new Error("Missing file path");
    }

    async function attempt(context) {
        const readStream = createReadStream(filePath);
        const key = await uploadStreamToR2(readStream, mimetype, extension, { context });
        return { key, context };
    }

    const primary = resolveFeedUploadContext();
    try {
        return await attempt(primary);
    } catch (err) {
        if (primary === R2_CONTEXT_FEED && isR2AccessDenied(err)) {
            console.warn("[R2] Feed bucket access denied — retrying upload on default bucket");
            return await attempt(R2_CONTEXT_DEFAULT);
        }
        throw err;
    }
}

/**
 * Upload a file to an explicit key (e.g. notes/{userId}/file.pdf) with feed→default fallback.
 * @returns {Promise<{ key: string, context: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED, publicUrl: string }>}
 */
export async function uploadRawFileAtKeyToFeedR2(filePath, key, mimetype) {
    if (!filePath || !key) {
        throw new Error("Missing file path or object key");
    }

    async function attempt(context) {
        const readStream = createReadStream(filePath);
        const publicUrl = await putR2Object({
            key,
            body: readStream,
            contentType: mimetype || "application/octet-stream",
            context,
        });
        return { key, context, publicUrl };
    }

    const primary = resolveFeedUploadContext();
    try {
        return await attempt(primary);
    } catch (err) {
        if (primary === R2_CONTEXT_FEED && isR2AccessDenied(err)) {
            console.warn("[R2] Feed bucket access denied — retrying keyed upload on default bucket");
            return await attempt(R2_CONTEXT_DEFAULT);
        }
        throw err;
    }
}

/**
 * Gzip a Buffer in memory then upload to the **feed** R2 bucket.
 * Used for images already converted to WebP (small buffer, typically <200 KB after sharp).
 * The key ends in "<ext>.gz" so the client knows to decompress before display.
 * @param {Buffer} buffer - Raw (uncompressed) file data
 * @param {string} mimetype - Original MIME, e.g. "image/webp"
 * @param {string} extension - Original ext without leading dot, e.g. "webp"
 * @returns {Promise<string>} Object key, e.g. "stories/1234_abcd.webp.gz"
 */
export async function uploadGzippedBufferToFeedR2(buffer, mimetype, extension) {
    const bucket = getBucketName(R2_CONTEXT_FEED);
    const ext = String(extension || "bin").replace(/^\./, "").toLowerCase();
    const safeExt = ext.replace(/[^\w.-]+/g, "") || "bin";
    const name = `${Date.now()}_${randomBytes(8).toString("hex")}.${safeExt}.gz`;
    const key = `${STORIES_PREFIX}${name}`;

    const compressed = await gzipAsync(buffer, { level: 6 });

    const client = getClient(R2_CONTEXT_FEED);
    await client.send(
        new PutObjectCommand({
            Bucket:      bucket,
            Key:         key,
            Body:        compressed,
            ContentType: mimetype || "application/octet-stream",
        })
    );
    return key;
}

/**
 * Stream gzip of a file from disk into the **feed** R2 bucket (no full-file Buffer read).
 * Prefer {@link uploadRawFileStreamToFeedR2} for images/video; reserve gzip for text/JSON payloads.
 * @param {string} filePath
 * @param {string} mimetype
 * @param {string} extension
 * @returns {Promise<string>} stories/… key
 */
export async function uploadGzipFileStreamToFeedR2(filePath, mimetype, extension) {
    if (!filePath) {
        throw new Error("Missing file path");
    }
    const bucket = getBucketName(R2_CONTEXT_FEED);

    let ext = String(extension || "").replace(/^\./, "").toLowerCase() || "bin";
    const safeExt = ext.replace(/[^\w.-]+/g, "") || "bin";
    const name = `${Date.now()}_${randomBytes(8).toString("hex")}.${safeExt}.gz`;
    const key = `${STORIES_PREFIX}${name}`;

    const readStream = createReadStream(filePath);
    const gzip = createGzip(GZIP_UPLOAD_OPTS);
    readStream.on("error", (err) => gzip.destroy(err));
    const bodyStream = readStream.pipe(gzip);

    const client = getClient(R2_CONTEXT_FEED);
    const upload = new Upload({
        client,
        params: {
            Bucket: bucket,
            Key: key,
            Body: bodyStream,
            ContentType: mimetype || "application/octet-stream",
            ContentEncoding: "gzip",
        },
    });
    await upload.done();
    return key;
}

/**
 * Stream / multipart upload to R2 (reduces peak RAM vs buffering full file).
 * @param {import("stream").Readable} bodyStream
 * @param {string} mimetype
 * @param {string} extension
 * @param {{ context?: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED }} [opts]
 * @returns {Promise<string>} stories/… key
 */
export async function uploadStreamToR2(bodyStream, mimetype, extension, opts = {}) {
    const context = opts.context === R2_CONTEXT_FEED ? R2_CONTEXT_FEED : R2_CONTEXT_DEFAULT;
    if (!bodyStream) {
        throw new Error("Missing upload stream");
    }
    const bucket = getBucketName(context);

    let ext = String(extension || "").replace(/^\./, "").toLowerCase() || "bin";
    const safeExt = ext.replace(/[^\w.-]+/g, "") || "bin";
    const name = `${Date.now()}_${randomBytes(8).toString("hex")}.${safeExt}`;
    const key = `${STORIES_PREFIX}${name}`;

    const client = getClient(context);
    const upload = new Upload({
        client,
        params: {
            Bucket: bucket,
            Key: key,
            Body: bodyStream,
            ContentType: mimetype || "application/octet-stream",
        },
    });
    await upload.done();
    return key;
}

function bodyIsNodeReadableStream(body) {
    return body != null && typeof body.pipe === "function";
}

/**
 * Single-object upload with optional Cache-Control (e.g. HLS segments for Cloudflare edge).
 * Readable streams use multipart {@link Upload} so the body is not buffered in RAM.
 * @param {{ key: string, body: Buffer|Uint8Array|string|import("stream").Readable, contentType: string, cacheControl?: string, context?: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED }} opts
 * @returns {Promise<string>} Public URL
 */
export async function putR2Object(opts) {
    const { key, body, contentType, cacheControl, context: ctx } = opts;
    const context = ctx === R2_CONTEXT_FEED ? R2_CONTEXT_FEED : R2_CONTEXT_DEFAULT;
    if (!key || body == null) {
        throw new Error("putR2Object: key and body are required");
    }
    const bucket = getBucketName(context);
    const client = getClient(context);
    const baseParams = {
        Bucket: bucket,
        Key: key,
        ContentType: contentType || "application/octet-stream",
        Body: body,
    };
    if (cacheControl) {
        baseParams.CacheControl = cacheControl;
    }

    if (bodyIsNodeReadableStream(body)) {
        const upload = new Upload({ client, params: baseParams });
        await upload.done();
    } else {
        await client.send(new PutObjectCommand(baseParams));
    }

    const base = getR2PublicBase(context);
    return `${base}/${key}`;
}

/**
 * List all object keys under a prefix (paginated). Used for orphan R2 cleanup.
 * @param {string} prefix — e.g. {@link STORIES_PREFIX}
 * @param {number} [maxKeysPerPage]
 * @param {{ context?: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED }} [opts]
 * @returns {Promise<{ key: string, lastModified?: Date }[]>}
 */
export async function listR2ObjectsWithPrefix(prefix, maxKeysPerPage = 500, opts = {}) {
    const context = opts.context === R2_CONTEXT_DEFAULT ? R2_CONTEXT_DEFAULT : R2_CONTEXT_FEED;
    const client = getClient(context);
    const bucket = getBucketName(context);
    const out = [];
    let token;
    do {
        const res = await client.send(
            new ListObjectsV2Command({
                Bucket: bucket,
                Prefix: prefix,
                MaxKeys: maxKeysPerPage,
                ContinuationToken: token,
            })
        );
        for (const o of res.Contents || []) {
            if (o.Key) out.push({ key: o.Key, lastModified: o.LastModified });
        }
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out;
}

/**
 * Deletes the object for this story media key (stories/...).
 * Defaults to the **feed** bucket unless `opts.context` is `R2_CONTEXT_DEFAULT`.
 */
export async function deleteFileFromR2(filename, opts = {}) {
    const context = opts.context === R2_CONTEXT_DEFAULT ? R2_CONTEXT_DEFAULT : R2_CONTEXT_FEED;
    const bucket = getBucketName(context);
    const Key = normalizeStoriesKey(filename);
    const client = getClient(context);
    await client.send(
        new DeleteObjectCommand({
            Bucket: bucket,
            Key,
        })
    );
}

const DELETE_OBJECTS_BATCH = 1000;

/**
 * Delete every object under a prefix (recursive folder delete for R2/S3).
 * @param {string} prefix — e.g. `stories/hls/abc123/` (trailing slash optional)
 * @param {{ context?: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED }} [opts]
 * @returns {Promise<{ deleted: number }>}
 */
export async function deleteFolderFromR2(prefix, opts = {}) {
    const context = opts.context === R2_CONTEXT_DEFAULT ? R2_CONTEXT_DEFAULT : R2_CONTEXT_FEED;
    const raw = String(prefix || "").replace(/^\/+/, "");
    const normalized = raw.endsWith("/") ? raw : `${raw}/`;
    if (!normalized || normalized === "/") {
        throw new Error("deleteFolderFromR2: invalid prefix");
    }

    const keys = (await listR2ObjectsWithPrefix(normalized, 500, opts)).map((o) => o.key).filter(Boolean);
    if (!keys.length) {
        return { deleted: 0 };
    }

    const bucket = getBucketName(context);
    const client = getClient(context);
    let deleted = 0;
    for (let i = 0; i < keys.length; i += DELETE_OBJECTS_BATCH) {
        const batch = keys.slice(i, i + DELETE_OBJECTS_BATCH);
        await client.send(
            new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
            })
        );
        deleted += batch.length;
    }
    return { deleted };
}

/**
 * Object key under the feed bucket from a full public URL, or null if URL is not under {@link getR2PublicBase}.
 * @param {string} [url]
 * @param {typeof R2_CONTEXT_FEED} [context]
 * @returns {string|null}
 */
export function feedObjectKeyFromPublicUrl(url, context = R2_CONTEXT_FEED) {
    const base = getR2PublicBase(context);
    const u = String(url || "").trim();
    if (!base || !u.startsWith(base)) {
        return null;
    }
    const rest = u.slice(base.length).replace(/^\/+/, "");
    return rest || null;
}

/**
 * Prefix for {@link deleteFolderFromR2} from an HLS master playlist URL (…/stories/hls/{id}/index.m3u8).
 * @param {string} [masterUrl]
 * @returns {string|null}
 */
export function hlsFolderPrefixFromMasterUrl(masterUrl) {
    const key = feedObjectKeyFromPublicUrl(masterUrl);
    if (!key || !key.includes("/")) {
        return null;
    }
    const lower = key.toLowerCase();
    if (!lower.includes("index.m3u8")) {
        return null;
    }
    const dir = key.replace(/index\.m3u8$/i, "").replace(/\/+$/, "");
    return dir ? `${dir}/` : null;
}

/**
 * Deletes story source object and optional HLS ladder folder under `stories/hls/{id}/`.
 * @param {{ mediaFilename?: string|null, hlsVideoId?: string|null }} story
 * @param {{ context?: typeof R2_CONTEXT_DEFAULT | typeof R2_CONTEXT_FEED }} [opts]
 */
export async function purgeStoryMediaFromR2(story, opts = {}) {
    const hlsId = story?.hlsVideoId;
    if (hlsId) {
        const safe = String(hlsId).replace(/[^a-zA-Z0-9_-]/g, "");
        if (safe.length >= 8) {
            await deleteFolderFromR2(`stories/hls/${safe}/`, opts);
        }
    }
    const fn = story?.mediaFilename;
    if (fn) {
        await deleteFileFromR2(fn, opts);
    }
}

/**
 * Titan social `Post` cleanup: HLS folder from `hlsMasterUrl`, then single-object keys from R2 public URLs.
 * @param {{ hlsMasterUrl?: string|null, r2MediaUrl?: string|null, imageUrl?: string|null }} post
 */
export async function purgeTitanPostMediaFromR2(post, opts = {}) {
    const hls = post?.hlsMasterUrl;
    if (hls) {
        const prefix = hlsFolderPrefixFromMasterUrl(hls);
        if (prefix) {
            await deleteFolderFromR2(prefix, opts);
        }
    }
    for (const url of [post?.r2MediaUrl, post?.imageUrl, post?.videoUrl]) {
        const key = feedObjectKeyFromPublicUrl(url);
        if (key && !key.startsWith(`${STORIES_PREFIX}hls/`)) {
            try {
                await deleteFileFromR2(key, opts);
            } catch {
                /* best-effort */
            }
        }
    }
}

/** PDF / exam attachment keys on feed R2 (not used for kept youtube / note_share retention). */
export async function purgePostAttachmentsFromR2(post, opts = {}) {
    for (const url of [
        post?.noteMeta?.documentUrl,
        post?.examCountdownMeta?.documentUrl,
    ]) {
        const key = feedObjectKeyFromPublicUrl(url);
        if (key) {
            try {
                await deleteFileFromR2(key, opts);
            } catch {
                /* best-effort */
            }
        }
    }
}
