import express from "express";
import { protect, adminPanel, requireAdminPermission } from "../middleware/authMiddleware.js";
import { 
    startScrape, 
    getScrapeStatus, 
    triggerAutoSync 
} from "../controllers/scrapController.js";

const router = express.Router();

/**
 * 🚀 MANUAL SCRAPE (Safe Mode)
 * - Single Threaded: Only 1 job at a time per server
 * - Memory Limit: Stops if RAM usage > 80%
 */
const scrapAdm = [protect, adminPanel, requireAdminPermission("settings")];

router.post("/start", ...scrapAdm, startScrape);

/**
 * 📊 JOB STATUS
 * - Rate Limited internally to prevent polling storm
 */
router.get("/status/:jobId", ...scrapAdm, getScrapeStatus);

/**
 * 🔄 AUTO SYNC (India 500+ Portals)
 * - Triggers a background worker to fetch Exam/Job notifications
 * - Designed for Cron Jobs or Manual Trigger
 */
router.post("/sync-notifications", ...scrapAdm, triggerAutoSync);

export default router;
