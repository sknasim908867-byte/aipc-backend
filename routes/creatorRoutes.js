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

// ======================================================================================
// 🔐 CREATOR AUTH ROUTES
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
// 📊 CREATOR PORTAL ROUTES (Authenticated Creators)
// ======================================================================================
router.get('/dashboard', protectCreator, getCreatorDashboard);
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
router.get('/events', protectCreator, listCreatorEvents);
router.post('/events', protectCreator, createCreatorEvent);
router.patch('/events/:eventId', protectCreator, updateCreatorEvent);
router.delete('/events/:eventId', protectCreator, deleteCreatorEvent);
router.post('/events/:eventId/remind', protectCreator, remindCreatorEvent);
router.patch('/events/:eventId/attendance', protectCreator, markCreatorEventAttendance);
router.get('/notifications', protectCreator, listCreatorNotifications);
router.post('/notifications', protectCreator, sendCreatorNotification);
router.get('/reports', protectCreator, listCreatorReports);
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
router.get('/exams/:examId/leaderboard', protectCreator, getCreatorExamLeaderboard);

// ======================================================================================
// 📱 MOBILE APP & WEB HUB ROUTES (Authenticated Students)
// ======================================================================================
router.get('/app/discover', protect, appDiscoverCreators);
router.get('/app/notifications', protect, appGetStudentCreatorNotifications);
router.post('/app/notifications/:announcementId/read', protect, appMarkAnnouncementRead);
router.get('/app/events', protect, appGetCreatorEvents);
router.post('/app/events/:eventId/rsvp', protect, appRsvpCreatorEvent);
router.get('/app/messages', protect, appGetStudentCreatorMessages);
router.post('/app/messages', protect, appSendStudentMessageToCreator);
router.post('/app/messages/:creatorId/read', protect, appMarkCreatorMessagesRead);
router.post('/app/reports', protect, appSubmitCreatorReport);
router.get('/app/my-reports', protect, appGetMyCreatorReports);
router.post('/app/join', protect, appJoinCreatorByCode);
router.get('/app/hub/:creatorCode', protect, appGetCreatorHubDetail);
router.get('/app/exams/:examId', protect, appGetExamPaper);
router.post('/app/exams/:examId/submit', protect, appSubmitCreatorExam);
router.get('/app/exams/:examId/leaderboard', protect, appGetExamLeaderboard);
router.get('/app/results/:resultId', protect, appGetResultDetail);

export default router;
