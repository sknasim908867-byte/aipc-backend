import { gunzip } from "zlib";
import { promisify } from "util";

const gunzipAsync = promisify(gunzip);

function toBuffer(g) {
    if (g == null) return null;
    if (Buffer.isBuffer(g)) return g;
    if (g instanceof Uint8Array) return Buffer.from(g);
    if (typeof g === "object" && g.type === "Buffer" && Array.isArray(g.data)) {
        return Buffer.from(g.data);
    }
    return null;
}

/**
 * Strips gzip explanation from API payloads and exposes `mcq.explanationMarkdown`.
 * @param {Record<string, unknown>|null|undefined} post
 * @returns {Promise<Record<string, unknown>|null|undefined>}
 */
/**
 * Ensures YouTube class posts have thumb + mediaUrl for feed cards (student → followers).
 * @param {Record<string, unknown>|null|undefined} post
 */
export function enrichYoutubePostForClient(post) {
    if (!post || typeof post !== "object") return post;
    if (String(post.type || "").toLowerCase() !== "youtube") return post;

    const ym =
        post.youtubeMeta && typeof post.youtubeMeta === "object"
            ? post.youtubeMeta
            : {};
    const videoId = ym.videoId ? String(ym.videoId) : null;
    const thumb =
        (typeof post.imageUrl === "string" && post.imageUrl.trim()) ||
        (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null);

    return {
        ...post,
        youtubeMeta: ym,
        imageUrl: thumb || post.imageUrl || null,
        mediaUrl: post.mediaUrl || thumb || undefined,
    };
}

/**
 * @param {Record<string, unknown>|null|undefined} post
 */
export function enrichFeedPostForClient(post) {
    return enrichYoutubePostForClient(post);
}

export async function expandPostMcqForClient(post) {
    if (!post || typeof post !== "object") return post;
    const mcq = post.mcq;
    if (!mcq || typeof mcq !== "object") {
        return enrichFeedPostForClient(post);
    }
    const buf = toBuffer(mcq.explanationGzip);
    if (!buf?.length) return enrichFeedPostForClient(post);
    try {
        const text = (await gunzipAsync(buf)).toString("utf8");
        const { explanationGzip: _drop, ...restMcq } = mcq;
        return enrichFeedPostForClient({
            ...post,
            mcq: {
                ...restMcq,
                explanationMarkdown: text,
            },
        });
    } catch {
        return enrichFeedPostForClient(post);
    }
}
