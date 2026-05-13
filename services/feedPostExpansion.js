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
export async function expandPostMcqForClient(post) {
    if (!post || typeof post !== "object") return post;
    const mcq = post.mcq;
    if (!mcq || typeof mcq !== "object") return post;
    const buf = toBuffer(mcq.explanationGzip);
    if (!buf?.length) return post;
    try {
        const text = (await gunzipAsync(buf)).toString("utf8");
        const { explanationGzip: _drop, ...restMcq } = mcq;
        return {
            ...post,
            mcq: {
                ...restMcq,
                explanationMarkdown: text,
            },
        };
    } catch {
        return post;
    }
}
