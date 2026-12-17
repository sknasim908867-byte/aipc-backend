/**
 * Test exam coverage: only user-backed exams get internet brief calls.
 * Usage:
 *   node scripts/test-exam-coverage.mjs           # list only
 *   node scripts/test-exam-coverage.mjs --fetch   # fetch brief for each user-backed exam
 */
import "dotenv/config";
import mongoose from "mongoose";
import { ALL_EXAMS } from "../data/indianExams.js";
import { normalizeExamName } from "../utils/examNameNormalize.js";
import { collectExamsWithPushUsers } from "../services/dailyExamPushService.js";
import { fetchExamInternetBrief } from "../services/examInternetBriefService.js";
import { todayIST } from "../services/studyJourney/studyJourneyUtils.js";

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) {
    console.error("No MONGODB_URI");
    process.exit(1);
}

const doFetch = process.argv.includes("--fetch");
const dateKey = todayIST();

await mongoose.connect(uri);

const examCounts = await collectExamsWithPushUsers();
const userBacked = [...examCounts.entries()].sort((a, b) => b[1] - a[1]);
const userBackedSet = new Set(userBacked.map(([e]) => e));

const noUserExams = ALL_EXAMS.filter((e) => !userBackedSet.has(normalizeExamName(e)));

console.log("=== AIPC Exam Coverage Report ===");
console.log(`App catalog exams : ${ALL_EXAMS.length}`);
console.log(`Exams WITH users  : ${userBacked.length} (internet brief WILL run)`);
console.log(`Exams NO users    : ${noUserExams.length} (internet brief SKIPPED)`);
console.log("");

console.log("--- User-backed exams ---");
for (const [exam, count] of userBacked) {
    console.log(`  ✓ ${exam} — ${count} user(s)`);
}

if (noUserExams.length && noUserExams.length <= 15) {
    console.log("\n--- Sample exams with NO users (skipped) ---");
    for (const e of noUserExams.slice(0, 10)) {
        console.log(`  · ${e}`);
    }
} else if (noUserExams.length) {
    console.log(`\n--- ${noUserExams.length} app exams have zero push users (all skipped) ---`);
}

if (doFetch && userBacked.length) {
    console.log("\n--- Fetching internet brief (user-backed only) ---");
    const results = [];
    for (const [exam] of userBacked) {
        const t0 = Date.now();
        const brief = await fetchExamInternetBrief(exam, dateKey);
        const ms = Date.now() - t0;
        results.push({
            exam,
            provider: brief.provider,
            verified: brief.verified,
            hooks: brief.hookVariants?.length || 0,
            ms,
        });
        console.log(
            `  ${brief.verified ? "✓" : "○"} ${exam} | ${brief.provider} | hooks=${brief.hookVariants?.length || 0} | ${ms}ms`,
        );
        await new Promise((r) => setTimeout(r, 200));
    }

    const failed = results.filter((r) => !r.hooks);
    console.log("\n--- Summary ---");
    console.log(`Fetched: ${results.length}, with hooks: ${results.length - failed.length}, empty: ${failed.length}`);
    if (failed.length) {
        console.log("Empty brief:", failed.map((r) => r.exam).join(", "));
    }
}

await mongoose.disconnect();
process.exit(0);
