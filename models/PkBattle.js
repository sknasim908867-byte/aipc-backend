/**
 * ======================================================================================
 * ⚔️  PK BATTLE MODEL
 * ======================================================================================
 * A 1-v-1 exam duel between two students.
 *
 * Lifecycle:
 *   challenger sends request  → status = "pending"
 *   opponent accepts          → status = "active"   (battle starts in live-server)
 *   both submit scores        → status = "completed"
 *   opponent declines         → status = "declined"
 *   challenger cancels        → status = "cancelled"
 *
 * Scores are written back by the live-server (or result submission webhook)
 * once both players finish.
 * ======================================================================================
 */

import mongoose from "mongoose";

const pkBattleSchema = new mongoose.Schema(
    {
        // ── PARTICIPANTS ──────────────────────────────────────────────────────────
        challenger: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        opponent: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },

        // ── QUESTION BANK used for this duel ─────────────────────────────────────
        bankId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "QuestionBank",
            required: true,
        },

        // ── STATUS ────────────────────────────────────────────────────────────────
        status: {
            type: String,
            enum: ["pending", "active", "completed", "declined", "cancelled"],
            default: "pending",
            index: true,
        },

        // ── SCORES (filled in when completed) ────────────────────────────────────
        challengerScore: { type: Number, default: null },
        opponentScore:   { type: Number, default: null },

        // ── WINNER (null until completed; "draw" if tied) ─────────────────────────
        winner: {
            type: String,
            enum: ["challenger", "opponent", "draw", null],
            default: null,
        },

        // ── TIMING ───────────────────────────────────────────────────────────────
        acceptedAt:   { type: Date, default: null },
        completedAt:  { type: Date, default: null },

        // Auto-expire pending requests after 48 h so they don't pile up
        expiresAt: {
            type: Date,
            default: () => new Date(Date.now() + 48 * 60 * 60 * 1000),
        },
    },
    {
        timestamps: true,
        toJSON:   { virtuals: true },
        toObject: { virtuals: true },
    }
);

// ── INDEXES ───────────────────────────────────────────────────────────────────

// Fast lookup: "give me all battles where I am challenger OR opponent"
pkBattleSchema.index({ challenger: 1, status: 1, createdAt: -1 });
pkBattleSchema.index({ opponent: 1,   status: 1, createdAt: -1 });

// TTL: auto-delete expired pending requests
pkBattleSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const PkBattle =
    mongoose.models.PkBattle || mongoose.model("PkBattle", pkBattleSchema);

export default PkBattle;
