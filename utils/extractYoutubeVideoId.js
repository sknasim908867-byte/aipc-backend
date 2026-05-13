/**
 * Extracts YouTube video ID from common URL shapes (watch, embed, shorts, youtu.be).
 * @param {string} input
 * @returns {string|null}
 */
export function extractYoutubeVideoId(input) {
    if (input == null || typeof input !== "string") return null;
    const s = input.trim();
    if (!s) return null;

    const short = s.match(/youtu\.be\/([^?&/#]+)/i);
    if (short) return short[1];

    const vParam = s.match(/[?&]v=([^?&#/]+)/i);
    if (vParam) return vParam[1];

    const embed = s.match(/youtube\.com\/embed\/([^?&#/]+)/i);
    if (embed) return embed[1];

    const shorts = s.match(/youtube\.com\/shorts\/([^?&#/]+)/i);
    if (shorts) return shorts[1];

    return null;
}
