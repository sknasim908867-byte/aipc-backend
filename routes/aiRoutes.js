/**
 * AI routes — base: /api/v1/ai
 */

import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { generateMcqFromText, getMcqQuote, getMcqCheckpoint, deleteMcqCheckpoint, legacyAiChat } from '../controllers/aiMcqController.js';
import { getExamIntelligenceHandler } from '../controllers/examIntelligenceController.js';
import { getAiJobStatus } from '../controllers/aiJobController.js';
import { generateProbableQuestionsHandler } from '../controllers/probableQuestionsController.js';

const router = express.Router();

router.get('/exam-intelligence', protect, getExamIntelligenceHandler);
router.post('/probable-questions', protect, generateProbableQuestionsHandler);
router.get('/status/:jobId', protect, getAiJobStatus);
router.get('/mcq-quote', protect, getMcqQuote);
router.get('/mcq-checkpoint', protect, getMcqCheckpoint);
router.delete('/mcq-checkpoint', protect, deleteMcqCheckpoint);
router.post('/generate-mcq', protect, generateMcqFromText);
router.post('/chat', protect, legacyAiChat);

export default router;
