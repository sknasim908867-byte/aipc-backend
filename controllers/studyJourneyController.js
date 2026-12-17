import {
    getDashboard,
    recordMcqActivity,
    updatePrefs,
    getLeagueBoard,
    getFriendsActivity,
    refreshSkillBand,
} from "../services/studyJourney/studyJourneyService.js";
import {
    claimLootBox,
    claimSpinReward,
    claimExamBoostReward,
    rescueStreak,
} from "../services/studyJourney/studyJourneyRewardService.js";
import {
    createDuel,
    respondDuel,
    getMyDuels,
    creditDuelProgress,
} from "../services/studyJourney/studyJourneyDuelService.js";
import { getStudyJourneyConfig } from "../services/studyJourney/studyJourneyConfigService.js";
import {
    getTodaySharePreview,
    shareProgressToFeed,
    markWhatsAppShared,
    getPublicShareByToken,
} from "../services/studyJourney/studyJourneyShareService.js";
import { getGhostRival } from "../services/studyJourney/studyJourneyGhostService.js";
import { getHourlySprint, tryAwardHourlySprintLeader } from "../services/studyJourney/studyJourneySprintService.js";
import {
    getMySquad,
    createSquad,
    startSquadMatchmaking,
    leaveSquad,
} from "../services/studyJourney/studyJourneySquadService.js";
import {
    getTimetable,
    saveTimetable,
    applyTimetableToDailyGoal,
} from "../services/studyJourney/studyJourneyTimetableService.js";
import {
    getTimetableHub,
    saveTimetableWithPricing,
    createPersonalStudyGroup,
} from "../services/studyJourney/studyJourneyTimetableHubService.js";
import {
    getCachedStudyJourneyDashboard,
    setCachedStudyJourneyDashboard,
    invalidateStudyJourneyDashboard,
} from "../services/dashboardResponseCache.js";

function resolveUserId(req) {
    return String(req.user?.id ?? req.user?._id ?? "");
}

function bustStudyJourneyDashboard(req) {
    const uid = resolveUserId(req);
    if (uid) invalidateStudyJourneyDashboard(uid).catch(() => {});
}

function ok(res, data, message = "OK") {
    return res.json({ success: true, message, data });
}

function fail(res, status, message) {
    return res.status(status).json({ success: false, message });
}

export async function getStudyJourneyDashboard(req, res) {
    try {
        const userId = resolveUserId(req);
        const cached = await getCachedStudyJourneyDashboard(userId);
        if (cached) {
            return ok(res, cached);
        }
        const data = await getDashboard(userId);
        await setCachedStudyJourneyDashboard(userId, data);
        return ok(res, data);
    } catch (e) {
        console.error("[StudyJourney] dashboard:", e);
        return fail(res, 500, "Failed to load Study Journey.");
    }
}

export async function postStudyJourneyMcq(req, res) {
    try {
        const config = await getStudyJourneyConfig();
        if (!config.enabled) return fail(res, 403, "Study Journey disabled.");

        const { correct = 0, wrong = 0, minutes = 0 } = req.body || {};
        const result = await recordMcqActivity(req.user.id, { correct, wrong, minutes });
        await creditDuelProgress(req.user.id, (Number(correct) || 0) + (Number(wrong) || 0));
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Progress saved.");
    } catch (e) {
        console.error("[StudyJourney] mcq:", e);
        return fail(res, 500, "Failed to log MCQ.");
    }
}

export async function putStudyJourneyPrefs(req, res) {
    try {
        const profile = await updatePrefs(req.user.id, req.body || {});
        bustStudyJourneyDashboard(req);
        return ok(res, profile, "Preferences updated.");
    } catch (e) {
        return fail(res, 500, "Failed to update preferences.");
    }
}

export async function getStudyJourneyLeague(req, res) {
    try {
        const data = await getLeagueBoard(req.user.id, 25);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Failed to load league.");
    }
}

export async function getStudyJourneyFriends(req, res) {
    try {
        const data = await getFriendsActivity(req.user.id);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Failed to load friends activity.");
    }
}

export async function postStudyJourneyDuel(req, res) {
    try {
        const { opponentId, targetMcq, message } = req.body || {};
        if (!opponentId) return fail(res, 400, "opponentId required.");
        const result = await createDuel(req.user.id, opponentId, { targetMcq, message });
        if (result.error) {
            if (result.duel) {
                bustStudyJourneyDashboard(req);
                return ok(res, { duel: result.duel, alreadyExists: true }, result.error);
            }
            return fail(res, 400, result.error);
        }
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Duel created.");
    } catch (e) {
        return fail(res, 500, "Failed to create duel.");
    }
}

export async function postStudyJourneyDuelRespond(req, res) {
    try {
        const { accept } = req.body || {};
        const result = await respondDuel(req.user.id, req.params.duelId, !!accept);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, accept ? "Duel accepted." : "Duel declined.");
    } catch (e) {
        return fail(res, 500, "Failed to respond to duel.");
    }
}

export async function getStudyJourneyDuels(req, res) {
    try {
        const data = await getMyDuels(req.user.id);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Failed to load duels.");
    }
}

export async function postStudyJourneyLoot(req, res) {
    try {
        const result = await claimLootBox(req.user.id);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Loot claimed!");
    } catch (e) {
        return fail(res, 500, "Loot claim failed.");
    }
}

export async function postStudyJourneySpin(req, res) {
    try {
        const { watchedAd } = req.body || {};
        const result = await claimSpinReward(req.user.id, !!watchedAd);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Spin reward claimed!");
    } catch (e) {
        return fail(res, 500, "Spin failed.");
    }
}

export async function postStudyJourneyExamBoost(req, res) {
    try {
        const { watchedAd } = req.body || {};
        const result = await claimExamBoostReward(req.user.id, !!watchedAd);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Exam boost applied!");
    } catch (e) {
        return fail(res, 500, "Exam boost failed.");
    }
}

export async function postStudyJourneyRescue(req, res) {
    try {
        const result = await rescueStreak(req.user.id);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Rescue complete!");
    } catch (e) {
        return fail(res, 500, "Rescue failed.");
    }
}

export async function postStudyJourneyRefreshBand(req, res) {
    try {
        const data = await refreshSkillBand(req.user.id);
        bustStudyJourneyDashboard(req);
        return ok(res, data, "Band refreshed.");
    } catch (e) {
        return fail(res, 500, "Band refresh failed.");
    }
}

export async function getStudyJourneyPublicConfig(req, res) {
    try {
        const config = await getStudyJourneyConfig();
        return ok(res, {
            enabled: config.enabled,
            maintenanceMessage: config.maintenanceMessage,
            features: config.features,
            ads: config.ads,
            dataRetentionDays: config.dataRetentionDays,
        });
    } catch (e) {
        return fail(res, 500, "Config unavailable.");
    }
}

export async function getStudyJourneySharePreview(req, res) {
    try {
        const data = await getTodaySharePreview(req.user.id);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Share preview failed.");
    }
}

export async function postStudyJourneyShareFeed(req, res) {
    try {
        const result = await shareProgressToFeed(req.user.id, req.body || {});
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, result.alreadyShared ? "Already shared." : "Shared to feed!");
    } catch (e) {
        return fail(res, 500, "Feed share failed.");
    }
}

export async function postStudyJourneyShareWhatsApp(req, res) {
    try {
        const preview = await getTodaySharePreview(req.user.id);
        if (!preview.ready) return fail(res, 400, "Not ready to share yet.");
        await markWhatsAppShared(req.user.id);
        bustStudyJourneyDashboard(req);
        return ok(res, {
            whatsappUrl: preview.whatsappUrl,
            whatsappText: preview.whatsappText,
            shareUrl: preview.shareUrl,
        });
    } catch (e) {
        return fail(res, 500, "WhatsApp share failed.");
    }
}

export async function getStudyJourneyPublicShare(req, res) {
    try {
        const data = await getPublicShareByToken(req.params.shareToken);
        if (!data) return fail(res, 404, "Share link expired or not found.");
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Public share failed.");
    }
}

export async function getStudyJourneyGhost(req, res) {
    try {
        const data = await getGhostRival(req.user.id);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Ghost rival failed.");
    }
}

export async function getStudyJourneySprint(req, res) {
    try {
        const data = await getHourlySprint(req.user.id, 15);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Hourly sprint failed.");
    }
}

export async function postStudyJourneySprintClaim(req, res) {
    try {
        const result = await tryAwardHourlySprintLeader(req.user.id);
        if (!result) return fail(res, 400, "Not eligible for sprint bonus (need #1 + goal met).");
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Sprint bonus claimed!");
    } catch (e) {
        return fail(res, 500, "Sprint claim failed.");
    }
}

export async function getStudyJourneySquad(req, res) {
    try {
        const data = await getMySquad(req.user.id);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Squad load failed.");
    }
}

export async function postStudyJourneySquad(req, res) {
    try {
        const { name, memberIds } = req.body || {};
        const result = await createSquad(req.user.id, { name, memberIds });
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Squad created.");
    } catch (e) {
        return fail(res, 500, "Squad create failed.");
    }
}

export async function postStudyJourneySquadMatch(req, res) {
    try {
        const result = await startSquadMatchmaking(req.user.id);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, result.searching ? "Searching for rival squad…" : "Battle started!");
    } catch (e) {
        return fail(res, 500, "Matchmaking failed.");
    }
}

export async function postStudyJourneySquadLeave(req, res) {
    try {
        const result = await leaveSquad(req.user.id);
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Left squad.");
    } catch (e) {
        return fail(res, 500, "Leave squad failed.");
    }
}

export async function getStudyJourneyTimetableHub(req, res) {
    try {
        const data = await getTimetableHub(req.user.id);
        return ok(res, data);
    } catch (e) {
        console.error("[StudyJourney] timetable hub:", e);
        return fail(res, 500, "Timetable hub load failed.");
    }
}

export async function postStudyJourneyPersonalGroup(req, res) {
    try {
        const { name, memberIds } = req.body || {};
        const result = await createPersonalStudyGroup(req.user.id, { name, memberIds });
        if (result.error) return fail(res, 400, result.error);
        bustStudyJourneyDashboard(req);
        return ok(res, result, "Study group created.");
    } catch (e) {
        console.error("[StudyJourney] personal group:", e);
        return fail(res, 500, "Could not create study group.");
    }
}

export async function getStudyJourneyTimetable(req, res) {
    try {
        const data = await getTimetable(req.user.id);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, "Timetable load failed.");
    }
}

export async function putStudyJourneyTimetable(req, res) {
    try {
        const result = await saveTimetableWithPricing(req.user.id, req.body || {});
        if (result.error) {
            return res.status(400).json({
                success: false,
                message: result.error,
                needsSilver: result.needsSilver,
                silverBalance: result.silverBalance,
            });
        }
        if (req.body?.applyDailyGoal) {
            await applyTimetableToDailyGoal(req.user.id);
        }
        const msg = result.chargedSilver
            ? `Timetable saved (${result.chargedSilver} Silver used).`
            : "Timetable saved.";
        bustStudyJourneyDashboard(req);
        return ok(res, result, msg);
    } catch (e) {
        return fail(res, 500, "Timetable save failed.");
    }
}
