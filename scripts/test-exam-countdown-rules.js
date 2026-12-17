/**
 * Quick sanity checks for exam countdown expiry + report threshold helpers.
 * Run: node scripts/test-exam-countdown-rules.js
 */
import {
    EXAM_COUNTDOWN_REPORT_HIDE_AT,
    examCountdownEndMs,
    isExamCountdownActive,
    isExamCountdownRow,
} from "../services/examCountdownService.js";

const now = Date.parse("2026-05-24T12:00:00.000Z");
const future = new Date(now + 86400000).toISOString();
const past = new Date(now - 3600000).toISOString();

const cases = [
    {
        name: "regular post stays visible",
        row: { type: "image" },
        expect: true,
    },
    {
        name: "future exam alert active",
        row: { type: "exam_countdown", expiresAt: future },
        expect: true,
    },
    {
        name: "past exam alert inactive",
        row: { type: "exam_countdown", expiresAt: past },
        expect: false,
    },
    {
        name: "feed card past exam inactive",
        row: { feedCardType: "exam_countdown", metadata: { examDate: past } },
        expect: false,
    },
];

let failed = 0;
for (const c of cases) {
    const got = isExamCountdownActive(c.row, now);
    const ok = got === c.expect;
    console.log(`${ok ? "PASS" : "FAIL"} — ${c.name} (got ${got}, want ${c.expect})`);
    if (!ok) failed += 1;
}

console.log(`\nReport hide threshold: ${EXAM_COUNTDOWN_REPORT_HIDE_AT} unique reports`);
console.log(`isExamCountdownRow(image): ${isExamCountdownRow({ type: "image" }, now)}`);
console.log(`examCountdownEndMs sample: ${examCountdownEndMs({ expiresAt: past }, now)}`);

if (failed > 0) {
    console.error(`\n${failed} test(s) failed`);
    process.exit(1);
}
console.log("\nAll helper checks passed.");
