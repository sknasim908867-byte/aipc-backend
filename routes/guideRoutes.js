import express from "express";
import { askGuide } from "../controllers/guideController.js";
import { protect } from "../middleware/authMiddleware.js";

const router = express.Router();

router.post("/ask", protect, askGuide);

export default router;
