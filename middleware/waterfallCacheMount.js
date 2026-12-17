/**
 * Mount superCache from waterfall-cache.config — call right after CORS so L1/L2
 * hits return before helmet, parsers, and rate limiters (~1ms path).
 */
import { cache as superCache } from "./superCache.js";
import { NODE_SUPER_CACHE_PATHS } from "../config/waterfall-cache.config.js";

export function mountWaterfallCache(app) {
    NODE_SUPER_CACHE_PATHS.forEach(({ path, ttl, scope, cacheControl, onlyRoot, skipCache }) => {
        const cacheMw = superCache(ttl, scope);
        app.use(path, (req, res, next) => {
            if (req.method !== "GET") return next();
            if (onlyRoot && req.path !== "/" && req.path !== "") return next();
            if (typeof skipCache === "function" && skipCache(req)) return next();
            if (cacheControl) {
                res.setHeader("Cache-Control", cacheControl);
                res.setHeader("Vary", "Accept-Encoding");
            }
            return cacheMw(req, res, next);
        });
    });
    console.log(
        `⚡ [WATERFALL CACHE] L1+L2 on ${NODE_SUPER_CACHE_PATHS.length} paths (early mount)`,
    );
}
