import {
    savePracticeSessionArchive,
    getPracticeSummary,
    getPracticeSessionDetail,
} from "../services/studyJourney/practiceArchiveService.js";
import {
    getPracticeAccess,
    startPracticeSessionGate,
    grantPracticeAdUnlock,
} from "../services/studyJourney/practiceAccessService.js";

function uid(req) {
    return req.user?.id ?? req.user?._id;
}

/** GET /api/v1/study-journey/practice/access */
export async function getPracticeAccessHandler(req, res) {
    try {
        const data = await getPracticeAccess(uid(req));
        return res.status(200).json({ success: true, data });
    } catch (e) {
        console.error("[practiceAccess] get:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not load practice access." });
    }
}

/** POST /api/v1/study-journey/practice/ad-unlock */
export async function postPracticeAdUnlockHandler(req, res) {
    try {
        const data = await grantPracticeAdUnlock(uid(req));
        return res.status(200).json({ success: true, data });
    } catch (e) {
        const status = e?.statusCode || 500;
        return res.status(status).json({
            success: false,
            code: e?.code || null,
            message: status < 500 ? e.message : "Could not unlock via ad right now.",
        });
    }
}

/** POST /api/v1/study-journey/practice/start */
export async function postPracticeStartHandler(req, res) {
    try {
        const data = await startPracticeSessionGate(uid(req), req.body || {});
        return res.status(200).json({ success: true, data });
    } catch (e) {
        const status = e?.statusCode || 500;
        return res.status(status).json({
            success: false,
            code: e?.code || null,
            message: status < 500 ? e.message : "Could not start session right now.",
            details: e?.details || null,
        });
    }
}

/** POST /api/v1/study-journey/practice/save */
export async function postPracticeSave(req, res) {
    try {
        const result = await savePracticeSessionArchive(uid(req), req.body || {});
        return res.status(200).json({
            success: true,
            message: "Saved to Practice History (kept for 1 year).",
            data: result,
        });
    } catch (e) {
        const status = e?.statusCode || 500;
        console.error("[practiceArchive] save:", e?.message || e);
        return res.status(status).json({
            success: false,
            message: status < 500 ? e.message : "Could not save practice session right now.",
        });
    }
}

/** GET /api/v1/study-journey/practice/summary */
export async function getPracticeSummaryHandler(req, res) {
    try {
        const data = await getPracticeSummary(uid(req));
        return res.status(200).json({ success: true, data });
    } catch (e) {
        console.error("[practiceArchive] summary:", e?.message || e);
        return res.status(500).json({ success: false, message: "Failed to load practice summary." });
    }
}

/** GET /api/v1/study-journey/practice/:sessionId */
export async function getPracticeDetailHandler(req, res) {
    try {
        const data = await getPracticeSessionDetail(uid(req), req.params.sessionId);
        return res.status(200).json({ success: true, data });
    } catch (e) {
        const status = e?.statusCode || 500;
        return res.status(status).json({
            success: false,
            message: status < 500 ? e.message : "Failed to load saved session.",
        });
    }
}
