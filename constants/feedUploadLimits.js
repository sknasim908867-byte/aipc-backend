/** Strict Mode (Option B) — feed & story upload caps (server-enforced). */
export const FEED_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const FEED_VIDEO_MAX_BYTES = 15 * 1024 * 1024;
export const FEED_DOC_MAX_BYTES = 5 * 1024 * 1024;
/** Max bytes after gunzip for client-compressed PDF uploads (zip-bomb guard). */
export const PDF_MAX_DECOMPRESSED_BYTES = 5 * 1024 * 1024;

export const FEED_IMAGE_MAX_MB = FEED_IMAGE_MAX_BYTES / (1024 * 1024);
export const FEED_VIDEO_MAX_MB = FEED_VIDEO_MAX_BYTES / (1024 * 1024);

export const FEED_MEDIA_MIMES = new Set([
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/gif",
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "application/zip",
]);

export const FEED_DOC_MIMES = new Set([
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "application/pdf",
    "application/gzip",
]);
