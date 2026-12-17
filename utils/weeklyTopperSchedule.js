/**
 * Weekly Topper calendar (IST):
 *   Mon–Sat  → live MCQ/XP counting for leaderboard
 *   Sunday   → frozen Mon–Sat final standings (no Sunday activity counted)
 *   Monday   → fresh week starts at zero
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function toISTDate(refDate = new Date()) {
    return new Date(refDate.getTime() + IST_OFFSET_MS);
}

function dateKeyFromIST(d) {
    return d.toISOString().slice(0, 10);
}

function parseDateKey(key) {
    const [y, m, day] = String(key || "").split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, day));
}

function addDays(d, days) {
    const next = new Date(d.getTime());
    next.setUTCDate(next.getUTCDate() + days);
    return next;
}

function endOfISTDay(d) {
    const end = new Date(d.getTime());
    end.setUTCHours(23, 59, 59, 999);
    return end;
}

function startOfISTDay(d) {
    const start = new Date(d.getTime());
    start.setUTCHours(0, 0, 0, 0);
    return start;
}

/**
 * @param {Date} [refDate]
 * @returns {{
 *   dateKeys: string[],
 *   mondayKey: string,
 *   saturdayKey: string,
 *   todayKey: string,
 *   phase: 'counting' | 'final',
 *   countingOpen: boolean,
 *   countingEndsAt: string,
 *   weekResetsAt: string,
 *   period: 'mon_sat_week',
 * }}
 */
export function getWeeklyTopperWindow(refDate = new Date()) {
    const ist = toISTDate(refDate);
    const todayKey = dateKeyFromIST(ist);
    const dayOfWeek = ist.getUTCDay(); // 0 Sun … 6 Sat (IST wall clock)

    const mondayDate = dayOfWeek === 0
        ? addDays(ist, -6)
        : addDays(ist, -(dayOfWeek - 1));
    const saturdayDate = addDays(mondayDate, 5);

    const mondayKey = dateKeyFromIST(mondayDate);
    const saturdayKey = dateKeyFromIST(saturdayDate);

    const endCountDate = dayOfWeek === 0 ? saturdayDate : ist;
    const endCountKey = dateKeyFromIST(endCountDate);

    const dateKeys = [];
    let cursor = startOfISTDay(mondayDate);
    const end = startOfISTDay(parseDateKey(endCountKey));
    while (cursor.getTime() <= end.getTime()) {
        dateKeys.push(dateKeyFromIST(cursor));
        cursor = addDays(cursor, 1);
    }

    const nextMondayDate = dayOfWeek === 0
        ? addDays(ist, 1)
        : addDays(ist, 8 - dayOfWeek);

    const countingEndsAt = endOfISTDay(saturdayDate).toISOString();
    const weekResetsAt = startOfISTDay(nextMondayDate).toISOString();

    return {
        dateKeys,
        mondayKey,
        saturdayKey,
        todayKey,
        phase: dayOfWeek === 0 ? "final" : "counting",
        countingOpen: dayOfWeek >= 1 && dayOfWeek <= 6,
        countingEndsAt,
        weekResetsAt,
        period: "mon_sat_week",
    };
}

/** API-safe subset for clients (countdown + labels). */
export function getWeeklyTopperScheduleMeta(refDate = new Date()) {
    const w = getWeeklyTopperWindow(refDate);
    return {
        phase: w.phase,
        countingOpen: w.countingOpen,
        mondayKey: w.mondayKey,
        saturdayKey: w.saturdayKey,
        todayKey: w.todayKey,
        countingEndsAt: w.countingEndsAt,
        weekResetsAt: w.weekResetsAt,
        period: w.period,
    };
}
