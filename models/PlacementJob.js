/**
 * models/PlacementJob.js
 * ──────────────────────────────────────────────────────────────────────────
 * Curated daily job listings shown on the student placement feed.
 * Jobs are manually or admin-added (not scraped) to stay low-cost and
 * high-quality. Each student sees only 5–10 best-matched jobs per day
 * (filtered server-side by examCategory or location).
 *
 * isActive + expiresAt: expired jobs are excluded from the student feed
 * automatically.  Admin can reactivate or update at any time.
 */

import mongoose from "mongoose";

const placementJobSchema = new mongoose.Schema(
  {
    // ── Basics ───────────────────────────────────────────────────────────
    title:       { type: String, trim: true, maxlength: 200, required: true },
    company:     { type: String, trim: true, maxlength: 120, required: true },
    role:        { type: String, trim: true, maxlength: 100 },
    location:    { type: String, trim: true, maxlength: 100 },
    salary:      { type: String, trim: true, maxlength: 60 },  // e.g. "3–5 LPA"
    description: { type: String, trim: true, maxlength: 2000 },

    // ── Match criteria ────────────────────────────────────────────────────
    // Match by exam category so government exam students see relevant jobs
    examCategories: {
      type:    [String],
      default: [],
    },
    qualifications: {
      type:    [String],
      default: [],
    },

    // ── Apply flow ────────────────────────────────────────────────────────
    applyUrl:   { type: String, trim: true, maxlength: 600 },
    applyEmail: { type: String, trim: true, maxlength: 200 },

    // ── Govt Job official apply link (ADMIN-ONLY — never set by external HR) ──
    // Used exclusively when isGovt === true. Points to the official government
    // portal (e.g. ssc.nic.in, upsc.gov.in). AIPC acts as an info board only;
    // all Govt Job applications must happen on the official site.
    officialApplyLink: { type: String, trim: true, maxlength: 600 },

    // ── Lifecycle ─────────────────────────────────────────────────────────
    isActive:   { type: Boolean, default: true, index: true },
    isFeatured: { type: Boolean, default: false },
    postedAt:   { type: Date, default: Date.now, index: true },
    expiresAt:  { type: Date, index: true },

    // ── HR / ATS ──────────────────────────────────────────────────────────
    // hrId is set automatically from req.user on HR-submitted jobs.
    // It powers the ATS: GET /hr/jobs/:id/applicants is scoped to this hrId.
    hrId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },

    // Skill-gating: students whose exam score in requiredTestCategory is below
    // minPassingScore are shown a warning but are not blocked from applying.
    requiredTestCategory: { type: String, trim: true, maxlength: 100 },
    minPassingScore:      { type: Number, min: 0, max: 100 },

    // ── Source / recruiter ────────────────────────────────────────────────
    source:      { type: String, trim: true, maxlength: 100 },  // e.g. "naukri", "manual", "partner"
    recruiterHR: { type: String, trim: true, maxlength: 120 },  // contact name

    // ── Govt Job flag ────────────────────────────────────────────────────
    isGovt: { type: Boolean, default: false },

    // ── Moderation status (anti-spam) ──────────────────────────────────────
    // 'active'       → visible in student feed
    // 'under_review' → hidden from feed; auto-set when report ratio >= 80%
    // 'closed'       → manually closed by admin
    status: {
      type:    String,
      enum:    ['active', 'under_review', 'closed'],
      default: 'active',
      index:   true,
    },

    // ── Stats ────────────────────────────────────────────────────────────
    applyCount: { type: Number, default: 0, min: 0 },
    views:      { type: Number, default: 0, min: 0 },
    reports:    { type: Number, default: 0, min: 0 },

    // ── Admin ─────────────────────────────────────────────────────────────
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  {
    timestamps: true,
    collection: "placementjobs",
    versionKey: false,
  }
);

placementJobSchema.index({ status: 1, isActive: 1, expiresAt: 1, postedAt: -1 });
placementJobSchema.index({ examCategories: 1, isActive: 1 });

export default mongoose.models.PlacementJob ||
  mongoose.model("PlacementJob", placementJobSchema);
