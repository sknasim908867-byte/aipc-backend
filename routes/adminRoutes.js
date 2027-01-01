/**
 * ======================================================================================
 * 👑 Admin Routes — /api/v1/admin/*
 * ======================================================================================
 * God-mode routes (below): protect + isAdmin only (admin | superadmin). Proxied live calls
 * use ADMIN_SECRET → aipc-live-server X-Admin-Key.
 *
 * All other routes: protect + adminPanel (admin | superadmin | subadmin).
 * Subadmins need requireAdminPermission(...) per area; staff CRUD is requireStaffManager.
 * ======================================================================================
 */

import express from 'express';
import multer from 'multer';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import {
    protect,
    adminPanel,
    isAdmin,
    requireAdminPermission,
    requireStaffManager,
} from '../middleware/authMiddleware.js';
import {
    getDashboard,
    getDashboardAnalytics,
    getNewUsersToday,
    postPushToNewUsersToday,
    getUsers,
    getUserDetail,
    updateUser,
    banUser,
    unbanUser,
    resetUserPassword,
    setUserVerified,
    editWallet,
    getUserActivity,
    getUserResults,
    getUserAudit,
    getStudentAudit,
    getUserPsychProfile,
    deleteUserActivity,
    deleteUserAdmin,
    blockUserDevice,
    unblockUserDevice,
    getOnline,
    getUsersGeoMap,
    getQuestionBanks,
    deleteQuestionBank,
    togglePublishBank,
    getQuestionBankQuestions,
    getResultStats,
    getResults,
    getGlobalActivity,
    getSecurityAlerts,
    getServerHealth,
    getAdminApiSpeedBench,
    getAdminServerLogs,
    postAdminWalletAdjust,
    getAdminKbcBanks,
    postAdminKbcBanks,
    postAdminKbcClearProgress,
} from '../controllers/adminController.js';
import { deleteSingleQuestion } from '../controllers/bankController.js';
import { updateAdSettings, getAdSettingsForAdmin, uploadAdPromoMedia } from '../controllers/adController.js';
import {
    proxyGetAgoraSettings,
    proxyPutAgoraSettings,
    proxyGetAgoraUsage24h,
    proxyLiveServerHealth,
    proxyGetLiveRooms,
    proxyPostModerateRoom,
    proxyGetLiveAppPublicSettings,
    proxyPutLiveAppPublicSettings,
} from '../controllers/agoraLiveProxyController.js';
import { getAiUsageSummary, getIapSummary } from '../controllers/adminAnalyticsController.js';
import { getAiMcqUsageSummary } from '../controllers/aiMcqAdminController.js';
import {
    getAiActivitySummary,
    getAiActivityUsers,
    getAiActivityUserDetail,
} from '../controllers/adminAiActivityController.js';
import {
    uploadZipMiddleware,
    uploadAsset,
    listAssets,
    deleteAsset,
} from '../controllers/assetController.js';
import { publishCreatorContent } from '../controllers/adminPublishController.js';
import {
    getAiEngine,
    reorderAiEngine,
    patchAiEngineProvider,
    getAiHealth,
    getAiKeys,
    putAiKeys,
    getAiTokenStatsHandler,
    resetAiTokenStatsHandler,
} from '../controllers/adminAiController.js';
import {
    postAdminPyqBulkImport,
    postAdminPyqBackfillEmbeddings,
} from '../controllers/adminPyqController.js';
import { listAdminQuestionReports, patchAdminQuestionReport } from '../controllers/reportController.js';
import {
    listAdminUserReports,
    listAdminPostReports,
    listAdminBlocks,
    listAdminExamCountdownReviews,
    resolveAdminExamCountdownReview,
} from '../controllers/adminModerationController.js';
import { listSupportTickets, patchSupportTicket } from '../controllers/adminSupportTicketController.js';
import {
    listStaff,
    createStaff,
    updateStaff,
    getAdminAuditLog,
    deleteAdminAuditLogEntry,
} from '../controllers/adminStaffController.js';
import {
    getAdminCreatorsOverview,
    listAdminCreators,
    getAdminCreatorDetail,
    updateAdminCreatorStatus,
    updateAdminCreatorLimits,
    resetAdminCreatorPassword,
    listAdminCreatorReports,
    finalizeAdminCreatorReport,
    getAdminCreatorConfig,
    putAdminCreatorConfig,
} from '../controllers/adminCreatorController.js';
import { getAdminCreatorsTracker } from '../controllers/creatorOpsController.js';
import { adminListCreatorKyc, adminReviewCreatorKyc } from '../controllers/creatorKycController.js';
import {
    adminCommerceOverview,
    adminListLedger,
    adminVerifyLedgerEntry,
    adminRunSettlementSweep,
    adminListPayouts,
    adminProcessPayout,
    adminGetMonetizationConfig,
    adminSaveMonetizationConfig,
} from '../controllers/creatorCommerceController.js';
import {
    adminListCreatorReviews,
    adminModerateCreatorReview,
} from '../controllers/creatorReviewController.js';
import {
    adminGetBonusOverview,
    adminToggleGlobalBonuses,
    adminAdjustCreatorBonus,
} from '../controllers/creatorBonusController.js';
import {
  listAppCrashes,
  listAppCrashUserSummary,
  deleteAppCrash,
  bulkDeleteAppCrashes,
  deleteAllAppCrashes,
  purgeNoiseAppCrashes,
} from '../controllers/adminAppCrashController.js';
import {
  adminCrashlyticsBqStatus,
  adminCrashlyticsBqList,
  adminCrashlyticsBqDetail,
} from '../controllers/adminCrashlyticsBigQueryController.js';
import {
    adminGetAllCoinOffers,
    createCoinOffer,
    updateCoinOffer,
    deleteCoinOffer,
} from '../controllers/wallet.controller.js';
import { listAdminTutorials, createTutorial, updateTutorialCarouselSettings, createTutorialsBulk, deleteTutorial, updateTutorial } from '../controllers/tutorialController.js';
import {
    adminListPosts,
    adminGetPost,
    adminSetEngagement,
    adminToggleHidePost,
    adminDeletePost,
    adminListStories,
    adminDeleteStory,
} from '../controllers/adminEngagementController.js';
import { getAdminAppContent, putAdminAppContent } from '../controllers/appContentAdminController.js';
import { listKbcWinners, patchKbcWinner } from '../controllers/kbcWinnerAdminController.js';
import {
    getDynamicSystemConfig,
    putDynamicSystemConfig,
    getYoutubeExtractionConfigAdmin,
    putYoutubeExtractionConfigAdmin,
} from '../controllers/adminConfigController.js';

const router = express.Router();

const publishUpload = multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, os.tmpdir()),
        filename: (_req, file, cb) => {
            const ext = path.extname(file.originalname || '') || '.mp4';
            cb(null, `${Date.now()}_${randomBytes(8).toString('hex')}${ext}`);
        },
    }),
    limits: { fileSize: 200 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const mime = file.mimetype || '';
        if (mime.startsWith('video/') || mime === 'application/octet-stream') {
            cb(null, true);
            return;
        }
        cb(new Error('Only video uploads are allowed for publish media'));
    },
});

const handlePublishUpload = (req, res, next) => {
    publishUpload.single('media')(req, res, (err) => {
        if (err) {
            const msg = err.message || 'Upload failed';
            const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
            return res.status(status).json({ success: false, message: msg });
        }
        next();
    });
};

// ── X-Admin-Key routes (no JWT needed — for server-to-server / curl / admin panel direct access) ───
const requireAdminKey = (req, res, next) => {
    const secret = process.env.ADMIN_SECRET || process.env.ADMIN_SECRET_KEY;
    const given  = req.headers['x-admin-key'];
    if (!secret || given !== secret) {
        return res.status(403).json({ success: false, message: 'Invalid or missing X-Admin-Key header.' });
    }
    next();
};

router.get('/ai/health',                requireAdminKey, getAiHealth);
router.get('/ai/keys',                  requireAdminKey, getAiKeys);
router.put('/ai/keys',                  requireAdminKey, putAiKeys);
router.get('/ai/token-stats',           requireAdminKey, getAiTokenStatsHandler);
router.post('/ai/token-stats/reset',    requireAdminKey, resetAiTokenStatsHandler);

// ── Auth: JWT on all routes ───────────────────────────────────────────────────
router.use(protect);

// ── God-mode (main admins only — not subadmins) ───────────────────────────────
router.get('/live-rooms', isAdmin, proxyGetLiveRooms);
router.post('/moderate-room', isAdmin, proxyPostModerateRoom);
router.post('/wallet/adjust', isAdmin, postAdminWalletAdjust);
router.get('/kbc/banks', isAdmin, getAdminKbcBanks);
router.post('/kbc/banks', isAdmin, postAdminKbcBanks);
router.post('/kbc/clear-progress', isAdmin, postAdminKbcClearProgress);
router.get('/server-logs', isAdmin, getAdminServerLogs);
router.post('/pyq/import', isAdmin, postAdminPyqBulkImport);
router.post('/pyq/backfill-embeddings', isAdmin, postAdminPyqBackfillEmbeddings);

router.use(adminPanel);

// ── Staff & audit (main admins only) ───────────────────────────────────────
router.get('/staff', requireStaffManager, listStaff);
router.post('/staff', requireStaffManager, createStaff);
router.patch('/staff/:id', requireStaffManager, updateStaff);
router.get('/audit-log', requireStaffManager, getAdminAuditLog);
router.delete('/audit-log/:id', requireStaffManager, deleteAdminAuditLogEntry);

// ── Dashboard ─────────────────────────────────────────────────────────────────
router.get('/dashboard', requireAdminPermission('analytics'), getDashboard);
router.get('/dashboard/analytics', requireAdminPermission('analytics'), getDashboardAnalytics);

// ── AI Engine cascade (MongoDB AiProviderConfig) ─────────────────────────────
router.get('/ai-engine',           requireAdminPermission('settings'), getAiEngine);
router.put('/ai-engine/reorder',   requireAdminPermission('settings'), reorderAiEngine);
router.patch('/ai-engine/:id',     requireAdminPermission('settings'), patchAiEngineProvider);

// AI health/keys/token-stats are registered above (before JWT) with X-Admin-Key auth.

// ── Users ─────────────────────────────────────────────────────────────────────
router.get('/users',          requireAdminPermission('users'), getUsers);
router.get('/users/geo-map',  requireAdminPermission('analytics'), getUsersGeoMap);
router.get('/users/new-today', requireAdminPermission('users'), getNewUsersToday);
router.post('/users/new-today/push', requireAdminPermission('users'), postPushToNewUsersToday);
router.get('/users/:id',      requireAdminPermission('users'), getUserDetail);
router.put('/users/:id',      requireAdminPermission('users'), updateUser);
router.delete('/users/:id',   requireAdminPermission('users'), deleteUserAdmin);

// ── Ban / Unban ───────────────────────────────────────────────────────────────
router.post('/users/:id/ban',   requireAdminPermission('users'), banUser);
router.post('/users/:id/unban', requireAdminPermission('users'), unbanUser);

// ── Per-device block (x-device-id) ───────────────────────────────────────────
router.post('/users/:id/devices/block',   requireAdminPermission('users'), blockUserDevice);
router.post('/users/:id/devices/unblock', requireAdminPermission('users'), unblockUserDevice);

// ── Password Reset (Admin-initiated) ─────────────────────────────────────────
router.post('/users/:id/reset-password', requireAdminPermission('users'), resetUserPassword);

// ── Verify / Unverify ─────────────────────────────────────────────────────────
router.post('/users/:id/verify', requireAdminPermission('users'), setUserVerified);

// ── Wallet ────────────────────────────────────────────────────────────────────
router.put('/users/:id/wallet', requireAdminPermission('users'), editWallet);

// ── Activity ──────────────────────────────────────────────────────────────────
router.get('/users/:id/activity',    requireAdminPermission('users'), getUserActivity);
router.get('/users/:id/results',     requireAdminPermission('users'), getUserResults);
router.get('/users/:id/audit',       requireAdminPermission('users'), getUserAudit);
router.get('/users/:id/student-audit', requireAdminPermission('users'), getStudentAudit);
router.get('/users/:id/psych-profile', requireAdminPermission('users'), getUserPsychProfile);
router.delete('/users/:id/activity', requireAdminPermission('users'), deleteUserActivity);

// ── Online users ──────────────────────────────────────────────────────────────
router.get('/online', requireAdminPermission('analytics'), getOnline);

// ── YouTube tutorials (admin CRUD; public list is GET /api/v1/tutorials)
router.get('/tutorials', requireAdminPermission('content'), listAdminTutorials);
router.post('/tutorials', requireAdminPermission('content'), createTutorial);
router.put('/tutorials/settings', requireAdminPermission('content'), updateTutorialCarouselSettings);
router.post('/tutorials/bulk', requireAdminPermission('content'), createTutorialsBulk);
router.patch('/tutorials/:id', requireAdminPermission('content'), updateTutorial);
router.delete('/tutorials/:id', requireAdminPermission('content'), deleteTutorial);

// ── Question Banks ────────────────────────────────────────────────────────────
router.get('/kbc-winners', requireAdminPermission('content'), listKbcWinners);
router.patch('/kbc-winners/:id', requireAdminPermission('content'), patchKbcWinner);

router.get('/question-banks',               requireAdminPermission('content'), getQuestionBanks);
router.get('/question-banks/:id/questions', requireAdminPermission('content'), getQuestionBankQuestions);
router.delete('/question-banks/:id/questions/:questionId', requireAdminPermission('content'), deleteSingleQuestion);
router.delete('/question-banks/:id',        requireAdminPermission('content'), deleteQuestionBank);
router.patch('/question-banks/:id/publish', requireAdminPermission('content'), togglePublishBank);

// ── Per-user bank list (admin user-detail panel) ──────────────────────────────
// GET /admin/users/:id/banks  →  shortcut that pre-applies userId filter
router.get('/users/:id/banks', requireAdminPermission('content'), (req, res, next) => {
    req.query.userId = req.params.id;
    next();
}, getQuestionBanks);

// ── Support tickets (app guide + AI tutor) ───────────────────────────────────
router.get('/support-tickets', requireAdminPermission('support'), listSupportTickets);
router.patch('/support-tickets/:id', requireAdminPermission('support'), patchSupportTicket);

// ── AI support cheat sheet / rule book + legal HTML (mobile CMS) ───────────────
router.get('/app-content', requireAdminPermission('settings'), getAdminAppContent);
router.put('/app-content', requireAdminPermission('settings'), putAdminAppContent);

router.get('/system-config/dynamic', requireAdminPermission('settings'), getDynamicSystemConfig);
router.put('/system-config/dynamic', requireAdminPermission('settings'), putDynamicSystemConfig);
router.get('/config/youtube', requireAdminPermission('settings'), getYoutubeExtractionConfigAdmin);
router.put('/config/youtube', requireAdminPermission('settings'), putYoutubeExtractionConfigAdmin);

// ── Question issue reports (embedded bank questions) ──────────────────────────
router.get('/reports', requireAdminPermission('moderation'), listAdminQuestionReports);
router.patch('/reports/:id', requireAdminPermission('moderation'), patchAdminQuestionReport);

// ── User moderation: reports + feed post reports + blocks ─────────────────────
router.get('/user-reports', requireAdminPermission('moderation'), listAdminUserReports);
router.get('/post-reports', requireAdminPermission('moderation'), listAdminPostReports);
router.get('/exam-countdown-reviews', requireAdminPermission('moderation'), listAdminExamCountdownReviews);
router.post('/exam-countdown/:postId/resolve', requireAdminPermission('moderation'), resolveAdminExamCountdownReview);
router.get('/user-blocks', requireAdminPermission('moderation'), listAdminBlocks);

// ── Creator Studios / Coaching Centers Management ────────────────────────────
router.get('/creators/overview', requireAdminPermission('analytics'), getAdminCreatorsOverview);
router.get('/creators/tracker', requireAdminPermission('analytics'), getAdminCreatorsTracker);
router.get('/creators/config', requireAdminPermission('settings'), getAdminCreatorConfig);
router.put('/creators/config', requireAdminPermission('settings'), putAdminCreatorConfig);
router.get('/creators/reports', requireAdminPermission('moderation'), listAdminCreatorReports);
router.patch('/creators/reports/:reportId/finalize', requireAdminPermission('moderation'), finalizeAdminCreatorReport);
router.get('/creators/reviews', requireAdminPermission('moderation'), adminListCreatorReviews);
router.patch('/creators/reviews/:reviewId/moderate', requireAdminPermission('moderation'), adminModerateCreatorReview);
router.get('/creators/kyc', requireAdminPermission('users'), adminListCreatorKyc);
router.patch('/creators/kyc/:id/review', requireAdminPermission('users'), adminReviewCreatorKyc);
router.get('/creators/commerce/overview', requireAdminPermission('analytics'), adminCommerceOverview);
router.get('/creators/commerce/ledger', requireAdminPermission('analytics'), adminListLedger);
router.patch('/creators/commerce/ledger/:id/verify', requireAdminPermission('settings'), adminVerifyLedgerEntry);
router.post('/creators/commerce/settlement-sweep', requireAdminPermission('settings'), adminRunSettlementSweep);
router.get('/creators/commerce/payouts', requireAdminPermission('analytics'), adminListPayouts);
router.patch('/creators/commerce/payouts/:id', requireAdminPermission('settings'), adminProcessPayout);
router.get('/creators/commerce/config', requireAdminPermission('settings'), adminGetMonetizationConfig);
router.put('/creators/commerce/config', requireAdminPermission('settings'), adminSaveMonetizationConfig);
router.get('/creators/commerce/bonuses', requireAdminPermission('settings'), adminGetBonusOverview);
router.patch('/creators/commerce/bonuses/toggle', requireAdminPermission('settings'), adminToggleGlobalBonuses);
router.get('/creators', requireAdminPermission('users'), listAdminCreators);
router.get('/creators/:id', requireAdminPermission('users'), getAdminCreatorDetail);
router.patch('/creators/:id/status', requireAdminPermission('users'), updateAdminCreatorStatus);
router.put('/creators/:id/limits', requireAdminPermission('users'), updateAdminCreatorLimits);
router.post('/creators/:id/bonus', requireAdminPermission('settings'), adminAdjustCreatorBonus);
router.post('/creators/:id/reset-password', requireAdminPermission('users'), resetAdminCreatorPassword);

// ── Results ───────────────────────────────────────────────────────────────────
router.get('/results/stats', requireAdminPermission('analytics'), getResultStats);
router.get('/results',       requireAdminPermission('analytics'), getResults);

// ── Global Activity Feed ──────────────────────────────────────────────────────
router.get('/activity', requireAdminPermission('analytics'), getGlobalActivity);

// ── Security Alerts ───────────────────────────────────────────────────────────
router.get('/alerts', requireAdminPermission('analytics'), getSecurityAlerts);

// ── Server health (main process) + live-server /health proxy ─────────────────
router.get('/server-health', requireAdminPermission('analytics'), getServerHealth);
router.get('/api-speed-bench', requireAdminPermission('analytics'), getAdminApiSpeedBench);
router.get('/live-server-health', requireAdminPermission('analytics'), proxyLiveServerHealth);

// ── Mobile / client crash & error-boundary logs (AppErrorLog) ────────────────
router.get(
  '/app-crashes/user-summary',
  requireAdminPermission('analytics'),
  listAppCrashUserSummary
);
router.get('/app-crashes', requireAdminPermission('analytics'), listAppCrashes);
router.post('/app-crashes/bulk-delete', requireAdminPermission('analytics'), bulkDeleteAppCrashes);
router.delete('/app-crashes/all', requireAdminPermission('analytics'), deleteAllAppCrashes);
router.delete('/app-crashes/noise', requireAdminPermission('analytics'), purgeNoiseAppCrashes);
router.delete('/app-crashes/:id', requireAdminPermission('analytics'), deleteAppCrash);

// ── Firebase Crashlytics (BigQuery export — native SDK crashes / ANRs / non-fatals) ──
router.get('/crashlytics/bq/status', requireAdminPermission('analytics'), adminCrashlyticsBqStatus);
router.get('/crashlytics/bq/events', requireAdminPermission('analytics'), adminCrashlyticsBqList);
router.get('/crashlytics/bq/events/:eventId', requireAdminPermission('analytics'), adminCrashlyticsBqDetail);

// ── Remote ad control (global flags, Redis-backed reads) ─────────────────────
router.get('/ads/settings-detail', requireAdminPermission('settings'), getAdSettingsForAdmin);
router.put('/ads/settings', requireAdminPermission('settings'), updateAdSettings);

// ── Promo media upload: image → gzip → R2; video → raw → R2 ──────────────────
const promoUploadMiddleware = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 200 * 1024 * 1024 }, // 200 MB max (videos)
    fileFilter: (_req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
            cb(null, true);
        } else {
            cb(new Error('Only image or video files are allowed'));
        }
    },
}).single('media');
router.post('/ads/promo-upload', requireAdminPermission('settings'), (req, res, next) => {
    promoUploadMiddleware(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.message });
        next();
    });
}, uploadAdPromoMedia);

// ── Live / Agora (proxy → aipc-live-server) ───────────────────────────────────
router.get('/agora/settings', requireAdminPermission('settings'), proxyGetAgoraSettings);
router.put('/agora/settings', requireAdminPermission('settings'), proxyPutAgoraSettings);
router.get('/agora/usage-24h', requireAdminPermission('settings'), proxyGetAgoraUsage24h);

// Live-server mobile overlay / maintenance banner (same ADMIN_SECRET → X-Admin-Key proxy)
router.get('/live-app-public-settings', requireAdminPermission('settings'), proxyGetLiveAppPublicSettings);
router.put('/live-app-public-settings', requireAdminPermission('settings'), proxyPutLiveAppPublicSettings);

// ── Usage & IAP analytics (main API DB) ───────────────────────────────────────
router.get('/ai-usage/summary', requireAdminPermission('analytics'), getAiUsageSummary);
router.get('/ai-mcq/summary', requireAdminPermission('analytics'), getAiMcqUsageSummary);
router.get('/ai-activity/summary', requireAdminPermission('analytics'), getAiActivitySummary);
router.get('/ai-activity/users', requireAdminPermission('analytics'), getAiActivityUsers);
router.get('/ai-activity/users/:id', requireAdminPermission('analytics'), getAiActivityUserDetail);
router.get('/iap/summary', requireAdminPermission('analytics'), getIapSummary);

// ── OTA assets (ZIP → R2 raw buffer; client extracts) ─────────────────────────
router.post('/assets/upload', requireAdminPermission('content'), uploadZipMiddleware, uploadAsset);
router.get('/assets', requireAdminPermission('content'), listAssets);
router.delete('/assets/:id', requireAdminPermission('content'), deleteAsset);

// ── Creator hub: reel (HLS) + MCQ with gzip explanation ──────────────────────
router.post('/publish', requireAdminPermission('content'), handlePublishUpload, publishCreatorContent);

// ── Feed Post Engagement (manual admin control) ───────────────────────────────
router.get('/posts',                    requireAdminPermission('moderation'), adminListPosts);
router.get('/stories',                  requireAdminPermission('moderation'), adminListStories);
router.delete('/stories/:storyId',      requireAdminPermission('moderation'), adminDeleteStory);
router.get('/posts/:id',                requireAdminPermission('moderation'), adminGetPost);
router.post('/posts/:id/engagement',    requireAdminPermission('moderation'), adminSetEngagement);
router.patch('/posts/:id/hide',         requireAdminPermission('moderation'), adminToggleHidePost);
router.delete('/posts/:id',             requireAdminPermission('moderation'), adminDeletePost);

// ── Coin Offers (FOMO / Gamified packs) ───────────────────────────────────────
router.get('/coin-offers',        requireAdminPermission('settings'), adminGetAllCoinOffers);
router.post('/coin-offers',       requireAdminPermission('settings'), createCoinOffer);
router.put('/coin-offers/:id',    requireAdminPermission('settings'), updateCoinOffer);
router.delete('/coin-offers/:id', requireAdminPermission('settings'), deleteCoinOffer);

// ── Motivation Script Management ──────────────────────────────────────────────
import {
    adminGetMotivationStats,
    adminBulkGenerate,
    adminListMotivationScripts,
    adminPatchMotivationScript,
} from '../controllers/motivationAdminController.js';

router.get ('/motivation/stats',           requireAdminPermission('settings'), adminGetMotivationStats);
router.post('/motivation/bulk-generate',   requireAdminPermission('settings'), adminBulkGenerate);
router.get ('/motivation/scripts',         requireAdminPermission('settings'), adminListMotivationScripts);
router.patch('/motivation/scripts/:id',    requireAdminPermission('settings'), adminPatchMotivationScript);

import {
    adminDailyExamPushStats,
    adminTriggerDailyExamPush,
} from '../controllers/dailyExamPushAdminController.js';

router.get('/daily-exam-push/stats', requireAdminPermission('notifications'), adminDailyExamPushStats);
router.post('/daily-exam-push/run', requireAdminPermission('notifications'), adminTriggerDailyExamPush);

// ── Study Journey (admin control + analytics) ─────────────────────────────────
import {
    adminGetStudyJourneyConfig,
    adminPutStudyJourneyConfig,
    adminGetStudyJourneyStats,
    adminGetStudyJourneyEvents,
    adminGetStudyJourneyUsers,
    adminResetUserStudyJourney,
    adminPurgeOldStudyJourneyData,
} from '../controllers/studyJourneyAdminController.js';

router.get('/study-journey/config', requireAdminPermission('settings'), adminGetStudyJourneyConfig);
router.put('/study-journey/config', requireAdminPermission('settings'), adminPutStudyJourneyConfig);
router.get('/study-journey/stats', requireAdminPermission('analytics'), adminGetStudyJourneyStats);
router.get('/study-journey/events', requireAdminPermission('analytics'), adminGetStudyJourneyEvents);
router.get('/study-journey/users', requireAdminPermission('analytics'), adminGetStudyJourneyUsers);
router.post('/study-journey/users/:userId/reset', requireAdminPermission('users'), adminResetUserStudyJourney);
router.post('/study-journey/purge', requireAdminPermission('settings'), adminPurgeOldStudyJourneyData);

import {
    adminPreviewJunkData,
    adminPurgeJunkData,
    adminServerDeepCleanup,
    adminPreviewFeedDemoData,
    adminPurgeFeedDemoData,
} from '../controllers/adminMaintenanceController.js';

router.get('/maintenance/junk-preview', requireAdminPermission('settings'), adminPreviewJunkData);
router.post('/maintenance/purge-junk', requireAdminPermission('settings'), adminPurgeJunkData);
router.post('/maintenance/server-cleanup', requireAdminPermission('settings'), adminServerDeepCleanup);
router.get('/maintenance/feed-demo-preview', requireAdminPermission('moderation'), adminPreviewFeedDemoData);
router.post('/maintenance/purge-feed-demo', requireAdminPermission('moderation'), adminPurgeFeedDemoData);

import {
    adminGetFocusGuardConfig,
    adminPutFocusGuardConfig,
    adminGetFocusGuardStatsHandler,
    adminGetFocusGuardUsersHandler,
} from '../controllers/focusGuardAdminController.js';

router.get('/focus-guard/config', requireAdminPermission('settings'), adminGetFocusGuardConfig);
router.put('/focus-guard/config', requireAdminPermission('settings'), adminPutFocusGuardConfig);
router.get('/focus-guard/stats', requireAdminPermission('analytics'), adminGetFocusGuardStatsHandler);
router.get('/focus-guard/users', requireAdminPermission('analytics'), adminGetFocusGuardUsersHandler);

// ── AI Camera & Encrypted Private R2 Model Vault ─────────────────────────────
import {
    adminGetCameraAiConfig,
    adminPutCameraAiConfig,
    adminUploadCameraModel,
    adminRotateCameraModelKey,
    adminDeleteCameraModel,
} from '../controllers/cameraAiController.js';

const cameraModelUpload = multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, os.tmpdir()),
        filename: (_req, file, cb) => {
            const ext = path.extname(file.originalname || '').toLowerCase() === '.tflite' ? '.tflite' : '.task';
            cb(null, `aipc_cam_${Date.now()}_${randomBytes(4).toString('hex')}${ext}`);
        },
    }),
    limits: { fileSize: 30 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const ok = /\.(task|tflite)$/i.test(file.originalname || '');
        if (!ok) {
            cb(new Error('Only .task or .tflite model files are allowed.'));
            return;
        }
        cb(null, true);
    },
}).single('file');

router.get('/camera/config', requireAdminPermission('settings'), adminGetCameraAiConfig);
router.put('/camera/config', requireAdminPermission('settings'), adminPutCameraAiConfig);
router.post('/camera/models/:modelId/upload', requireAdminPermission('settings'), (req, res, next) => {
    cameraModelUpload(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.message });
        next();
    });
}, adminUploadCameraModel);
router.post('/camera/models/:modelId/rotate-key', requireAdminPermission('settings'), adminRotateCameraModelKey);
router.delete('/camera/models/:modelId', requireAdminPermission('settings'), adminDeleteCameraModel);

export default router;
