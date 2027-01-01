import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
    getStudyJourneyDashboard,
    postStudyJourneyMcq,
    putStudyJourneyPrefs,
    getStudyJourneyLeague,
    getStudyJourneyFriends,
    postStudyJourneyDuel,
    postStudyJourneyDuelRespond,
    getStudyJourneyDuels,
    postStudyJourneyLoot,
    postStudyJourneySpin,
    postStudyJourneyExamBoost,
    postStudyJourneyRescue,
    postStudyJourneyRefreshBand,
    getStudyJourneyPublicConfig,
    getStudyJourneySharePreview,
    postStudyJourneyShareFeed,
    postStudyJourneyShareWhatsApp,
    getStudyJourneyPublicShare,
    getStudyJourneyGhost,
    getStudyJourneySprint,
    postStudyJourneySprintClaim,
    getStudyJourneySquad,
    postStudyJourneySquad,
    postStudyJourneySquadMatch,
    postStudyJourneySquadLeave,
    getStudyJourneyTimetable,
    getStudyJourneyTimetableHub,
    putStudyJourneyTimetable,
    postStudyJourneyPersonalGroup,
} from "../controllers/studyJourneyController.js";
import {
    getFocusGuardPublicConfig,
    getFocusGuardDashboardHandler,
    postFocusGuardConsent,
    postFocusGuardRevoke,
    postFocusGuardSync,
} from "../controllers/focusGuardController.js";
import {
    getPracticeAccessHandler,
    postPracticeAdUnlockHandler,
    postPracticeStartHandler,
    postPracticeSave,
    getPracticeSummaryHandler,
    getPracticeDetailHandler,
} from "../controllers/practiceArchiveController.js";

const router = express.Router();

router.get("/config", getStudyJourneyPublicConfig);
router.get("/focus-guard/config", getFocusGuardPublicConfig);
router.get("/focus-guard/dashboard", protect, getFocusGuardDashboardHandler);
router.post("/focus-guard/consent", protect, postFocusGuardConsent);
router.post("/focus-guard/revoke", protect, postFocusGuardRevoke);
router.post("/focus-guard/sync", protect, postFocusGuardSync);
router.get("/dashboard", protect, getStudyJourneyDashboard);
router.post("/mcq", protect, postStudyJourneyMcq);
router.put("/prefs", protect, putStudyJourneyPrefs);
router.get("/league", protect, getStudyJourneyLeague);
router.get("/friends", protect, getStudyJourneyFriends);
router.get("/duels", protect, getStudyJourneyDuels);
router.post("/duels", protect, postStudyJourneyDuel);
router.post("/duels/:duelId/respond", protect, postStudyJourneyDuelRespond);
router.post("/rewards/loot", protect, postStudyJourneyLoot);
router.post("/rewards/spin", protect, postStudyJourneySpin);
router.post("/rewards/exam-boost", protect, postStudyJourneyExamBoost);
router.post("/rescue", protect, postStudyJourneyRescue);
router.post("/refresh-band", protect, postStudyJourneyRefreshBand);
router.get("/share/preview", protect, getStudyJourneySharePreview);
router.post("/share/feed", protect, postStudyJourneyShareFeed);
router.post("/share/whatsapp", protect, postStudyJourneyShareWhatsApp);
router.get("/public/:shareToken", getStudyJourneyPublicShare);
router.get("/ghost", protect, getStudyJourneyGhost);
router.get("/sprint", protect, getStudyJourneySprint);
router.post("/sprint/claim", protect, postStudyJourneySprintClaim);
router.get("/squad", protect, getStudyJourneySquad);
router.post("/squad", protect, postStudyJourneySquad);
router.post("/squad/match", protect, postStudyJourneySquadMatch);
router.post("/squad/leave", protect, postStudyJourneySquadLeave);
router.get("/timetable", protect, getStudyJourneyTimetable);
router.get("/timetable/hub", protect, getStudyJourneyTimetableHub);
router.put("/timetable", protect, putStudyJourneyTimetable);
router.post("/timetable/personal-group", protect, postStudyJourneyPersonalGroup);
router.get("/practice/access", protect, getPracticeAccessHandler);
router.post("/practice/ad-unlock", protect, postPracticeAdUnlockHandler);
router.post("/practice/start", protect, postPracticeStartHandler);
router.post("/practice/save", protect, postPracticeSave);
router.get("/practice/summary", protect, getPracticeSummaryHandler);
router.get("/practice/:sessionId", protect, getPracticeDetailHandler);

export default router;
