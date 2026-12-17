import UserReport from "../models/UserReport.js";
import Post from "../models/Post.js";
import User from "../models/userModel.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import { publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { logAdminAction } from "../services/adminAuditLog.js";
import {
    resolveExamCountdownReview,
    banUsersFromReporting,
    clearExamCountdownReviewBlock,
} from "../services/examCountdownService.js";
import { hardDeletePostById } from "../services/postHardDeleteService.js";

async function enrichPostReportRows(posts) {
    if (!Array.isArray(posts) || !posts.length) return [];

    const reporterIds = new Set();
    for (const p of posts) {
        for (const r of p.reports || []) {
            const id = r?.user?._id || r?.user;
            if (id) reporterIds.add(String(id));
        }
    }

    const users = reporterIds.size
        ? await User.find({ _id: { $in: [...reporterIds] } })
              .select("name email userId photoUrl reportBanUntil reportBanCount")
              .lean()
        : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));

    return posts.map((p) => {
        const auth = p.author;
        const author =
            auth && typeof auth === "object" && auth._id
                ? { ...auth, photoUrl: publicUserPhotoUrl(auth.photoUrl) }
                : auth;
        return {
            ...p,
            author,
            reports: (p.reports || []).map((r) => {
                const uid = r?.user?._id || r?.user;
                const populated = uid ? byId.get(String(uid)) : null;
                return {
                    ...r,
                    user: populated
                        ? { ...populated, photoUrl: publicUserPhotoUrl(populated.photoUrl) }
                        : r.user,
                };
            }),
        };
    });
}

/**
 * GET /api/v1/admin/user-reports
 * Moderation reports (UserReport): who reported whom, content type, reason.
 */
export const listAdminUserReports = async (req, res) => {
    try {
        const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit), 10) || 50));
        const skip = Math.max(0, parseInt(String(req.query.skip), 10) || 0);

        const [reports, total] = await Promise.all([
            UserReport.find()
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate("reporterId", "name email userId photoUrl")
                .populate("reportedUserId", "name email userId photoUrl")
                .lean(),
            UserReport.countDocuments(),
        ]);

        return res.json({
            success: true,
            total,
            count: reports.length,
            reports,
        });
    } catch (err) {
        console.error("[admin] listAdminUserReports", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * GET /api/v1/admin/post-reports
 * Feed posts with at least one report — includes each reporter + reason.
 */
export const listAdminPostReports = async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 30));
        const skip = Math.max(0, parseInt(String(req.query.skip), 10) || 0);

        const filter = { reportCount: { $gt: 0 }, isDeleted: false };

        const [total, rows] = await Promise.all([
            Post.countDocuments(filter),
            Post.find(filter)
                .sort({ reportCount: -1, updatedAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate(populateMainUser("author", "name email userId photoUrl"))
                .select(
                    "text imageUrl type reportCount isHidden isDeleted reports createdAt updatedAt author bankId r2MediaUrl videoUrl examCountdownMeta expiresAt targetExams",
                )
                .lean(),
        ]);

        const posts = await enrichPostReportRows(rows);

        return res.json({
            success: true,
            total,
            count: posts.length,
            posts,
        });
    } catch (err) {
        console.error("[admin] listAdminPostReports", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * GET /api/v1/admin/exam-countdown-reviews
 * Exam countdown posts flagged fake — under admin review.
 */
export const listAdminExamCountdownReviews = async (req, res) => {
    try {
        const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit), 10) || 20));
        const skip = Math.max(0, parseInt(String(req.query.skip), 10) || 0);

        const filter = {
            type: "exam_countdown",
            isDeleted: false,
            "examCountdownMeta.reviewStatus": "under_review",
        };

        const [total, rows] = await Promise.all([
            Post.countDocuments(filter),
            Post.find(filter)
                .sort({ reportCount: -1, updatedAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate(populateMainUser("author", "name email userId photoUrl"))
                .select(
                    "text imageUrl r2MediaUrl type reportCount isHidden reports examCountdownMeta expiresAt targetExams createdAt updatedAt author",
                )
                .lean(),
        ]);

        const posts = await enrichPostReportRows(rows);

        return res.json({
            success: true,
            total,
            count: posts.length,
            posts,
        });
    } catch (err) {
        console.error("[admin] listAdminExamCountdownReviews", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * POST /api/v1/admin/exam-countdown/:postId/resolve
 * Body: { action: 'restore' | 'remove', falseReporterIds?: string[], banDays?: number }
 * restore = post was real, reporters were wrong → unhide + ban selected reporters
 * remove = post was fake → keep hidden, clear author block
 */
export const resolveAdminExamCountdownReview = async (req, res) => {
    try {
        const { postId } = req.params;
        const action = String(req.body?.action || "").trim();
        const falseReporterIds = Array.isArray(req.body?.falseReporterIds)
            ? req.body.falseReporterIds.map(String).filter(Boolean)
            : [];
        const banDays = req.body?.banDays;

        if (!["restore", "remove"].includes(action)) {
            return res.status(400).json({
                success: false,
                message: "action must be 'restore' or 'remove'.",
            });
        }

        const post = await Post.findById(postId)
            .select("type examCountdownMeta.reviewStatus author reportCount")
            .lean();
        if (!post || post.type !== "exam_countdown") {
            return res.status(404).json({ success: false, message: "Exam countdown post not found." });
        }

        const restore = action === "restore";
        if (!restore) {
            const del = await hardDeletePostById(postId, { decrementAuthor: true });
            if (del.deleted) {
                await clearExamCountdownReviewBlock(post.author);
            } else {
                const ok = await resolveExamCountdownReview(postId, { restore: false });
                if (!ok) {
                    return res.status(400).json({ success: false, message: "Could not remove post." });
                }
            }
        } else {
            const ok = await resolveExamCountdownReview(postId, { restore: true });
            if (!ok) {
                return res.status(400).json({ success: false, message: "Could not resolve review." });
            }
        }

        let banResult = { count: 0 };
        if (restore && falseReporterIds.length > 0) {
            banResult = await banUsersFromReporting(falseReporterIds, banDays);
        }

        logAdminAction(req, "EXAM_COUNTDOWN_RESOLVE", {
            postId,
            action,
            falseReporterIds,
            banDays: banResult.banDays,
            bannedReporters: banResult.count,
            reportCount: post.reportCount,
        });

        return res.json({
            success: true,
            action,
            message: restore
                ? `Post restored. ${banResult.count} reporter(s) banned from reporting for ${banResult.banDays || banDays || 7} day(s).`
                : "Fake exam alert removed. Author can post again after review cleared.",
            bannedReporters: banResult.count,
            reportBanUntil: banResult.until?.toISOString?.() || undefined,
        });
    } catch (err) {
        console.error("[admin] resolveAdminExamCountdownReview", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * GET /api/v1/admin/user-blocks
 * All block edges: blocker → blocked (from User.blockedUsers).
 */
export const listAdminBlocks = async (req, res) => {
    try {
        const users = await User.find({ blockedUsers: { $exists: true, $ne: [] } })
            .select("name email userId photoUrl blockedUsers")
            .populate("blockedUsers", "name email userId photoUrl")
            .lean();

        const blocks = [];
        for (const u of users) {
            for (const b of u.blockedUsers || []) {
                if (!b) continue;
                const blockedId = b._id ?? b;
                blocks.push({
                    blockerId: u._id,
                    blocker: {
                        name: u.name,
                        email: u.email,
                        userId: u.userId,
                        photoUrl: u.photoUrl,
                    },
                    blockedId,
                    blocked:
                        typeof b === "object" && b !== null
                            ? {
                                  name: b.name,
                                  email: b.email,
                                  userId: b.userId,
                                  photoUrl: b.photoUrl,
                              }
                            : null,
                });
            }
        }

        blocks.sort((a, b) =>
            String(a.blocker?.name || "").localeCompare(String(b.blocker?.name || ""), "en", {
                sensitivity: "base",
            })
        );

        return res.json({
            success: true,
            count: blocks.length,
            blocks,
        });
    } catch (err) {
        console.error("[admin] listAdminBlocks", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};
