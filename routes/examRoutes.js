/**
 * ======================================================================================
 * 🛣️ TITAN ROUTER (Unified: Exam + Practice + Result + Analytics)
 * ======================================================================================
 * 🎯 Role: Connect URLs to the Unified Controller
 * 🔗 Linked: app.js -> /api/v1/exams
 * 🛠️ Fixes: Added missing /result, /trend, /leaderboard routes & removed Syntax Errors
 * ======================================================================================
 */

import express from 'express';
import { protect, restrictTo } from '../middleware/authMiddleware.js';
import { rateLimiter, sanitizeData } from '../middleware/securityMiddleware.js';
import { CONFIG } from '../config/engineConfig.js';
import { examSubmitGuardChainWithoutPayloadValidation } from '../middleware/examMiddleware.js';

// 🔥 IMPORT: Unified Controller
import * as examController from '../controllers/examController.js';

const router = express.Router();

/**
 * ==================================================================
 * 🚨 SECTION 1: STATIC ROUTES (MUST BE AT THE TOP)
 * ==================================================================
 */

// 1. Get Bank List (Dropdown) — scoped to the authenticated user (+ imports + isGlobal)
router.get('/banks/list', protect, examController.getBankList);


/**
 * ==================================================================
 * 📊 SECTION 2: ANALYTICS & RESULTS (Newly Added Fixes)
 * ==================================================================
 * ⚠️ এই সেকশনটি মিসিং ছিল, তাই Result Page কাজ করছিল না।
 */

// 2. Get Specific Exam Result
// URL: /api/v1/exams/result/:id
router.get('/result/:id', 
    protect,
    rateLimiter(100, 'result_view'), 
    examController.getResultById 
);

// 3. Get User Trend/History
// URL: /api/v1/exams/trend/:userId
router.get('/trend/:userId',
    protect,
    examController.getStudentTrend
);

// 4. Get Leaderboard
// URL: /api/v1/exams/leaderboard/:examId
router.get('/leaderboard/:examId',
    protect,
    examController.getLeaderboard
);


/**
 * ==================================================================
 * 🎮 SECTION 3: PRACTICE & MOCK ROUTES
 * ==================================================================
 */

// 5. Practice Mode
router.post('/practice/:id', 
    protect, 
    rateLimiter(CONFIG.RATE_LIMIT.MAX_REQ_PRACTICE, 'practice'),
    examController.getPracticeQuestions
);

// 6. Self Mock
router.post('/self-mock/:id',
    protect,
    rateLimiter(CONFIG.RATE_LIMIT.MAX_REQ_PRACTICE, 'self_mock'),
    examController.createSelfMock
);

// 7. Reset History
router.post('/practice/reset/:id',
    protect,
    examController.resetPracticeSession
);


/**
 * ==================================================================
 * 📝 SECTION 4: EXAM MANAGEMENT
 * ==================================================================
 */

// 8. Create Exam
router.post('/create',
    protect,
    restrictTo('admin', 'superadmin', 'student'), 
    sanitizeData,
    examController.createExam
);

// 9. Submit Exam — validatePayload bypassed so mobile custom sessionId (e.g. res_*) reaches controller;
//    hydrate + duplicate lock + time window + anti-cheat still run.
router.post('/submit',
    protect,
    rateLimiter(CONFIG.RATE_LIMIT.MAX_REQ_SUBMIT, 'submit'),
    sanitizeData,
    ...examSubmitGuardChainWithoutPayloadValidation,
    examController.submitExam
);

// 10. Update Exam
router.patch('/update/:id',
    protect,
    restrictTo('admin', 'superadmin', 'student'),
    sanitizeData,
    examController.updateExam
);

// 11. Delete Exam
router.delete('/delete/:id',
    protect,
    restrictTo('admin', 'superadmin', 'student'),
    examController.deleteExam
);


/**
 * ==================================================================
 * ⚠️ SECTION 5: DYNAMIC ID ROUTES (MUST BE LAST)
 * ==================================================================
 */

// Static guard — prevent "dashboard", "history", etc. from being matched by /:id
router.get('/dashboard', protect, (req, res) => {
    res.json({ success: true, message: "Use /api/v1/results/history/my-exams for result history." });
});

// Upcoming exams — must be before /:id to avoid "upcoming" being treated as a Mongo ObjectId
router.get('/upcoming', protect, examController.getUpcomingExams);

// 12. Get Exam Details (Instructions Page)
router.get('/:id',
    protect,
    rateLimiter(60, 'exam_detail'),
    examController.getExamDetails
);

// 13. List Exams (tenant-scoped; staff admin sees all scheduled)
router.get('/',
    protect,
    rateLimiter(CONFIG.RATE_LIMIT.MAX_REQ_PUBLIC, 'list'),
    examController.listExams
);

export default router;
