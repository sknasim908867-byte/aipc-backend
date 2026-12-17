/**
 * Pure PK battle score / winner logic (unit-tested from aipc-app/scripts).
 */

export function resolveBattleRole(battle, userId) {
    const uid = String(userId ?? "");
    if (!uid || !battle) return null;
    const challenger = String(battle.challenger?._id ?? battle.challenger ?? "");
    const opponent = String(battle.opponent?._id ?? battle.opponent ?? "");
    if (uid === challenger) return "challenger";
    if (uid === opponent) return "opponent";
    return null;
}

export function applyPkBattleScore(battle, userId, score) {
    const role = resolveBattleRole(battle, userId);
    if (!role) {
        return { ok: false, code: "FORBIDDEN", message: "You are not part of this battle." };
    }
    if (battle.status !== "active") {
        return { ok: false, code: "INVALID_STATUS", message: `Battle status is "${battle.status}".` };
    }
    const n = Number(score);
    if (!Number.isFinite(n) || n < 0) {
        return { ok: false, code: "INVALID_SCORE", message: "A non-negative numeric score is required." };
    }

    const next = { ...battle };
    if (role === "challenger") {
        if (next.challengerScore != null) {
            return { ok: false, code: "ALREADY_SUBMITTED", message: "You already submitted your score." };
        }
        next.challengerScore = n;
    } else {
        if (next.opponentScore != null) {
            return { ok: false, code: "ALREADY_SUBMITTED", message: "You already submitted your score." };
        }
        next.opponentScore = n;
    }

    if (next.challengerScore != null && next.opponentScore != null) {
        const c = next.challengerScore;
        const o = next.opponentScore;
        if (c > o) next.winner = "challenger";
        else if (o > c) next.winner = "opponent";
        else next.winner = "draw";
        next.status = "completed";
        next.completedAt = new Date();
    }

    return { ok: true, battle: next, role };
}

export function shapePkOutcome(battle, userId) {
    const role = resolveBattleRole(battle, userId);
    const isChallenger = role === "challenger";
    const myScore = isChallenger ? battle.challengerScore : battle.opponentScore;
    const opponentScore = isChallenger ? battle.opponentScore : battle.challengerScore;

    let result = "pending";
    if (battle.status === "completed" && battle.winner) {
        if (battle.winner === "draw") result = "draw";
        else if (battle.winner === "challenger") result = isChallenger ? "win" : "loss";
        else result = isChallenger ? "loss" : "win";
    }

    let myRank = null;
    let opponentRank = null;
    if (battle.status === "completed" && myScore != null && opponentScore != null) {
        if (myScore > opponentScore) {
            myRank = 1;
            opponentRank = 2;
        } else if (myScore < opponentScore) {
            myRank = 2;
            opponentRank = 1;
        } else {
            myRank = 1;
            opponentRank = 1;
        }
    }

    return {
        myScore,
        opponentScore,
        result,
        myRank,
        opponentRank,
        completed: battle.status === "completed",
        waitingForOpponent:
            battle.status === "active"
            && (isChallenger ? battle.opponentScore == null : battle.challengerScore == null),
    };
}
