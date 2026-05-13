/**
 * models/PlacementApplication.js
 * ──────────────────────────────────────────────────────────────────────────
 * Tracks every student application against a PlacementJob.
 *
 * Architecture notes:
 *  • hrId is denormalized from the parent job so the ATS dashboard query
 *    is a single indexed scan with NO join: { hrId, jobId }.
 *  • examScore is captured at apply-time from the student's PlacementProfile
 *    so the HR can see skill signal even if the student re-tests later.
 *  • statusUpdatedAt drives the nudge cooldown: the service checks this
 *    field to avoid re-sending the same status notification.
 *  • 1GB VPS note: compound index (jobId + status) lets the Kanban board
 *    query be served from the index without a full collection scan.
 */

import mongoose from "mongoose";

const APPLICATION_STATUSES = ["applied", "shortlisted", "interviewed", "hired", "rejected"];

const placementApplicationSchema = new mongoose.Schema(
  {
    // ── Core references ───────────────────────────────────────────────────
    jobId:     { type: mongoose.Schema.Types.ObjectId, ref: "PlacementJob", required: true, index: true },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: "User",         required: true },

    // Denormalized from the parent job — avoids a join on every ATS query.
    hrId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },

    // ── Skill signal ──────────────────────────────────────────────────────
    // Captured at apply-time from PlacementProfile.readiness.total or a
    // specific category score if the job has requiredTestCategory set.
    examScore: { type: Number, min: 0, max: 100, default: 0 },

    // ── ATS pipeline status ───────────────────────────────────────────────
    status: {
      type:    String,
      enum:    APPLICATION_STATUSES,
      default: "applied",
      index:   true,
    },

    // Timestamp of last status change; used to gate nudge re-sends.
    statusUpdatedAt: { type: Date, default: Date.now },

    // Optional HR note attached to the stage move.
    note: { type: String, trim: true, maxlength: 1000 },

    // Tracks whether the student's push notification was sent for current status.
    nudgeSent: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: "placementapplications",
    versionKey: false,
  }
);

// Primary ATS query: all applications for a job, grouped by status
placementApplicationSchema.index({ jobId: 1, status: 1 });
// HR dashboard: all applications across all jobs posted by this HR
placementApplicationSchema.index({ hrId: 1, status: 1 });
// Prevent duplicate applications per student per job
placementApplicationSchema.index({ jobId: 1, studentId: 1 }, { unique: true });

export default mongoose.models.PlacementApplication ||
  mongoose.model("PlacementApplication", placementApplicationSchema);
