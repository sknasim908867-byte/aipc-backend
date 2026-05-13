/**
 * ============================================================
 * 🐛 AIPC DEV DEBUG LOGGER
 * ============================================================
 * Development-only colorful logger.
 * Automatically disabled in production (NODE_ENV=production).
 * ============================================================
 */

const IS_DEV = process.env.NODE_ENV !== "production";

// ANSI color codes
const C = {
    reset:   "\x1b[0m",
    bold:    "\x1b[1m",
    dim:     "\x1b[2m",

    black:   "\x1b[30m",
    red:     "\x1b[31m",
    green:   "\x1b[32m",
    yellow:  "\x1b[33m",
    blue:    "\x1b[34m",
    magenta: "\x1b[35m",
    cyan:    "\x1b[36m",
    white:   "\x1b[37m",

    bgRed:     "\x1b[41m",
    bgGreen:   "\x1b[42m",
    bgYellow:  "\x1b[43m",
    bgBlue:    "\x1b[44m",
    bgMagenta: "\x1b[45m",
    bgCyan:    "\x1b[46m",
};

const timestamp = () => {
    const now = new Date();
    return `${C.dim}${now.toTimeString().split(" ")[0]}.${String(now.getMilliseconds()).padStart(3, "0")}${C.reset}`;
};

// Method color map
const METHOD_COLOR = {
    GET:    C.green,
    POST:   C.blue,
    PUT:    C.yellow,
    PATCH:  C.yellow,
    DELETE: C.red,
};

// Status color map
const statusColor = (code) => {
    if (code >= 500) return C.red;
    if (code >= 400) return C.yellow;
    if (code >= 300) return C.cyan;
    return C.green;
};

// ── Core logger ───────────────────────────────────────────────────────────────
const debug = {

    /** General info log */
    info: (label, ...args) => {
        if (!IS_DEV) return;
        console.log(`${timestamp()} ${C.cyan}${C.bold}[INFO]${C.reset} ${C.cyan}${label}${C.reset}`, ...args);
    },

    /** Success log */
    ok: (label, ...args) => {
        if (!IS_DEV) return;
        console.log(`${timestamp()} ${C.green}${C.bold}[✓ OK]${C.reset} ${C.green}${label}${C.reset}`, ...args);
    },

    /** Warning log */
    warn: (label, ...args) => {
        if (!IS_DEV) return;
        console.warn(`${timestamp()} ${C.yellow}${C.bold}[WARN]${C.reset} ${C.yellow}${label}${C.reset}`, ...args);
    },

    /** Error log */
    error: (label, ...args) => {
        if (!IS_DEV) return;
        console.error(`${timestamp()} ${C.red}${C.bold}[ERR ]${C.reset} ${C.red}${label}${C.reset}`, ...args);
    },

    /** Delete operation specific log */
    del: (label, ...args) => {
        if (!IS_DEV) return;
        console.log(`${timestamp()} ${C.bgRed}${C.white}${C.bold} DELETE ${C.reset} ${C.red}${label}${C.reset}`, ...args);
    },

    /** DB query log */
    db: (label, ...args) => {
        if (!IS_DEV) return;
        console.log(`${timestamp()} ${C.magenta}${C.bold}[ DB ]${C.reset} ${C.magenta}${label}${C.reset}`, ...args);
    },

    /** Cache log */
    cache: (label, ...args) => {
        if (!IS_DEV) return;
        console.log(`${timestamp()} ${C.cyan}${C.bold}[CACHE]${C.reset} ${C.cyan}${label}${C.reset}`, ...args);
    },

    /** Print a separator line */
    divider: (title = "") => {
        if (!IS_DEV) return;
        const line = "─".repeat(60);
        if (title) {
            console.log(`${C.dim}${line}${C.reset}`);
            console.log(`${C.bold}  ${title}${C.reset}`);
            console.log(`${C.dim}${line}${C.reset}`);
        } else {
            console.log(`${C.dim}${line}${C.reset}`);
        }
    },

    /** Print a pretty object (JSON) */
    inspect: (label, obj) => {
        if (!IS_DEV) return;
        console.log(`${timestamp()} ${C.blue}${C.bold}[DATA]${C.reset} ${C.bold}${label}${C.reset}`);
        console.log(JSON.stringify(obj, null, 2));
    },
};

// ── Express Middleware: Request Logger ────────────────────────────────────────
/**
 * Use in server.js:
 *   import { requestLogger } from "./utils/debugLogger.js";
 *   if (process.env.NODE_ENV !== "production") app.use(requestLogger);
 */
export const requestLogger = (req, res, next) => {
    if (!IS_DEV) return next();

    const start  = Date.now();
    const method = req.method;
    const url    = req.originalUrl || req.url;
    const mColor = METHOD_COLOR[method] || C.white;

    // Log on response finish — evaluate req.user lazily so auth middleware
    // has already run and populated req.user by the time this fires.
    res.on("finish", () => {
        const ms       = Date.now() - start;
        const sCode    = res.statusCode;
        const sColor   = statusColor(sCode);
        const userId   = req.user?._id || req.user?.id || "guest";
        const userRole = req.user?.role || "—";

        const bodyKeys = req.body && typeof req.body === "object"
            ? Object.keys(req.body).filter(k => !["password","token","clientIP"].includes(k))
            : [];

        let bodyHint = bodyKeys.length ? `${C.dim}body:[${bodyKeys.join(",")}]${C.reset}` : "";

        console.log(
            `${timestamp()} ` +
            `${mColor}${C.bold}${method.padEnd(7)}${C.reset}` +
            `${C.white}${url}${C.reset} ` +
            `${sColor}${C.bold}${sCode}${C.reset} ` +
            `${C.dim}${ms}ms${C.reset} ` +
            `${C.yellow}user:${userId}${C.reset} ` +
            `${C.dim}role:${userRole}${C.reset} ` +
            bodyHint
        );
    });

    next();
};

export default debug;
