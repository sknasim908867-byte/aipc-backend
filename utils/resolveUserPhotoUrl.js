/**
 * Normalize user avatar URLs for mobile clients: relative paths become absolute.
 * Uses R2 public base first (upload-photo), then API host for legacy /storage paths.
 */
const DEFAULT_AVATAR = "https://aipcportal.in/assets/default-avatar.png";

function trimBase(url) {
    return String(url || "").replace(/\/+$/, "");
}

/**
 * @param {string | null | undefined} url
 * @returns {string}
 */
export function resolveUserPhotoUrl(url) {
    const u = String(url ?? "").trim();
    if (!u || u === "null" || u === "undefined") return DEFAULT_AVATAR;
    if (/^https?:\/\//i.test(u)) return u;
    if (u.startsWith("//")) return `https:${u}`;

    const path = u.replace(/^\//, "");
    const r2 = trimBase(process.env.R2_PUBLIC_URL);
    if (r2) return `${r2}/${path}`;

    const apiBase =
        trimBase(process.env.API_PUBLIC_ORIGIN) ||
        trimBase(process.env.FRONTEND_URL) ||
        "https://api.aipcportal.in";
    return `${apiBase}/${path}`;
}

/** Mobile clients: absolute URL or empty (never send default placeholder as a real photo). */
export function publicUserPhotoUrl(url) {
    const resolved = resolveUserPhotoUrl(url);
    if (!resolved || resolved.includes("default-avatar")) return "";
    return resolved;
}

export { DEFAULT_AVATAR };
