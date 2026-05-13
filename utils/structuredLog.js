/**
 * Structured debug logs — pass identifiers and counts only (never full user docs or large arrays).
 */

export function slog(tag, message, meta) {
    if (meta !== undefined && meta !== null && typeof meta === 'object' && Object.keys(meta).length > 0) {
        console.log(`[${tag}] ${message}`, meta);
    } else {
        console.log(`[${tag}] ${message}`);
    }
}

/**
 * @param {string} moduleTag e.g. 'wallet.controller'
 * @param {string} fnName function or handler name
 * @param {unknown} err
 * @param {Record<string, unknown>} [extra] ids, roomId, operation context
 */
export function serror(moduleTag, fnName, err, extra = {}) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    console.error(`[${moduleTag}/${fnName}] ${message}`, {
        ...extra,
        ...(stack ? { stack } : {}),
    });
}
