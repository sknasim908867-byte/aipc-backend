/**
 * User reports for embedded bank questions.
 * POST /api/v1/reports/question
 *
 * Admin list: GET /api/v1/admin/reports (protect + admin) is registered in adminRoutes.js.
 */
import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { submitQuestionReport } from '../controllers/reportController.js';

const router = express.Router();

router.post('/question', protect, submitQuestionReport);

export default router;
