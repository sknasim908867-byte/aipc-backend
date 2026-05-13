import express from "express";
import { saveAppErrorLog } from "../controllers/appErrorLogController.js";

const router = express.Router();

// Strict 64 KB body-size cap applied before the controller so Node rejects
// oversized payloads immediately — prevents JSON parse DoS / memory exhaustion.
router.post("/app-error", express.json({ limit: "64kb" }), saveAppErrorLog);

export default router;
