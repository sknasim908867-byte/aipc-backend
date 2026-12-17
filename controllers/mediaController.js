/**
 * Stream R2 public objects through the API so browser fetch/canvas (PDF, JPEG share)
 * works without R2 bucket CORS on *.r2.dev.
 */
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

const R2_BUCKET = process.env.R2_BUCKET_NAME || "aipc-questions";
const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");

const FEED_R2_BUCKET = process.env.FEED_R2_BUCKET || "";
const FEED_R2_PUBLIC_URL = (process.env.FEED_R2_PUBLIC_URL || "").replace(/\/+$/, "");

const ALLOWED_KEY_PREFIXES = [
    "avatars/",
    "avatar/",
    "group-avatars/",
    "thumbnails/",
    "profiles/",
    "results/",
    "feed/",
    "stories/",
];

const isCloudEnabled = Boolean(
    process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_ENDPOINT
);

const isFeedCloudEnabled = Boolean(
    FEED_R2_BUCKET &&
    process.env.FEED_R2_ENDPOINT &&
    (process.env.FEED_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID) &&
    (process.env.FEED_R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY)
);

const r2 = isCloudEnabled
    ? new S3Client({
          region: "auto",
          endpoint: process.env.R2_ENDPOINT,
          credentials: {
              accessKeyId: process.env.R2_ACCESS_KEY_ID,
              secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
          },
      })
    : null;

const feedR2 = isFeedCloudEnabled
    ? new S3Client({
          region: "auto",
          endpoint: process.env.FEED_R2_ENDPOINT,
          credentials: {
              accessKeyId: process.env.FEED_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID,
              secretAccessKey: process.env.FEED_R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY,
          },
      })
    : null;

function extractR2Target(keyOrUrl) {
    const raw = String(keyOrUrl || "").trim();
    if (!raw) return null;

    if (raw.startsWith("http://") || raw.startsWith("https://")) {
        if (FEED_R2_PUBLIC_URL && raw.startsWith(FEED_R2_PUBLIC_URL)) {
            return { key: raw.slice(FEED_R2_PUBLIC_URL.length + 1), useFeed: true };
        }
        if (R2_PUBLIC_URL && raw.startsWith(R2_PUBLIC_URL)) {
            return { key: raw.slice(R2_PUBLIC_URL.length + 1), useFeed: false };
        }
        try {
            const u = new URL(raw);
            if (u.hostname.endsWith(".r2.dev")) {
                const key = u.pathname.replace(/^\//, "");
                const lower = key.toLowerCase();
                return { key, useFeed: lower.startsWith("feed/") || lower.startsWith("stories/") };
            }
        } catch {
            return null;
        }
        return null;
    }

    const key = raw.replace(/^\//, "");
    const lower = key.toLowerCase();
    return { key, useFeed: lower.startsWith("feed/") || lower.startsWith("stories/") };
}

function isAllowedR2Key(key) {
    if (!key || key.includes("..")) return false;
    const lower = key.toLowerCase();
    return ALLOWED_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function contentTypeForKey(key) {
    const lower = String(key || "").toLowerCase();
    if (lower.endsWith(".jpg.gz") || lower.endsWith(".jpeg.gz")) return "application/gzip";
    if (lower.endsWith(".png.gz")) return "application/gzip";
    if (lower.endsWith(".webp.gz")) return "application/gzip";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    return "application/octet-stream";
}

/**
 * GET /api/v1/media/r2?url=...  or  ?key=avatars/...
 */
export const proxyR2Media = async (req, res) => {
    try {
        if (!r2 && !feedR2) {
            return res.status(503).json({ success: false, message: "Cloud storage not configured" });
        }

        const target = extractR2Target(req.query.key || req.query.url);
        if (!target || !target.key) {
            return res.status(400).json({ success: false, message: "Valid R2 key or url required" });
        }
        if (!isAllowedR2Key(target.key)) {
            return res.status(403).json({ success: false, message: "Media path not allowed" });
        }

        const useFeedClient = Boolean(target.useFeed && feedR2);
        const client = useFeedClient ? feedR2 : r2;
        const bucket = useFeedClient ? FEED_R2_BUCKET : R2_BUCKET;
        if (!client) {
            return res.status(503).json({ success: false, message: "Cloud storage not configured" });
        }

        const r2Res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: target.key }));

        res.setHeader("Content-Type", r2Res.ContentType || contentTypeForKey(target.key));
        res.setHeader("Cache-Control", "private, max-age=3600");
        if (r2Res.ContentLength) {
            res.setHeader("Content-Length", r2Res.ContentLength);
        }

        r2Res.Body.on("error", (streamErr) => {
            console.error("[MEDIA PROXY] R2 stream error:", streamErr.message);
            if (!res.headersSent) {
                res.status(500).json({ success: false, message: "Stream interrupted" });
            } else {
                res.destroy(streamErr);
            }
        });

        r2Res.Body.pipe(res);
    } catch (error) {
        if (error.name === "NoSuchKey" || error.$metadata?.httpStatusCode === 404) {
            return res.status(404).json({ success: false, message: "Media not found" });
        }
        console.error("[MEDIA PROXY] Error:", error.message);
        res.status(500).json({ success: false, message: "Failed to fetch media" });
    }
};
