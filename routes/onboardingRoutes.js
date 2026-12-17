/**
 * Onboarding routes — /api/v1/onboarding
 */
import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import {
  generateOnboardingDiagnostic,
  getOnboardingDiagnosticStatus,
  skipOnboardingDiagnostic,
} from '../controllers/onboardingController.js';

const router = express.Router();

router.get('/diagnostic/status', protect, getOnboardingDiagnosticStatus);
router.post('/diagnostic/generate', protect, generateOnboardingDiagnostic);
router.post('/diagnostic/skip', protect, skipOnboardingDiagnostic);

export default router;
