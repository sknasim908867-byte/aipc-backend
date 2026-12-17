/**
 * Map user-entered targetExam strings to a canonical batch key.
 * Custom / "Others:" exams pass through unchanged (trimmed).
 */
import { ALL_EXAMS } from "../data/indianExams.js";

const CANONICAL = ALL_EXAMS.map((e) => ({ raw: e, key: slug(e) }));
const BY_KEY = new Map(CANONICAL.map((c) => [c.key, c.raw]));

function slug(s) {
    return String(s || "")
        .toLowerCase()
        .replace(/^others:\s*/i, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function stripOthers(s) {
    return String(s || "")
        .trim()
        .replace(/^others:\s*/i, "")
        .trim();
}

/**
 * @param {string} raw — value from user.targetExams[]
 * @returns {string} canonical exam name for batch grouping, or "" if empty
 */
export function normalizeExamName(raw) {
    const cleaned = stripOthers(raw);
    if (!cleaned) return "";

    const exact = ALL_EXAMS.find((e) => e === cleaned);
    if (exact) return exact;

    const lower = cleaned.toLowerCase();
    const ci = ALL_EXAMS.find((e) => e.toLowerCase() === lower);
    if (ci) return ci;

    const sk = slug(cleaned);
    if (BY_KEY.has(sk)) return BY_KEY.get(sk);

    // Prefix: "SSC CGL" → "SSC CGL (Combined Graduate Level)"
    let best = null;
    let bestLen = 0;
    for (const c of CANONICAL) {
        if (c.key.startsWith(sk) || sk.startsWith(c.key)) {
            const len = Math.min(c.key.length, sk.length);
            if (len > bestLen) {
                bestLen = len;
                best = c.raw;
            }
        }
    }
    if (best && bestLen >= 4) return best;

    // Abbreviation aliases
    const ALIASES = {
        "ssc cgl": "SSC CGL (Combined Graduate Level)",
        "ssc chsl": "SSC CHSL (10+2 Level)",
        "ssc mts": "SSC MTS (Multi Tasking Staff)",
        "rrb group d": "RRB Group D",
        "railway group d": "RRB Group D",
        "rrb ntpc": "RRB NTPC (Non-Technical Popular Categories)",
        "ibps po": "IBPS PO",
        "ibps clerk": "IBPS Clerk",
        "sbi po": "SBI PO (Probationary Officer)",
        "upsc cse": "UPSC CSE (IAS/IPS/IFS)",
        "neet ug": "NEET UG (MBBS / BDS)",
    };
    if (ALIASES[sk]) return ALIASES[sk];

    return cleaned;
}

function firstProfileTargetExam(user) {
    const csv = user?.profile?.targetExam;
    if (!csv || typeof csv !== "string") return "";
    const first = csv.split(",").map((s) => s.trim()).find(Boolean);
    return first ? normalizeExamName(first) : "";
}

/** User's default exam for push — targetExams[0] first, then profile.targetExam CSV. */
export function primaryTargetExam(user) {
    const arr = user?.targetExams;
    if (Array.isArray(arr) && arr.length) {
        const fromArr = normalizeExamName(arr[0]);
        if (fromArr) return fromArr;
    }
    return firstProfileTargetExam(user);
}
