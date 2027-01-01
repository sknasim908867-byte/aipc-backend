/**
 * ========================================================================================================
 * 🧑‍🏫 AI TUTOR & PRO SPOKEN ENGLISH / INTERVIEW COACH ROUTES
 * ========================================================================================================
 * Base mount : /api/v1/tutor  (also mirrored on /api/tutor by server.js)
 * ========================================================================================================
 */

import express from 'express';
import { explainQuestion, reportExplanation, raiseSupportTicket } from '../controllers/tutorController.js';
import { protect } from '../middleware/authMiddleware.js';
import { getInterviewCoachStatus, runInterviewCoachTurn } from '../services/interviewCoachService.js';

const router = express.Router();

// POST /api/v1/tutor/explain
router.post('/explain', protect, explainQuestion);

// POST /api/v1/tutor/report-explanation
router.post('/report-explanation', protect, reportExplanation);

// POST /api/v1/tutor/raise-support-ticket
router.post('/raise-support-ticket', protect, raiseSupportTicket);

// GET /api/v1/tutor/interview/status — Pro check + past history memory
router.get('/interview/status', protect, async (req, res) => {
    try {
        const data = await getInterviewCoachStatus(req.user.id, String(req.query?.mode || 'interview'));
        return res.status(200).json({ success: true, data });
    } catch (e) {
        console.error('[interviewCoach] status:', e?.message || e);
        return res.status(500).json({ success: false, message: 'Could not load interview coach.' });
    }
});

// POST /api/v1/tutor/interview/turn — Pro-only, low-latency, history-aware coaching turn
router.post('/interview/turn', protect, async (req, res) => {
    try {
        const data = await runInterviewCoachTurn(req.user.id, req.body || {});
        return res.status(200).json({ success: true, data });
    } catch (e) {
        const status = Number(e?.statusCode) || 500;
        return res.status(status).json({
            success: false,
            code: e?.code || null,
            message: status < 500 ? e.message : 'Coach is busy for a moment. Please try again.',
            details: e?.details || null,
        });
    }
});

export default router;
