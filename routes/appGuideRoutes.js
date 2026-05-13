/**
 * App navigation guide (Gemini + Redis).
 */
import express from "express";
import {
    askAppGuide,
    closeAppGuideSession,
    examPanicSupport,
    getAppGuideEconomy,
    postAppGuideFeedback,
    reportGuideCache,
} from "../controllers/appGuideController.js";
import { protect } from "../middleware/authMiddleware.js";

const router = express.Router();

router.get("/economy", protect, getAppGuideEconomy);
router.post("/ask", protect, askAppGuide);
router.post("/exam-support", protect, examPanicSupport);
router.post("/feedback", protect, postAppGuideFeedback);
router.post("/report", protect, reportGuideCache);
router.post("/session/close", protect, closeAppGuideSession);

export default router;
