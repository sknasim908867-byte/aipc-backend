/**
 * Full push AI pipeline test — run on server: node scripts/test-push-ai-full.mjs
 */
import dotenv from "dotenv";
dotenv.config();

const results = [];
const pass = (name, detail) => {
    results.push({ ok: true, name, detail });
    console.log("PASS:", name, "-", detail);
};
const fail = (name, detail) => {
    results.push({ ok: false, name, detail });
    console.log("FAIL:", name, "-", detail);
};

console.log("=== AIPC PUSH AI FULL TEST ===");
console.log("Date:", new Date().toISOString());

const paidKey = !!(process.env.GEMINI_IMAGE_KEY || process.env.GEMINI_PAID_KEY);
if (paidKey) pass("Paid Gemini key", "GEMINI_IMAGE_KEY set");
else fail("Paid Gemini key", "missing");

try {
    const { fetchExamInternetBrief, isLowQualityHook } = await import("../services/examInternetBriefService.js");
    const { todayIST } = await import("../services/studyJourney/studyJourneyUtils.js");
    const dk = todayIST();
    const exam = "SSC CHSL (10+2 Level)";
    const brief = await fetchExamInternetBrief(exam, dk + "-fulltest");
    const hook = brief.hookVariants?.[0]?.hook || "";
    if (brief.hookVariants?.length >= 2 && !isLowQualityHook(hook)) {
        pass("Exam brief", "provider=" + brief.provider + " hooks=" + brief.hookVariants.length + " sample=" + hook.slice(0, 60));
    } else {
        fail("Exam brief", "provider=" + brief.provider + " hook=" + hook.slice(0, 60));
    }
} catch (e) {
    fail("Exam brief", e.message);
}

try {
    const { generateDailyPushBanner } = await import("../services/pushBannerImageService.js");
    const exam2 = "RRB Group D";
    const r1 = await generateDailyPushBanner(exam2, "RRB Group D admit card update");
    const r2 = await generateDailyPushBanner(exam2, "RRB Group D admit card update");
    const imgOk = r1.source === "gemini" && r1.imageUrl?.includes("r2.dev");
    const cacheOk = r2.cached === true || r2.source === "cached";
    if (imgOk) pass("Image generation", "source=" + r1.source + " R2=yes");
    else fail("Image generation", "source=" + r1.source);
    if (cacheOk) pass("Image cache", "2nd cached=" + r2.cached + " source=" + r2.source);
    else fail("Image cache", "2nd not cached source=" + r2.source);
} catch (e) {
    fail("Image gen/cache", e.message);
}

try {
    const { getPushAiUsageStats } = await import("../services/pushAiUsageTracker.js");
    const stats = await getPushAiUsageStats(1);
    const t = stats.totals;
    if (t.paidGeminiConfigured) {
        pass("Usage tracker", "images=" + t.imageOk + " briefs=" + t.briefCalls + " tokens=" + t.tokens + " cost=INR" + t.costInr);
    } else {
        fail("Usage tracker", JSON.stringify(t));
    }
} catch (e) {
    fail("Usage tracker", e.message);
}

try {
    const mongoose = (await import("mongoose")).default;
    await mongoose.connect(process.env.MONGO_URI);
    const DailyExamPushBatch = (await import("../models/DailyExamPushBatch.js")).default;
    const { todayIST } = await import("../services/studyJourney/studyJourneyUtils.js");
    const { fetchExamInternetBrief } = await import("../services/examInternetBriefService.js");
    const { generateDailyPushBanner } = await import("../services/pushBannerImageService.js");
    const { buildPushCopyFromTemplate, pickUserRotation } = await import("../services/dailyExamPushCopy.js");
    const dk = todayIST();
    const exam3 = "UPSC NDA & NA";
    const br = await fetchExamInternetBrief(exam3, dk);
    const bn = await generateDailyPushBanner(exam3, br.hookVariants?.[0]?.headline);
    await DailyExamPushBatch.findOneAndUpdate(
        { dateKey: dk, examName: exam3 },
        {
            dateKey: dk,
            examName: exam3,
            hookVariants: br.hookVariants,
            headline: br.hookVariants?.[0]?.headline,
            newsHook: br.hookVariants?.[0]?.hook,
            imageUrl: bn.imageUrl,
            internetProvider: br.provider,
            internetVerified: br.verified,
            aiProvider: bn.source,
        },
        { upsert: true },
    );
    const batch = await DailyExamPushBatch.findOne({ dateKey: dk, examName: exam3 }).lean();
    const mockUser = { name: "Test User", targetExams: [exam3], preferredLanguage: "English" };
    const rot = pickUserRotation("testuid", dk, -1, -1, batch.hookVariants || []);
    const copy = buildPushCopyFromTemplate(mockUser, batch, rot);
    const copyOk = copy.title?.length > 10 && copy.body?.length > 10 && !copy.body.includes("notification India");
    if (batch?.imageUrl && batch?.hookVariants?.length && copyOk) {
        pass("Mongo batch + copy", "title=" + copy.title.slice(0, 50) + " ai=" + batch.aiProvider);
    } else {
        fail("Mongo batch + copy", "title=" + copy.title + " body=" + copy.body?.slice(0, 40));
    }
    await mongoose.disconnect();
} catch (e) {
    fail("Mongo batch + copy", e.message);
}

try {
    const fs = await import("fs");
    const pn = fs.readFileSync(new URL("../services/pushNotification.js", import.meta.url), "utf8");
    if (pn.includes("exam_daily_update")) pass("Rich push type", "exam_daily_update enabled");
    else fail("Rich push type", "missing");
} catch (e) {
    fail("Rich push type", e.message);
}

try {
    const fs = await import("fs");
    const nc = fs.readFileSync(new URL("../controllers/notificationController.js", import.meta.url), "utf8");
    if (nc.includes("pushAiUsage7d")) pass("Admin stats API", "pushAiUsage7d in notificationController");
    else fail("Admin stats API", "pushAiUsage7d missing");
} catch (e) {
    fail("Admin stats API", e.message);
}

try {
    const { execSync } = await import("child_process");
    const pm2 = execSync("pm2 jlist 2>/dev/null", { encoding: "utf8" });
    const apps = JSON.parse(pm2);
    const be = apps.find((a) => a.name === "aipc-backend");
    if (be?.pm2_env?.status === "online") pass("Backend PM2", "online");
    else fail("Backend PM2", be?.pm2_env?.status || "not found");
} catch (e) {
    fail("Backend PM2", e.message);
}

console.log("\n=== SUMMARY ===");
const ok = results.filter((r) => r.ok).length;
const bad = results.filter((r) => !r.ok).length;
console.log("Passed:", ok + "/" + results.length, " Failed:", bad);
results.filter((r) => !r.ok).forEach((r) => console.log("  X", r.name, r.detail));
process.exit(bad > 0 ? 1 : 0);
