/**
 * ========================================================================================================
 * 🧑‍🏫 AI TUTOR ROUTES
 * ========================================================================================================
 * Base mount : /api/v1/tutor  (also mirrored on /api/tutor by server.js)
 * ========================================================================================================
 */

import express from 'express';
import { explainQuestion, reportExplanation, raiseSupportTicket } from '../controllers/tutorController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

// POST /api/v1/tutor/explain
// Requires a valid JWT (logged-in student only)
router.post('/explain', protect, explainQuestion);

// POST /api/v1/tutor/report-explanation — user flag wrong AI explanation; bust cache + provider metrics
router.post('/report-explanation', protect, reportExplanation);

// POST /api/v1/tutor/raise-support-ticket — escalate when AI cannot help
router.post('/raise-support-ticket', protect, raiseSupportTicket);

export default router;
