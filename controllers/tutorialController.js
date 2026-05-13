import Tutorial from "../models/Tutorial.js";
import AppSettings from "../models/AppSettings.js";
import { extractYoutubeVideoId } from "../utils/extractYoutubeVideoId.js";
import { invalidate } from "../middleware/superCache.js";

const bustTutorialsCache = () => invalidate("/tutorials");

const serialize = (doc) => (doc && typeof doc.toJSON === "function" ? doc.toJSON() : doc);

const DEFAULT_AUTO_SWIPE_SEC = 8;
const MAX_AUTO_SWIPE_SEC = 300;
const BULK_MAX = 50;

async function readAutoSwipeIntervalSec() {
    const s = await AppSettings.findOne().select("tutorialAutoSwipeIntervalSec").lean();
    const n = Number(s?.tutorialAutoSwipeIntervalSec);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_AUTO_SWIPE_SEC;
    return Math.min(Math.round(n), MAX_AUTO_SWIPE_SEC);
}

/**
 * GET /api/v1/tutorials — public: active tutorials for the app.
 */
export const listPublicTutorials = async (_req, res) => {
    try {
        const [rows, autoSwipeIntervalSec] = await Promise.all([
            Tutorial.find({ isActive: true }).sort({ createdAt: -1 }).lean(),
            readAutoSwipeIntervalSec(),
        ]);
        const tutorials = rows.map((r) => ({
            id: String(r._id),
            title: r.title,
            youtubeUrl: r.youtubeUrl,
            videoId: r.videoId,
            isActive: r.isActive,
        }));
        res.json({ success: true, tutorials, autoSwipeIntervalSec });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Failed to load tutorials" });
    }
};

/**
 * GET /admin/tutorials — all rows (admin panel).
 */
export const listAdminTutorials = async (_req, res) => {
    try {
        const [rows, autoSwipeIntervalSec] = await Promise.all([
            Tutorial.find({}).sort({ createdAt: -1 }).lean(),
            readAutoSwipeIntervalSec(),
        ]);
        const tutorials = rows.map((r) => ({
            id: String(r._id),
            title: r.title,
            youtubeUrl: r.youtubeUrl,
            videoId: r.videoId,
            isActive: r.isActive,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
        }));
        res.json({
            success: true,
            tutorials,
            settings: { autoSwipeIntervalSec },
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Failed to load tutorials" });
    }
};

/**
 * POST /admin/tutorials — create (videoId derived from youtubeUrl if missing).
 * Body: { title, youtubeUrl, isActive? }
 */
export const createTutorial = async (req, res) => {
    try {
        const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
        const youtubeUrl = typeof req.body?.youtubeUrl === "string" ? req.body.youtubeUrl.trim() : "";
        if (!title || !youtubeUrl) {
            return res.status(400).json({ success: false, message: "title and youtubeUrl are required" });
        }

        let videoId = typeof req.body?.videoId === "string" ? req.body.videoId.trim() : "";
        if (!videoId) videoId = extractYoutubeVideoId(youtubeUrl) || "";
        if (!videoId) {
            return res.status(400).json({ success: false, message: "Could not parse YouTube video ID from link" });
        }

        const isActive = req.body?.isActive === false ? false : true;

        const doc = await Tutorial.create({
            title,
            youtubeUrl,
            videoId,
            isActive,
        });
        await bustTutorialsCache();
        res.status(201).json({ success: true, tutorial: serialize(doc) });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Failed to save tutorial" });
    }
};

/**
 * PUT /admin/tutorials/settings — body: { autoSwipeIntervalSec: number } (0–300, 0 = no auto-advance).
 */
export const updateTutorialCarouselSettings = async (req, res) => {
    try {
        const raw = req.body?.autoSwipeIntervalSec;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > MAX_AUTO_SWIPE_SEC) {
            return res.status(400).json({
                success: false,
                message: `autoSwipeIntervalSec must be between 0 and ${MAX_AUTO_SWIPE_SEC} (0 = manual only)`,
            });
        }
        const rounded = Math.round(n);
        let doc = await AppSettings.findOne();
        if (!doc) {
            doc = await AppSettings.create({ tutorialAutoSwipeIntervalSec: rounded });
        } else {
            doc.tutorialAutoSwipeIntervalSec = rounded;
            await doc.save();
        }
        await bustTutorialsCache();
        res.json({ success: true, settings: { autoSwipeIntervalSec: rounded } });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Failed to save settings" });
    }
};

/**
 * DELETE /admin/tutorials/:id — permanently remove a tutorial.
 */
export const deleteTutorial = async (req, res) => {
    try {
        const { id } = req.params;
        const doc = await Tutorial.findByIdAndDelete(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Tutorial not found" });
        }
        await bustTutorialsCache();
        res.json({ success: true, message: "Tutorial deleted" });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Failed to delete tutorial" });
    }
};

/**
 * PATCH /admin/tutorials/:id — toggle isActive or update title/youtubeUrl.
 * Body: { isActive?, title?, youtubeUrl? }
 */
export const updateTutorial = async (req, res) => {
    try {
        const { id } = req.params;
        const doc = await Tutorial.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Tutorial not found" });
        }

        if (typeof req.body?.isActive === "boolean") {
            doc.isActive = req.body.isActive;
        }
        if (typeof req.body?.title === "string" && req.body.title.trim()) {
            doc.title = req.body.title.trim().slice(0, 200);
        }
        if (typeof req.body?.youtubeUrl === "string" && req.body.youtubeUrl.trim()) {
            const url = req.body.youtubeUrl.trim();
            const vid = extractYoutubeVideoId(url);
            if (!vid) {
                return res.status(400).json({ success: false, message: "Could not parse YouTube video ID from link" });
            }
            doc.youtubeUrl = url.slice(0, 500);
            doc.videoId = vid;
        }

        await doc.save();
        await bustTutorialsCache();
        res.json({ success: true, tutorial: serialize(doc) });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Failed to update tutorial" });
    }
};

/**
 * POST /admin/tutorials/bulk — body: { entries: [{ title, youtubeUrl }, ...] } max 50.
 */
export const createTutorialsBulk = async (req, res) => {
    try {
        const entries = req.body?.entries;
        if (!Array.isArray(entries) || entries.length === 0) {
            return res.status(400).json({ success: false, message: "entries must be a non-empty array" });
        }
        if (entries.length > BULK_MAX) {
            return res.status(400).json({ success: false, message: `At most ${BULK_MAX} tutorials per batch` });
        }

        const created = [];
        const errors = [];

        for (let i = 0; i < entries.length; i++) {
            const title = typeof entries[i]?.title === "string" ? entries[i].title.trim() : "";
            const youtubeUrl = typeof entries[i]?.youtubeUrl === "string" ? entries[i].youtubeUrl.trim() : "";
            if (!title || !youtubeUrl) {
                errors.push({ index: i, message: "title and youtubeUrl required" });
                continue;
            }
            const videoId = extractYoutubeVideoId(youtubeUrl) || "";
            if (!videoId) {
                errors.push({ index: i, message: "Could not parse YouTube video ID" });
                continue;
            }
            try {
                const doc = await Tutorial.create({
                    title: title.length > 200 ? title.slice(0, 200) : title,
                    youtubeUrl: youtubeUrl.length > 500 ? youtubeUrl.slice(0, 500) : youtubeUrl,
                    videoId,
                    isActive: true,
                });
                created.push(serialize(doc));
            } catch (err) {
                errors.push({ index: i, message: err.message || "save failed" });
            }
        }

        if (created.length > 0) await bustTutorialsCache();
        res.status(201).json({ success: true, created, errors });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message || "Bulk create failed" });
    }
};
