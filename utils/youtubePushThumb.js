/**
 * YouTube thumbnails for feed cards and FCM rich notifications.
 */
import { extractYoutubeMeta } from "./extractYoutubeMeta.js";

/**
 * @param {string|null|undefined} videoId
 * @returns {string|null}
 */
export function youtubeThumbFromVideoId(videoId) {
    const id = String(videoId || "").trim();
    if (!id) return null;
    return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

/**
 * First video in a public playlist (RSS, no API key).
 * @param {string} playlistId
 * @returns {Promise<string|null>}
 */
export async function fetchFirstVideoIdFromPlaylist(playlistId) {
    const pl = String(playlistId || "").trim();
    if (!pl) return null;
    try {
        const url = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(pl)}`;
        const res = await fetch(url, { headers: { Accept: "application/xml, text/xml, */*" } });
        if (!res.ok) return null;
        const xml = await res.text();
        const m = xml.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i);
        return m?.[1] ? String(m[1]).trim() : null;
    } catch {
        return null;
    }
}

/**
 * Resolve hqdefault thumb URL for a YouTube post meta object.
 * @param {{ videoId?: string|null, playlistId?: string|null, youtubeUrl?: string }} meta
 * @returns {Promise<{ thumbUrl: string|null, videoId: string|null }>}
 */
export async function resolveYoutubeThumbForMeta(meta) {
    const base = meta && typeof meta === "object" ? meta : {};
    let videoId = base.videoId ? String(base.videoId).trim() : null;
    if (!videoId && base.youtubeUrl) {
        videoId = extractYoutubeMeta(base.youtubeUrl).videoId;
    }
    if (videoId) {
        return { thumbUrl: youtubeThumbFromVideoId(videoId), videoId };
    }
    if (base.playlistId) {
        const first = await fetchFirstVideoIdFromPlaylist(base.playlistId);
        if (first) {
            return { thumbUrl: youtubeThumbFromVideoId(first), videoId: first };
        }
    }
    return { thumbUrl: null, videoId: null };
}

/**
 * @param {Record<string, unknown>|null|undefined} post
 * @returns {string|null}
 */
export function resolveYoutubeThumbFromPost(post) {
    if (!post || typeof post !== "object") return null;
    const ym = post.youtubeMeta && typeof post.youtubeMeta === "object" ? post.youtubeMeta : {};
    const fromMeta = youtubeThumbFromVideoId(ym.videoId);
    if (fromMeta) return fromMeta;
    const img = post.imageUrl;
    if (typeof img === "string" && /^https?:\/\//i.test(img.trim())) return img.trim();
    return null;
}
