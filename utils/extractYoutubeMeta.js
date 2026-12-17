import { extractYoutubeVideoId } from "./extractYoutubeVideoId.js";

/**
 * Extracts playlist id from watch / embed URLs (?list=…).
 * @param {string} input
 * @returns {string|null}
 */
export function extractYoutubePlaylistId(input) {
    if (input == null || typeof input !== "string") return null;
    const s = input.trim();
    if (!s) return null;
    const list = s.match(/[?&]list=([^&#]+)/i);
    return list ? decodeURIComponent(list[1]).trim() : null;
}

/**
 * @param {string} input
 * @returns {{ videoId: string|null, playlistId: string|null, youtubeUrl: string }}
 */
export function extractYoutubeMeta(input) {
    const youtubeUrl = typeof input === "string" ? input.trim().slice(0, 500) : "";
    const videoId = extractYoutubeVideoId(youtubeUrl);
    const playlistId = extractYoutubePlaylistId(youtubeUrl);
    return {
        videoId: videoId || null,
        playlistId: playlistId || null,
        youtubeUrl,
    };
}

/**
 * @param {{ videoId?: string|null, playlistId?: string|null }} meta
 * @returns {boolean}
 */
export function isValidYoutubeMeta(meta) {
    if (!meta || typeof meta !== "object") return false;
    return Boolean(meta.videoId || meta.playlistId);
}
