import { expandFeedPostIfCompressed } from "../services/feedPostCodec.js";

async function walk(value) {
    if (value == null) return value;
    if (Array.isArray(value)) {
        return Promise.all(value.map((x) => walk(x)));
    }
    if (typeof value === "object" && value.constructor?.name === "Object") {
        if ("compressedMetadata" in value || "compressedData" in value) {
            return expandFeedPostIfCompressed(value);
        }
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = await walk(v);
        }
        return out;
    }
    return value;
}

/**
 * Walks JSON and expands any object carrying `compressedData` into `content` / `metadata`.
 * Mount on routes that may return FeedPost-shaped documents.
 */
export function decompressFeedPostResponse(req, res, next) {
    const send = res.json.bind(res);
    res.json = (body) => {
        walk(body).then(
            (expanded) => send(expanded),
            () => send(body),
        );
    };
    next();
}
