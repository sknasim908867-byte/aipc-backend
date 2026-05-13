import UserReport from "../models/UserReport.js";
import Post from "../models/Post.js";
import User from "../models/userModel.js";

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

        const [total, posts] = await Promise.all([
            Post.countDocuments({ reportCount: { $gt: 0 } }),
            Post.find({ reportCount: { $gt: 0 } })
                .sort({ reportCount: -1, updatedAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate("author", "name email userId photoUrl")
                .populate("reports.user", "name email userId photoUrl")
                .select(
                    "text imageUrl type reportCount isHidden isDeleted reports createdAt updatedAt author bankId r2MediaUrl videoUrl"
                )
                .lean(),
        ]);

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
