/**
 * 🎙️ Discord OAuth2 Routes
 * Base path (mounted in server.js): /api/v1/discord
 */

import express from "express";
import { discordLogin, discordCallback, discordStatus } from "../controllers/discordController.js";
import { protect } from "../middleware/authMiddleware.js";

const router = express.Router();

// Redirect user → Discord OAuth consent page (token passed as ?token=)
router.get("/login",    discordLogin);

// Discord redirects back here after user approves
router.get("/callback", discordCallback);

// Check link status for the currently logged-in user
router.get("/status",   protect, discordStatus);

export default router;
