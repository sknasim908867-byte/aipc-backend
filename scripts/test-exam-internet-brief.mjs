import "dotenv/config";
import { fetchExamInternetBrief } from "../services/examInternetBriefService.js";
import { todayIST } from "../services/studyJourney/studyJourneyUtils.js";

const exam = process.argv[2] || "SSC CGL";
const dateKey = todayIST();

console.log(`Fetching internet brief: ${exam} (${dateKey})…`);
const r = await fetchExamInternetBrief(exam, dateKey);
console.log(JSON.stringify({
    provider: r.provider,
    verified: r.verified,
    count: r.hookVariants?.length,
    hooks: (r.hookVariants || []).map((v) => ({
        angle: v.angle,
        headline: v.headline,
        hook: v.hook?.slice(0, 100),
        source: v.sourceHint,
    })),
}, null, 2));
