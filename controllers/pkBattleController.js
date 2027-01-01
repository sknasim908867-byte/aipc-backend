/**
 * ======================================================================================
 * ⚔️  PK BATTLE CONTROLLER
 * ======================================================================================
 * Endpoints consumed by aipc-app/app/(tabs)/challenges.jsx → BattleAPI:
 *
 *   GET  /pk-battles/pending       → pending requests sent to / from the user
 *   GET  /pk-battles/history       → completed battles for the user
 *   POST /pk-battles/request       → send a battle request to an opponent
 *   POST /pk-battles/:id/accept    → opponent accepts a pending request
 *   POST /pk-battles/:id/decline   → opponent declines a pending request
 * ======================================================================================
 */

import mongoose from "mongoose";
import PkBattle from "../models/PkBattle.js";
import User     from "../models/userModel.js";
import { serror } from "../utils/structuredLog.js";
import { applyPkBattleScore, shapePkOutcome } from "../utils/pkBattleOutcome.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

const toObjectId = (id) => {
    try { return new mongoose.Types.ObjectId(id); }
    catch { return null; }
};

/** Minimal user projection for opponent cards */
const USER_FIELDS = "name username photoUrl avatar";

/**
 * Shape a PkBattle document into the format expected by PendingBattleRow.
 * Adds `direction` ("incoming" | "outgoing") from the perspective of `meId`.
 */
function shapePending(battle, meId) {
    const isChallenger = battle.challenger._id.toString() === meId.toString();
    const opponent     = isChallenger ? battle.opponent : battle.challenger;

    return {
        _id:       battle._id,
        direction: isChallenger ? "outgoing" : "incoming",
        status:    battle.status,
        bankId:    battle.bankId?._id
            ? String(battle.bankId._id)
            : battle.bankId
                ? String(battle.bankId)
                : null,
        opponent: {
            _id:    opponent._id,
            name:   opponent.name || opponent.username || "Student",
            avatar: opponent.photoUrl || opponent.avatar || null,
        },
        createdAt: battle.createdAt,
        expiresAt: battle.expiresAt,
    };
}

/**
 * Shape a completed battle for BattleHistoryRow.
 * Returns `myScore`, `opponentScore`, and `result` ("win" | "loss" | "draw").
 */
function shapeHistory(battle, meId) {
    const isChallenger = battle.challenger._id.toString() === meId.toString();
    const opponent     = isChallenger ? battle.opponent : battle.challenger;

    const myScore       = isChallenger ? battle.challengerScore : battle.opponentScore;
    const opponentScore = isChallenger ? battle.opponentScore   : battle.challengerScore;

    let result = "draw";
    if (battle.winner === "challenger") result = isChallenger ? "win" : "loss";
    if (battle.winner === "opponent")   result = isChallenger ? "loss" : "win";

    return {
        _id: battle._id,
        opponent: {
            _id:    opponent._id,
            name:   opponent.name || opponent.username || "Opponent",
            avatar: opponent.photoUrl || opponent.avatar || null,
        },
        myScore,
        opponentScore,
        result,
        createdAt: battle.createdAt,
    };
}

// ── CONTROLLERS ───────────────────────────────────────────────────────────────

/**
 * GET /pk-battles/pending
 * Returns all pending battle requests involving the authenticated user,
 * enriched with `direction` so the UI can render "incoming" vs "outgoing".
 */
export async function getPendingBattles(req, res) {
    try {
        const meId = req.user._id;

        const battles = await PkBattle.find({
            $or: [{ challenger: meId }, { opponent: meId }],
            status: { $in: ["pending", "active"] },
        })
            .sort({ createdAt: -1 })
            .limit(50)
            .populate("challenger", USER_FIELDS)
            .populate("opponent",   USER_FIELDS)
            .lean();

        return res.json({
            success: true,
            pending: battles.map((b) => shapePending(b, meId)),
        });
    } catch (err) {
        serror("pkBattleController", "getPendingBattles", err, { userId: String(req.user?._id ?? "") });
        return res.status(500).json({ success: false, message: "Server error." });
    }
}

/**
 * GET /pk-battles/history
 * Returns completed (and declined/cancelled) battles for the authenticated user.
 */
export async function getBattleHistory(req, res) {
    try {
        const meId = req.user._id;
        const page  = Math.max(1, parseInt(req.query.page)  || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 20);
        const skip  = (page - 1) * limit;

        const battles = await PkBattle.find({
            $or: [{ challenger: meId }, { opponent: meId }],
            status: { $in: ["completed", "declined", "cancelled"] },
        })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate("challenger", USER_FIELDS)
            .populate("opponent",   USER_FIELDS)
            .lean();

        return res.json({
            success: true,
            history: battles.map((b) => shapeHistory(b, meId)),
            page,
        });
    } catch (err) {
        serror("pkBattleController", "getBattleHistory", err, { userId: String(req.user?._id ?? "") });
        return res.status(500).json({ success: false, message: "Server error." });
    }
}

/**
 * POST /pk-battles/request
 * Body: { opponentId, bankId }
 * Sends a new battle request from the authenticated user to the opponent.
 */
export async function requestBattle(req, res) {
    try {
        const meId       = req.user._id;
        const { opponentId, bankId } = req.body;

        if (!opponentId || !bankId) {
            return res.status(400).json({
                success: false,
                message: "opponentId and bankId are required.",
            });
        }

        const opponentOid = toObjectId(opponentId);
        const bankOid     = toObjectId(bankId);

        if (!opponentOid || !bankOid) {
            return res.status(400).json({ success: false, message: "Invalid IDs." });
        }

        if (opponentOid.toString() === meId.toString()) {
            return res.status(400).json({
                success: false,
                message: "You cannot challenge yourself.",
            });
        }

        // Prevent duplicate pending request between same pair
        const existing = await PkBattle.findOne({
            $or: [
                { challenger: meId, opponent: opponentOid },
                { challenger: opponentOid, opponent: meId },
            ],
            status: "pending",
        }).lean();

        if (existing) {
            return res.status(409).json({
                success: false,
                message: "A pending battle already exists between you two.",
            });
        }

        const opponent = await User.findById(opponentOid).select(USER_FIELDS).lean();
        if (!opponent) {
            return res.status(404).json({ success: false, message: "Opponent not found." });
        }

        const battle = await PkBattle.create({
            challenger: meId,
            opponent:   opponentOid,
            bankId:     bankOid,
        });

        return res.status(201).json({ success: true, battle });
    } catch (err) {
        serror("pkBattleController", "requestBattle", err, { userId: String(req.user?._id ?? "") });
        return res.status(500).json({ success: false, message: "Server error." });
    }
}

/**
 * POST /pk-battles/:id/accept
 * Only the opponent of the pending battle may accept.
 * Uses atomic findOneAndUpdate to eliminate TOCTOU race and extra round-trip.
 */
export async function acceptBattle(req, res) {
    try {
        const meId      = req.user._id;
        const battleOid = toObjectId(req.params.id);

        if (!battleOid) {
            return res.status(400).json({ success: false, message: "Invalid battle ID." });
        }

        const populated = await PkBattle.findOneAndUpdate(
            { _id: battleOid, opponent: meId, status: "pending" },
            { $set: { status: "active", acceptedAt: new Date() } },
            { new: true },
        )
            .populate("challenger", USER_FIELDS)
            .populate("opponent", USER_FIELDS)
            .lean();

        if (!populated) {
            const existing = await PkBattle.findById(battleOid).select("opponent status").lean();
            if (!existing) {
                return res.status(404).json({ success: false, message: "Battle not found." });
            }
            if (existing.opponent.toString() !== meId.toString()) {
                return res.status(403).json({
                    success: false,
                    message: "Only the challenged player can accept.",
                });
            }
            return res.status(400).json({
                success: false,
                message: `Cannot accept a battle with status "${existing.status}".`,
            });
        }

        return res.json({
            success: true,
            battle: populated,
            bankId: String(populated.bankId),
        });
    } catch (err) {
        serror("pkBattleController", "acceptBattle", err, { userId: String(req.user?._id ?? ""), battleId: req.params?.id });
        return res.status(500).json({ success: false, message: "Server error." });
    }
}

/**
 * POST /pk-battles/:id/decline
 * Only the opponent of the pending battle may decline.
 */
export async function declineBattle(req, res) {
    try {
        const meId      = req.user._id;
        const battleOid = toObjectId(req.params.id);

        if (!battleOid) {
            return res.status(400).json({ success: false, message: "Invalid battle ID." });
        }

        const updated = await PkBattle.findOneAndUpdate(
            { _id: battleOid, opponent: meId, status: "pending" },
            { $set: { status: "declined" } },
            { new: true },
        )
            .select("_id")
            .lean();

        if (!updated) {
            const existing = await PkBattle.findById(battleOid).select("opponent status").lean();
            if (!existing) {
                return res.status(404).json({ success: false, message: "Battle not found." });
            }
            if (existing.opponent.toString() !== meId.toString()) {
                return res.status(403).json({
                    success: false,
                    message: "Only the challenged player can decline.",
                });
            }
            return res.status(400).json({
                success: false,
                message: `Cannot decline a battle with status "${existing.status}".`,
            });
        }

        return res.json({ success: true });
    } catch (err) {
        serror("pkBattleController", "declineBattle", err, { userId: String(req.user?._id ?? ""), battleId: req.params?.id });
        return res.status(500).json({ success: false, message: "Server error." });
    }
}

/**
 * POST /pk-battles/:id/submit
 * Body: { score: number }
 * Records the caller's exam score; completes the duel when both players have submitted.
 */
export async function submitBattleResult(req, res) {
    try {
        const meId      = req.user._id;
        const battleOid = toObjectId(req.params.id);
        const score     = req.body?.score;

        if (!battleOid) {
            return res.status(400).json({ success: false, message: "Invalid battle ID." });
        }

        const battle = await PkBattle.findById(battleOid);
        if (!battle) {
            return res.status(404).json({ success: false, message: "Battle not found." });
        }

        const applied = applyPkBattleScore(battle.toObject(), meId, score);
        if (!applied.ok) {
            const status = applied.code === "FORBIDDEN" ? 403
                : applied.code === "ALREADY_SUBMITTED" ? 409
                : 400;
            return res.status(status).json({ success: false, message: applied.message });
        }

        const next = applied.battle;
        battle.challengerScore = next.challengerScore;
        battle.opponentScore   = next.opponentScore;
        battle.winner          = next.winner;
        battle.status          = next.status;
        battle.completedAt     = next.completedAt ?? battle.completedAt;
        await battle.save();

        const populated = await PkBattle.findById(battle._id)
            .populate("challenger", USER_FIELDS)
            .populate("opponent", USER_FIELDS)
            .lean();

        const outcome = shapePkOutcome(populated, meId);

        return res.json({
            success: true,
            battle:  populated,
            outcome,
        });
    } catch (err) {
        serror("pkBattleController", "submitBattleResult", err, {
            userId:   String(req.user?._id ?? ""),
            battleId: req.params?.id,
        });
        return res.status(500).json({ success: false, message: "Server error." });
    }
}
