import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const { default: User } = await import("../models/userModel.js");
const { getDashboard } = await import("../services/studyJourney/studyJourneyService.js");

await mongoose.connect(process.env.MONGO_URI);

const user = await User.findOne().select("_id name").lean();
if (!user) {
    console.log(JSON.stringify({ ok: false, error: "NO_USER" }));
    process.exit(1);
}

try {
    const data = await getDashboard(user._id);
    console.log(JSON.stringify({
        ok: true,
        user: user.name,
        enabled: data.enabled,
        hasToday: Boolean(data.today),
        dailyGoal: data.today?.dailyGoal ?? null,
        leagueRows: data.league?.rows?.length ?? 0,
        liveCount: data.liveCount ?? 0,
        message: data.message || null,
    }));
} catch (e) {
    console.log(JSON.stringify({
        ok: false,
        error: e?.message || String(e),
    }));
    process.exitCode = 1;
} finally {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
}
