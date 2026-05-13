/**
 * AI routes — base: /api/v1/ai
 */

import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { generateMcqFromText, getMcqQuote, legacyAiChat } from '../controllers/aiMcqController.js';

const router = express.Router();

router.get('/mcq-quote', protect, getMcqQuote);
router.post('/generate-mcq', protect, generateMcqFromText);
router.post('/chat', protect, legacyAiChat);

export default router;
