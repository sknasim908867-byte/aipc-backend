import StudyJourneyEvent from "../models/StudyJourneyEvent.js";
import StudyDailyLog from "../models/StudyDailyLog.js";
import StudyDuel from "../models/StudyDuel.js";
import StudySquadBattle from "../models/StudySquadBattle.js";
import StudyJourneyProfile from "../models/StudyJourneyProfile.js";
import User from "../models/userModel.js";
import {
    getStudyJourneyConfig,
    updateStudyJourneyConfig,
    logStudyJourneyEvent,
} from "../services/studyJourney/studyJourneyConfigService.js";

function ok(res, data, message = "OK") {
    return res.json({ success: true, message, data });
}

function fail(res, status, message) {
    return res.status(status).json({ success: false, message });
}

export async function adminGetStudyJourneyConfig(req, res) {
    try {
        const config = await getStudyJourneyConfig(true);
        return ok(res, config);
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminPutStudyJourneyConfig(req, res) {
    try {
        const config = await updateStudyJourneyConfig(req.body || {}, req.user.id);
        return ok(res, config, "Study Journey config saved.");
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminGetStudyJourneyStats(req, res) {
    try {
        const since90 = new Date(Date.now() - 90 * 86400000);
        const [
            totalProfiles,
            bandCounts,
            eventsToday,
            activeDuels,
            activeSquadBattles,
            logsToday,
        ] = await Promise.all([
            StudyJourneyProfile.countDocuments(),
            StudyJourneyProfile.aggregate([
                { $group: { _id: "$skillBand", count: { $sum: 1 } } },
            ]),
            StudyJourneyEvent.countDocuments({
                createdAt: { $gte: new Date(Date.now() - 86400000) },
            }),
            StudyDuel.countDocuments({ status: { $in: ["pending", "active"] } }),
            StudySquadBattle.countDocuments({ status: "active" }),
            StudyDailyLog.countDocuments({ dateKey: new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10) }),
        ]);

        const eventsByType = await StudyJourneyEvent.aggregate([
            { $match: { createdAt: { $gte: since90 } } },
            { $group: { _id: "$eventType", count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 20 },
        ]);

        return ok(res, {
            totalProfiles,
            bandCounts,
            eventsToday,
            activeDuels,
            activeSquadBattles,
            logsToday,
            eventsByType,
            dataRetentionDays: 90,
        });
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminGetStudyJourneyEvents(req, res) {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, parseInt(req.query.limit, 10) || 30);
        const skip = (page - 1) * limit;
        const filter = {};
        if (req.query.eventType) filter.eventType = req.query.eventType;
        if (req.query.userId) filter.userId = req.query.userId;

        const [rows, total] = await Promise.all([
            StudyJourneyEvent.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StudyJourneyEvent.countDocuments(filter),
        ]);

        return ok(res, { rows, total, page, limit });
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminGetStudyJourneyUsers(req, res) {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(50, parseInt(req.query.limit, 10) || 20);
        const skip = (page - 1) * limit;
        const filter = {};
        if (req.query.band) filter.skillBand = req.query.band;
        if (req.query.exam) filter.primaryExamSlug = req.query.exam;

        const profiles = await StudyJourneyProfile.find(filter)
            .sort({ updatedAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean();

        const userIds = profiles.map((p) => p.userId);
        const users = await User.find({ _id: { $in: userIds } })
            .select("name userId targetExams photoUrl")
            .lean();
        const uMap = new Map(users.map((u) => [String(u._id), u]));

        const rows = profiles.map((p) => ({
            ...p,
            user: uMap.get(String(p.userId)) || null,
        }));

        const total = await StudyJourneyProfile.countDocuments(filter);
        return ok(res, { rows, total, page, limit });
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminResetUserStudyJourney(req, res) {
    try {
        const { userId } = req.params;
        await Promise.all([
            StudyJourneyProfile.deleteOne({ userId }),
            StudyDailyLog.deleteMany({ userId }),
            StudyDuel.deleteMany({
                $or: [{ challengerId: userId }, { opponentId: userId }],
            }),
        ]);
        await logStudyJourneyEvent(req.user.id, "admin_user_reset", {
            payload: { targetUserId: userId },
        });
        return ok(res, { userId }, "User Study Journey data reset.");
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminPurgeOldStudyJourneyData(req, res) {
    try {
        const cutoff = new Date(Date.now() - 90 * 86400000);
        const [logs, duels, events] = await Promise.all([
            StudyDailyLog.deleteMany({ createdAt: { $lt: cutoff } }),
            StudyDuel.deleteMany({ createdAt: { $lt: cutoff } }),
            StudyJourneyEvent.deleteMany({ createdAt: { $lt: cutoff } }),
        ]);
        await logStudyJourneyEvent(req.user.id, "admin_manual_purge", {
            payload: {
                logs: logs.deletedCount,
                duels: duels.deletedCount,
                events: events.deletedCount,
            },
        });
        return ok(res, {
            logsDeleted: logs.deletedCount,
            duelsDeleted: duels.deletedCount,
            eventsDeleted: events.deletedCount,
        }, "Purge complete.");
    } catch (e) {
        return fail(res, 500, e.message);
    }
}
