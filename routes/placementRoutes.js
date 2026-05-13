/**
 * routes/placementRoutes.js
 * ──────────────────────────────────────────────────────────────────────────
 * AI Placement Office — route mounting.
 *
 * Student routes:  /api/v1/placement/*          (protect required)
 * HR routes:       /api/v1/placement/hr/*       (protect required; isGovt always stripped)
 * Admin routes:    /api/v1/placement/admin/*     (protect + adminPanel + placement permission)
 */

import express from "express";
import { protect, adminPanel, requireAdminPermission } from "../middleware/authMiddleware.js";
import {
  // Student
  getMyPlacementProfile,
  upsertMyPlacementProfile,
  getDailyJobFeed,
  applyToJob,
  reportJob,
  // HR
  hrPostJob,
  hrListMyJobs,
  hrGetApplicants,
  hrUpdateApplicationStatus,
  updateDocs,
  getMissions,
  completeMission,
  getProofFeed,
  generateAiContent,
  unlockProfileViews,
  // Admin
  adminListStudents,
  adminUpdateStage,
  adminListTasks,
  adminCreateTask,
  adminUpdateTask,
  adminFunnelAnalytics,
  adminCreateJob,
  adminUpdateJob,
  adminDeleteJob,
  adminListJobs,
  adminDropoutScan,
  adminTogglePremium,
} from "../controllers/placementController.js";

const router = express.Router();

// ── Student routes (auth required) ─────────────────────────────────────────
router.get("/profile",          protect, getMyPlacementProfile);
router.post("/profile",         protect, upsertMyPlacementProfile);
router.get("/jobs",             protect, getDailyJobFeed);
router.post("/apply/:jobId",    protect, applyToJob);
router.post("/jobs/:id/report", protect, reportJob);

// ── HR routes (authenticated; isGovt / officialApplyLink always stripped) ───
router.post("/hr/jobs",                                 protect, hrPostJob);
router.get("/hr/jobs",                                  protect, hrListMyJobs);
router.get("/hr/jobs/:id/applicants",                   protect, hrGetApplicants);
router.put("/hr/applicants/:applicationId/status",      protect, hrUpdateApplicationStatus);

router.post("/docs",            protect, updateDocs);
router.get("/missions",         protect, getMissions);
router.post("/missions/complete", protect, completeMission);
router.get("/proof",            protect, getProofFeed);
router.post("/ai-content",           protect, generateAiContent);
router.post("/unlock-profile-views", protect, unlockProfileViews);

// ── Admin routes ─────────────────────────────────────────────────────────────
const pl = [protect, adminPanel, requireAdminPermission("placement")];
router.get("/admin/students",             ...pl, adminListStudents);
router.patch("/admin/students/:id/stage", ...pl, adminUpdateStage);
router.patch("/admin/students/:id/premium", ...pl, adminTogglePremium);
router.get("/admin/tasks",               ...pl, adminListTasks);
router.post("/admin/tasks",              ...pl, adminCreateTask);
router.patch("/admin/tasks/:id",         ...pl, adminUpdateTask);
router.get("/admin/funnel",              ...pl, adminFunnelAnalytics);
router.get("/admin/jobs",                ...pl, adminListJobs);
router.post("/admin/jobs",               ...pl, adminCreateJob);
router.patch("/admin/jobs/:id",          ...pl, adminUpdateJob);
router.delete("/admin/jobs/:id",         ...pl, adminDeleteJob);
router.post("/admin/dropout-scan",       ...pl, adminDropoutScan);

export default router;
