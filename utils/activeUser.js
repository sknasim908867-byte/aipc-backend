/**
 * Exclude soft-deleted / anonymized accounts from feeds, stories, and suggestions.
 */

export function isDeletedAccount(user) {
    if (!user || typeof user !== "object") return false;
    if (user.accountDeletedAt) return true;
    if (user.isBanned === true) return true;
    const name = String(user.name || "").trim().toLowerCase();
    if (!name) return false;
    if (name === "deleted user" || name === "deleted") return true;
    if (/^deleted\b/.test(name)) return true;
    return false;
}

/** Drop feed/social posts whose populated `author` is a deleted account. */
export function filterPostsFromDeletedAuthors(posts) {
    if (!Array.isArray(posts)) return [];
    return posts.filter((p) => !isDeletedAccount(p?.author));
}
