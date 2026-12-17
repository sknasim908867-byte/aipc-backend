/**
 * Exam countdown post rules — one active alert per user, report → hide/block, daily reminders.
 */
import Post from "../models/Post.js";
import User from "../models/userModel.js";
import FeedPost from "../models/FeedPost.js";
import { clearSmartFeedLruCache } from "./cacheService.js";

export const EXAM_COUNTDOWN_REPORT_HIDE_AT = 3;

export function examCountdownEndMs(row, nowMs = Date.now()) {
    if (!row || typeof row !== "object") return null;
    const raw =
        row.expiresAt
        ?? row.examCountdownMeta?.examDate
        ?? row.metadata?.examDate
        ?? row.content?.examDate;
    if (!raw) return null;
    const t = new Date(raw).getTime();
    return Number.isFinite(t) ? t : null;
}

export function isExamCountdownRow(row) {
    if (!row || typeof row !== "object") return false;
    const type = String(row.type || "").toLowerCase();
    if (type === "exam_countdown") return true;
    const cardKind = String(row.feedCardType || "").toLowerCase();
    if (cardKind === "exam_countdown") return true;
    const metaKind = String(row.metadata?.kind || "").toLowerCase();
    const contentKind = String(row.content?.kind || "").toLowerCase();
    return metaKind === "exam_countdown" || contentKind === "exam_countdown";
}

/** True when row is not an exam alert, or exam end time is still in the future. */
export function isExamCountdownActive(row, nowMs = Date.now()) {
    if (!isExamCountdownRow(row)) return true;
    const endMs = examCountdownEndMs(row, nowMs);
    if (endMs == null) return true;
    return endMs > nowMs;
}

/** Drop expired exam alerts after fetch — do not use in Mongo $or (breaks compound queries). */
export function filterActiveExamCountdownRows(rows, nowMs = Date.now()) {
    if (!Array.isArray(rows)) return [];
    return rows.filter((row) => isExamCountdownActive(row, nowMs));
}

/** Soft-delete expired exam alerts and remove linked FeedPost rows. */
export async function expirePastExamCountdownPosts(now = new Date()) {
    const expired = await Post.find({
        type: "exam_countdown",
        isDeleted: false,
        $or: [
            { expiresAt: { $lte: now } },
            { "examCountdownMeta.examDate": { $lte: now } },
        ],
    })
        .select("_id author")
        .lean();

    if (!expired.length) return { removed: 0 };

    const ids = expired.map((p) => p._id);
    await Post.updateMany({ _id: { $in: ids } }, { $set: { isDeleted: true } });
    await FeedPost.deleteMany({
        $or: [
            { postId: { $in: ids } },
            { feedCardType: "exam_countdown", expiresAt: { $lte: now } },
        ],
    });

    const byAuthor = {};
    for (const p of expired) {
        const authorId = String(p.author);
        byAuthor[authorId] = (byAuthor[authorId] || 0) + 1;
    }
    await Promise.all(
        Object.entries(byAuthor).map(([authorId, dec]) =>
            User.findByIdAndUpdate(authorId, { $inc: { postCount: -dec } }).catch(() => {}),
        ),
    );

    clearSmartFeedLruCache();
    return { removed: expired.length, postIds: ids.map(String) };
}

export function localCalendarYmd(d = new Date()) {
    const x = new Date(d);
    const y = x.getFullYear();
    const m = String(x.getMonth() + 1).padStart(2, "0");
    const day = String(x.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

/** Blocked while a flagged post is under review (fake report). */
export async function getAuthorExamCountdownBlock(userId) {
    const uid = String(userId || "");
    if (!uid) return null;

    const user = await User.findById(uid).select("examCountdownUnderReviewPostId").lean();
    const flaggedId = user?.examCountdownUnderReviewPostId;
    if (!flaggedId) return null;

    const flagged = await Post.findOne({
        _id: flaggedId,
        author: uid,
        type: "exam_countdown",
        isDeleted: false,
        "examCountdownMeta.reviewStatus": "under_review",
    })
        .select("_id examCountdownMeta")
        .lean();

    if (!flagged) {
        await User.findByIdAndUpdate(uid, { $unset: { examCountdownUnderReviewPostId: 1 } });
        return null;
    }

    return {
        postId: String(flagged._id),
        examName: flagged.examCountdownMeta?.examName || "Exam",
    };
}

/** Soft-delete older countdowns — feed shows only the latest from this user. */
export async function supersedeAuthorExamCountdowns(userId, keepPostId = null) {
    const filter = {
        author: userId,
        type: "exam_countdown",
        isDeleted: false,
    };
    if (keepPostId) filter._id = { $ne: keepPostId };

    const old = await Post.find(filter).select("_id").lean();
    if (!old.length) return 0;

    const ids = old.map((p) => p._id);
    await Post.updateMany({ _id: { $in: ids } }, { isDeleted: true });

    const dec = old.length;
    if (dec > 0) {
        await User.findByIdAndUpdate(userId, { $inc: { postCount: -dec } }).catch(() => {});
    }
    return dec;
}

/** Enough reports → hide from feed + block author from posting another until resolved. */
export async function applyExamCountdownReportAction(postId, authorId) {
    const existing = await Post.findById(postId)
        .select("examCountdownMeta.reviewStatus isHidden")
        .lean();
    if (
        existing?.examCountdownMeta?.reviewStatus === "under_review" ||
        existing?.examCountdownMeta?.reviewStatus === "removed"
    ) {
        return;
    }

    await Post.findByIdAndUpdate(postId, {
        $set: {
            isHidden: true,
            "examCountdownMeta.reviewStatus": "under_review",
        },
    });

    await User.findByIdAndUpdate(authorId, {
        examCountdownUnderReviewPostId: postId,
    }).catch(() => {});
}

export async function clearExamCountdownReviewBlock(userId) {
    await User.findByIdAndUpdate(userId, {
        $unset: { examCountdownUnderReviewPostId: 1 },
    });
}

/** Resolve review — admin or auto after manual fix. */
export async function resolveExamCountdownReview(postId, { restore = false } = {}) {
    const post = await Post.findById(postId).select("author type examCountdownMeta").lean();
    if (!post || post.type !== "exam_countdown") return false;

    await Post.findByIdAndUpdate(postId, {
        $set: {
            "examCountdownMeta.reviewStatus": restore ? "active" : "removed",
            isHidden: restore ? false : true,
        },
    });

    await clearExamCountdownReviewBlock(post.author);
    return true;
}

export async function listExamCountdownsForDailyReminder(todayYmd) {
    const now = new Date();
    return Post.find({
        type: "exam_countdown",
        isDeleted: false,
        isHidden: false,
        expiresAt: { $gt: now },
        $or: [
            { "examCountdownMeta.reviewStatus": { $exists: false } },
            { "examCountdownMeta.reviewStatus": "active" },
        ],
        "examCountdownMeta.lastDailyReminderYmd": { $ne: todayYmd },
    })
        .select("_id author text examCountdownMeta expiresAt imageUrl r2MediaUrl targetExams")
        .populate("author", "name photoUrl")
        .limit(200)
        .lean();
}

export async function markDailyReminderSent(postId, todayYmd) {
    await Post.updateOne(
        { _id: postId },
        { $set: { "examCountdownMeta.lastDailyReminderYmd": todayYmd } },
    );
}

/** Admin: block users from reporting posts for N days (false report penalty). */
export async function banUsersFromReporting(userIds, banDays = 7, _reason = "") {
    const days = Math.min(365, Math.max(1, parseInt(String(banDays), 10) || 7));
    const until = new Date(Date.now() + days * 86400000);
    const ids = [...new Set((userIds || []).map(String).filter(Boolean))];
    if (!ids.length) return { until, count: 0 };

    await User.updateMany(
        { _id: { $in: ids } },
        { $set: { reportBanUntil: until }, $inc: { reportBanCount: 1 } },
    );

    return { until, count: ids.length, banDays: days };
}

export function getActiveReportBanUntil(userOrUntil) {
    const raw = userOrUntil?.reportBanUntil ?? userOrUntil;
    if (!raw) return null;
    const until = new Date(raw);
    if (Number.isNaN(until.getTime()) || until <= new Date()) return null;
    return until;
}
