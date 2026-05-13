/**
 * models/PlacementProfile.js
 * ──────────────────────────────────────────────────────────────────────────
 * One document per student — the single source of truth for their full
 * placement journey inside the AI Placement Office.
 *
 * CRM Stages (ordered pipeline):
 *   new_lead → profile_pending → outreach_ready → applied →
 *   shortlisted → interview → selected | inactive
 *
 * Readiness Score (0-100):
 *   Computed from weighted sub-scores (profile, test, resume, missions, etc.)
 *   and cached here so dashboards never run live calculations.
 *
 * Memory design:
 *   • All array fields have hard caps so one student cannot bloat the doc.
 *   • Large text fields (staffNotes, aiSummary) are capped by maxlength.
 *   • lean() should be used on all read paths.
 */

import mongoose from "mongoose";

// ── CRM stage pipeline ──────────────────────────────────────────────────────
const CRM_STAGES = [
  "new_lead",
  "profile_pending",
  "outreach_ready",
  "applied",
  "shortlisted",
  "interview",
  "selected",
  "inactive",
];

// ── Applied job sub-document ────────────────────────────────────────────────
const appliedJobSchema = new mongoose.Schema(
  {
    jobId:       { type: mongoose.Schema.Types.ObjectId, ref: "PlacementJob" },
    companyName: { type: String, trim: true, maxlength: 120 },
    role:        { type: String, trim: true, maxlength: 100 },
    location:    { type: String, trim: true, maxlength: 80 },
    appliedAt:   { type: Date, default: Date.now },
    status: {
      type:    String,
      enum:    ["applied", "viewed", "shortlisted", "rejected", "selected"],
      default: "applied",
    },
    recruiterNote: { type: String, trim: true, maxlength: 500 },
  },
  { _id: true }
);

// ── Proof/success story sub-document ───────────────────────────────────────
const proofSchema = new mongoose.Schema(
  {
    companyName:  { type: String, trim: true, maxlength: 120 },
    role:         { type: String, trim: true, maxlength: 100 },
    ctc:          { type: String, trim: true, maxlength: 40 },  // e.g. "3.2 LPA"
    testimonial:  { type: String, trim: true, maxlength: 500 },
    isVerified:   { type: Boolean, default: false },
    verifiedAt:   { type: Date },
  },
  { _id: true }
);

// ── Mission progress sub-document ─────────────────────────────────────────
const missionsSchema = new mongoose.Schema(
  {
    profileCompleted:   { type: Boolean, default: false },
    resumeUploaded:     { type: Boolean, default: false },
    mockInterviewDone:  { type: Boolean, default: false },
    applied3Jobs:       { type: Boolean, default: false },
    respondedIn24h:     { type: Boolean, default: false },
    joinedPlacementGrp: { type: Boolean, default: false },
    completedAt:        { type: Date },
    streakDays:         { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

// ── Readiness breakdown sub-document ──────────────────────────────────────
const readinessSchema = new mongoose.Schema(
  {
    profileScore:   { type: Number, default: 0, min: 0, max: 20 },  // max 20pts
    testScore:      { type: Number, default: 0, min: 0, max: 25 },  // max 25pts
    resumeScore:    { type: Number, default: 0, min: 0, max: 20 },  // max 20pts
    missionScore:   { type: Number, default: 0, min: 0, max: 20 },  // max 20pts
    responseScore:  { type: Number, default: 0, min: 0, max: 10 },  // max 10pts
    consistencyScore: { type: Number, default: 0, min: 0, max: 5 }, // max 5pts
    total:          { type: Number, default: 0, min: 0, max: 100 },
    computedAt:     { type: Date },
  },
  { _id: false }
);

// ── Document locker sub-document ──────────────────────────────────────────
const docLockerSchema = new mongoose.Schema(
  {
    resumeUrl:        { type: String, trim: true, maxlength: 600 },
    coverLetterText:  { type: String, trim: true, maxlength: 3000 },
    portfolioUrl:     { type: String, trim: true, maxlength: 600 },
    introVideoUrl:    { type: String, trim: true, maxlength: 600 },
    certificates:     [{ type: String, trim: true, maxlength: 600 }],  // max 10 URLs
    whatsappPitch:    { type: String, trim: true, maxlength: 1000 },
    hrEmailTemplate:  { type: String, trim: true, maxlength: 2000 },
  },
  { _id: false }
);

// ── Main schema ─────────────────────────────────────────────────────────────
const placementProfileSchema = new mongoose.Schema(
  {
    // ── Identity ──────────────────────────────────────────────────────────
    userId: {
      type:     mongoose.Schema.Types.ObjectId,
      ref:      "User",
      required: true,
      unique:   true,
      index:    true,
    },

    // ── CRM ───────────────────────────────────────────────────────────────
    crmStage: {
      type:    String,
      enum:    CRM_STAGES,
      default: "new_lead",
      index:   true,
    },
    assignedCounselor: {
      type: mongoose.Schema.Types.ObjectId,
      ref:  "User",
    },
    counselorNote: { type: String, trim: true, maxlength: 2000 },
    stageHistory: {
      type:    [{ stage: String, changedAt: Date, changedBy: mongoose.Schema.Types.ObjectId }],
      default: [],
    },

    // ── Readiness ─────────────────────────────────────────────────────────
    readiness: { type: readinessSchema, default: () => ({}) },

    // ── Missions ──────────────────────────────────────────────────────────
    missions: { type: missionsSchema, default: () => ({}) },

    // ── Document locker ───────────────────────────────────────────────────
    docs: { type: docLockerSchema, default: () => ({}) },

    // ── Applied jobs (cap at 100) ─────────────────────────────────────────
    appliedJobs: {
      type:    [appliedJobSchema],
      default: [],
    },

    // ── Proof layer ───────────────────────────────────────────────────────
    successStory: { type: proofSchema, default: null },

    // ── Dropout / engagement ──────────────────────────────────────────────
    lastActiveAt:       { type: Date, default: Date.now },
    dropoutRiskScore:   { type: Number, default: 0, min: 0, max: 100, index: true },
    dropoutRescueSent:  { type: Boolean, default: false },
    dropoutRescueSentAt: { type: Date },

    // ── Monetization ──────────────────────────────────────────────────────
    premiumPlacement:   { type: Boolean, default: false, index: true },
    premiumActivatedAt: { type: Date },

    // ── Who Viewed My Profile unlock (1 Gold Coin → 7 days) ─────────────────
    viewsUnlockedUntil: { type: Date, default: null },

    // ── AI summary (generated by AI Resume + Intro Builder) ───────────────
    aiSummary: { type: String, trim: true, maxlength: 2000 },
    aiLastGeneratedAt: { type: Date },

    // ── Urgency nudge timestamps (prevents spam) ──────────────────────────
    lastNudgeSentAt: { type: Date },
    nudgeCount:      { type: Number, default: 0 },
  },
  {
    timestamps:  true,
    collection:  "placementprofiles",
    versionKey:  false,
  }
);

// ── Compound indexes for admin queries ────────────────────────────────────
placementProfileSchema.index({ crmStage: 1, createdAt: -1 });
placementProfileSchema.index({ dropoutRiskScore: -1, lastActiveAt: 1 });
placementProfileSchema.index({ premiumPlacement: 1, crmStage: 1 });

// ── Virtuals ──────────────────────────────────────────────────────────────
placementProfileSchema.virtual("readinessTotal").get(function () {
  return this.readiness?.total ?? 0;
});

// ── Guard array lengths on save ───────────────────────────────────────────
placementProfileSchema.pre("save", function (next) {
  if (this.appliedJobs?.length > 100) this.appliedJobs = this.appliedJobs.slice(-100);
  if (this.docs?.certificates?.length > 10) this.docs.certificates = this.docs.certificates.slice(-10);
  if (this.stageHistory?.length > 50) this.stageHistory = this.stageHistory.slice(-50);
  next();
});

export default mongoose.models.PlacementProfile ||
  mongoose.model("PlacementProfile", placementProfileSchema);
