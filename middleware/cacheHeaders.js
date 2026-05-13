/**
 * Apply long-lived cache headers for HLS transport segments.
 * Use on Express routes that proxy or serve `.ts` files (e.g. origin shield in front of R2).
 * R2 objects uploaded via videoService also set Cache-Control at upload time for direct CDN hits.
 */
const TS_CACHE = "public, max-age=31536000, immutable";

function pathLooksLikeHlsSegment(urlPath) {
    if (!urlPath) return false;
    const lower = urlPath.split("?")[0].toLowerCase();
    return lower.endsWith(".ts");
}

/**
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @param {import("express").NextFunction} next
 */
export function hlsSegmentCacheHeaders(req, res, next) {
    const p = req.path || req.url || "";
    if (pathLooksLikeHlsSegment(p)) {
        res.setHeader("Cache-Control", TS_CACHE);
    }
    next();
}

export default hlsSegmentCacheHeaders;
