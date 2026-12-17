import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { getReferralMe, postReferralShare, postApplyReferralCode } from '../controllers/referralController.js';

const router = express.Router();

router.use(protect);

router.get('/me', getReferralMe);
router.post('/share', postReferralShare);
router.post('/apply', postApplyReferralCode);

export default router;
