import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import { proxyR2Media } from "../controllers/mediaController.js";

const router = express.Router();

// Same-origin CORS via api.aipcportal.in — used by result PDF/JPEG share cards.
router.get("/r2", protect, proxyR2Media);

export default router;
