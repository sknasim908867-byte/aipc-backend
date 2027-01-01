import express from 'express';
import multer from 'multer';
import { protect } from '../middleware/authMiddleware.js';
import { protectCreator } from '../middleware/creatorAuthMiddleware.js';
import {
    registerCreator,
    loginCreator,
    getCreatorAuthConfig,
    googleAuthCreator,
    getCreatorMe,
    updateCreatorProfile,
    getCreatorDashboard,
    listCreatorExams,
    createCreatorExam,
    getCreatorExamDetail,
    updateCreatorExam,
    deleteCreatorExam,
    addManualQuestions,
    uploadSpreadsheetQuestions,
    downloadQuestionTemplate,
    getCreatorExamLeaderboard,
    getCreatorStudents,
    appDiscoverCreators,
    appJoinCreatorByCode,
    appGetCreatorHubDetail,
    appGetExamPaper,
    appSubmitCreatorExam,
    appGetResultDetail,
    appGetExamLeaderboard,
} from '../controllers/creatorController.js';
import {
    forgotCreatorPassword,
    resetCreatorPassword,
    getCreatorQuotas,
    aiGenerateExamQuestions,
    listCreatorNotifications,
    sendCreatorNotification,
    listCreatorReports,
    reviewCreatorReport,
    teacherReportStudent,
    appGetStudentCreatorNotifications,
    appSubmitCreatorReport,
    appGetMyCreatorReports,
} from '../controllers/creatorEcosystemController.js';
import {
    getCreatorTracker,
    getCreatorStudentProgress,
    listCreatorMessageThreads,
    getCreatorMessageThread,
    sendCreatorPersonalMessage,
    getCreatorAutomation,
    updateCreatorAutomation,
    runCreatorAutomationNow,
    getCreatorAutomationSegmentsHandler,
    triggerExamAutomationHandler,
    listCreatorEvents,
    createCreatorEvent,
    updateCreatorEvent,
    deleteCreatorEvent,
    remindCreatorEvent,
    markCreatorEventAttendance,
    appGetCreatorEvents,
    appRsvpCreatorEvent,
    appGetStudentCreatorMessages,
    appSendStudentMessageToCreator,
    appMarkCreatorMessagesRead,
    appMarkAnnouncementRead,
} from '../controllers/creatorOpsController.js';
import {
    getMyCreatorKyc,
    submitCreatorKyc,
    getCreatorPortalKyc,
    submitCreatorPortalKyc,
} from '../controllers/creatorKycController.js';
import {
    teacherListPlaylists,
    teacherImportYouTubePlaylistLinks,
    teacherCreatePlaylist,
    teacherUpdatePlaylist,
    teacherDeletePlaylist,
    teacherAddPlaylistLesson,
    teacherDeletePlaylistLesson,
    teacherListPlaylistDoubts,
    teacherReplyPlaylistDoubt,
    teacherPreviewFeeSplit,
    teacherListClasses,
    teacherCreateClass,
    teacherUpdateClass,
    teacherDeleteClass,
    teacherListClassDoubts,
    teacherReplyDoubt,
    teacherModerateDoubt,
    teacherListMaterials,
    teacherUploadMaterial,
    teacherDeleteMaterial,
    teacherStreamMaterial,
    teacherGetMonetizationOverview,
    teacherGetEngagementAnalytics,
    teacherMarkAlertsRead,
    teacherUpdatePayoutSchedule,
    teacherRequestPayout,
    appGetCreatorContent,
    appGetPlaylistDetail,
    appGetPlaylistLessonAccess,
    appPostPlaylistDoubt,
    appGetClassAccess,
    appPostClassDoubt,
    appGetMaterialMeta,
    appStreamMaterialPdf,
    appCreateCommerceOrder,
    appVerifyCommercePayment,
} from '../controllers/creatorCommerceController.js';
import {
    appUpsertReview,
    appGetCreatorReviews,
    appFlagReview,
    teacherGetReviews,
    teacherReplyReview,
    teacherFlagReview,
} from '../controllers/creatorReviewController.js';

const router = express.Router();

const uploadSpreadsheet = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const name = String(file.originalname || '').toLowerCase();
        if (name.endsWith('.xlsx') || name.endsWith('.csv') || name.endsWith('.txt')) {
            return cb(null, true);
        }
        return cb(new Error('Only .xlsx and .csv files are supported.'));
    },
});

const handleSpreadsheetUpload = (req, res, next) => {
    uploadSpreadsheet.single('file')(req, res, (err) => {
        if (!err) return next();
        const message =
            err.code === 'LIMIT_FILE_SIZE'
                ? 'File is too large. Maximum allowed size is 5 MB.'
                : err.message || 'Invalid file upload.';
        return res.status(400).json({ success: false, message });
    });
};

const uploadMaterialPdf = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const name = String(file.originalname || '').toLowerCase();
        const mime = String(file.mimetype || '').toLowerCase();
        if (name.endsWith('.pdf') || mime === 'application/pdf') {
            return cb(null, true);
        }
        return cb(new Error('Only PDF files (.pdf, max 15 MB) are supported for study notes.'));
    },
});

const handleMaterialUpload = (req, res, next) => {
    uploadMaterialPdf.single('file')(req, res, (err) => {
        if (!err) return next();
        const message =
            err.code === 'LIMIT_FILE_SIZE'
                ? 'PDF is too large. Maximum allowed size is 15 MB.'
                : err.message || 'Invalid PDF upload.';
        return res.status(400).json({ success: false, message });
    });
};

// ======================================================================================
// 🔐 TEACHER / CREATOR AUTH ROUTES
// ======================================================================================
router.get('/auth/config', getCreatorAuthConfig);
router.post('/auth/register', registerCreator);
router.post('/auth/login', loginCreator);
router.post('/auth/google', googleAuthCreator);
router.post('/auth/forgot-password', forgotCreatorPassword);
router.post('/auth/reset-password', resetCreatorPassword);
router.get('/auth/me', protectCreator, getCreatorMe);
router.put('/auth/profile', protectCreator, updateCreatorProfile);

// ======================================================================================
// 📊 TEACHER PORTAL ROUTES (Authenticated Teachers)
// ======================================================================================
router.get('/dashboard', protectCreator, getCreatorDashboard);
router.get('/kyc', protectCreator, getCreatorPortalKyc);
router.post('/kyc', protectCreator, submitCreatorPortalKyc);
router.get('/quotas', protectCreator, getCreatorQuotas);
router.get('/students', protectCreator, getCreatorStudents);
router.get('/students/:studentId/progress', protectCreator, getCreatorStudentProgress);
router.get('/tracker', protectCreator, getCreatorTracker);
router.get('/messages/threads', protectCreator, listCreatorMessageThreads);
router.get('/messages/thread/:studentId', protectCreator, getCreatorMessageThread);
router.post('/messages/send', protectCreator, sendCreatorPersonalMessage);
router.get('/automation', protectCreator, getCreatorAutomation);
router.put('/automation', protectCreator, updateCreatorAutomation);
router.post('/automation/run-now', protectCreator, runCreatorAutomationNow);
router.get('/automation/segments', protectCreator, getCreatorAutomationSegmentsHandler);
router.get('/reviews', protectCreator, teacherGetReviews);
router.patch('/reviews/:reviewId/reply', protectCreator, teacherReplyReview);
router.post('/reviews/:reviewId/flag', protectCreator, teacherFlagReview);
router.get('/events', protectCreator, listCreatorEvents);
router.post('/events', protectCreator, createCreatorEvent);
router.patch('/events/:eventId', protectCreator, updateCreatorEvent);
router.delete('/events/:eventId', protectCreator, deleteCreatorEvent);
router.post('/events/:eventId/remind', protectCreator, remindCreatorEvent);
router.patch('/events/:eventId/attendance', protectCreator, markCreatorEventAttendance);
router.get('/notifications', protectCreator, listCreatorNotifications);
router.post('/notifications', protectCreator, sendCreatorNotification);
router.get('/reports', protectCreator, listCreatorReports);
router.post('/reports/student', protectCreator, teacherReportStudent);
router.patch('/reports/:reportId/review', protectCreator, reviewCreatorReport);
router.get('/exams/template', downloadQuestionTemplate);
router.get('/exams', protectCreator, listCreatorExams);
router.post('/exams', protectCreator, createCreatorExam);
router.get('/exams/:examId', protectCreator, getCreatorExamDetail);
router.patch('/exams/:examId', protectCreator, updateCreatorExam);
router.delete('/exams/:examId', protectCreator, deleteCreatorExam);
router.post('/exams/:examId/questions', protectCreator, addManualQuestions);
router.post('/exams/:examId/ai-generate-questions', protectCreator, aiGenerateExamQuestions);
router.post(
    '/exams/:examId/upload-questions',
    protectCreator,
    handleSpreadsheetUpload,
    uploadSpreadsheetQuestions
);
router.post('/exams/:examId/automate', protectCreator, triggerExamAutomationHandler);
router.get('/exams/:examId/leaderboard', protectCreator, getCreatorExamLeaderboard);

// ── Secret Video Playlists (Free / Paid, No-Copy YouTube) ─────────────────────
router.get('/playlists', protectCreator, teacherListPlaylists);
router.post('/playlists/import-youtube', protectCreator, teacherImportYouTubePlaylistLinks);
router.post('/playlists', protectCreator, teacherCreatePlaylist);
router.patch('/playlists/:id', protectCreator, teacherUpdatePlaylist);
router.delete('/playlists/:id', protectCreator, teacherDeletePlaylist);
router.post('/playlists/:id/lessons', protectCreator, teacherAddPlaylistLesson);
router.delete('/playlists/:id/lessons/:lessonId', protectCreator, teacherDeletePlaylistLesson);
router.get('/playlists/:id/doubts', protectCreator, teacherListPlaylistDoubts);
router.post('/playlists/:id/doubts/reply', protectCreator, teacherReplyPlaylistDoubt);

// ── Special Online Classes & Doubts ───────────────────────────────────────────
router.get('/classes', protectCreator, teacherListClasses);
router.post('/classes', protectCreator, teacherCreateClass);
router.patch('/classes/:id', protectCreator, teacherUpdateClass);
router.delete('/classes/:id', protectCreator, teacherDeleteClass);
router.get('/classes/:id/doubts', protectCreator, teacherListClassDoubts);
router.post('/classes/:id/doubts/reply', protectCreator, teacherReplyDoubt);
router.patch('/doubts/:doubtId', protectCreator, teacherModerateDoubt);

// ── Protected Study Materials / Notes (Gzip R2) ───────────────────────────────
router.get('/materials', protectCreator, teacherListMaterials);
router.post('/materials', protectCreator, handleMaterialUpload, teacherUploadMaterial);
router.delete('/materials/:id', protectCreator, teacherDeleteMaterial);
router.get('/materials/:id/stream', protectCreator, teacherStreamMaterial);

// ── Growth Milestones, Analytics, 30-Day Wallet, Calculator & Withdrawals ────
router.get('/analytics/engagement', protectCreator, teacherGetEngagementAnalytics);
router.get('/monetization', protectCreator, teacherGetMonetizationOverview);
router.get('/monetization/preview-split', protectCreator, teacherPreviewFeeSplit);
router.post('/monetization/alerts/read', protectCreator, teacherMarkAlertsRead);
router.put('/monetization/payout-schedule', protectCreator, teacherUpdatePayoutSchedule);
router.post('/monetization/payouts', protectCreator, teacherRequestPayout);

// ======================================================================================
// 📱 MOBILE APP & WEB HUB ROUTES (Authenticated Students)
// ======================================================================================
router.get('/app/discover', protect, appDiscoverCreators);
router.get('/app/kyc', protect, getMyCreatorKyc);
router.post('/app/kyc', protect, submitCreatorKyc);
router.get('/app/notifications', protect, appGetStudentCreatorNotifications);
router.post('/app/notifications/:announcementId/read', protect, appMarkAnnouncementRead);
router.get('/app/events', protect, appGetCreatorEvents);
router.post('/app/events/:eventId/rsvp', protect, appRsvpCreatorEvent);
router.get('/app/messages', protect, appGetStudentCreatorMessages);
router.post('/app/messages', protect, appSendStudentMessageToCreator);
router.post('/app/messages/:creatorId/read', protect, appMarkCreatorMessagesRead);
router.post('/app/reports', protect, appSubmitCreatorReport);
router.get('/app/my-reports', protect, appGetMyCreatorReports);
router.get('/app/reviews/:creatorCode', protect, appGetCreatorReviews);
router.post('/app/reviews', protect, appUpsertReview);
router.post('/app/reviews/:reviewId/flag', protect, appFlagReview);
router.post('/app/join', protect, appJoinCreatorByCode);
router.get('/app/hub/:creatorCode', protect, appGetCreatorHubDetail);
router.get('/app/content/:creatorCode', protect, appGetCreatorContent);
router.get('/app/playlists/:playlistId', protect, appGetPlaylistDetail);
router.get('/app/playlists/:playlistId/lessons/:lessonId/access', protect, appGetPlaylistLessonAccess);
router.post('/app/playlists/:playlistId/doubts', protect, appPostPlaylistDoubt);
router.get('/app/classes/:classId/access', protect, appGetClassAccess);
router.post('/app/classes/:classId/doubts', protect, appPostClassDoubt);
router.get('/app/materials/:materialId', protect, appGetMaterialMeta);
router.get('/app/materials/:materialId/stream', protect, appStreamMaterialPdf);
router.post('/app/commerce/create-order', protect, appCreateCommerceOrder);
router.post('/app/commerce/verify', protect, appVerifyCommercePayment);
router.get('/app/exams/:examId', protect, appGetExamPaper);
router.post('/app/exams/:examId/submit', protect, appSubmitCreatorExam);
router.get('/app/exams/:examId/leaderboard', protect, appGetExamLeaderboard);
router.get('/app/results/:resultId', protect, appGetResultDetail);

export default router;
