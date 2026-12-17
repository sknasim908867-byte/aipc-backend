/**
 * Low-token push copy — template rotation by language, no per-user LLM.
 */
import { resolveUserPushLanguage } from "../utils/appLanguageMap.js";

const HOOK_ANGLES = ["admit", "mock", "syllabus", "result", "motivation", "deadline", "revision"];

export const PUSH_FEATURES = [
    { key: "mocks", label: "Mock Test", route: "/mock-test" },
    { key: "study_journey", label: "Study Journey", route: "/study-journey" },
    { key: "ai_tutor", label: "AI Tutor", route: "/ai-tutor" },
    { key: "challenges", label: "Challenges", route: "/(tabs)/challenges" },
    { key: "kbc", label: "KBC Daily", route: "/kbc-exam" },
];

function langBucket(user) {
    const label = resolveUserPushLanguage(user).toLowerCase();
    if (/bengali|bangla|বাংলা/i.test(label) || label === "bn") return "bn";
    if (/hindi|हिंदी/i.test(label) || label === "hi") return "hi";
    return "en";
}

function compactPsych(user) {
    const p = user?.userPsychology || {};
    const intel = user?.intelligence?.psychology || {};
    const bits = [];
    if ((intel?.panicIndex || 0) > 2) bits.push("calm");
    if ((intel?.confidenceScore ?? 60) < 40) bits.push("boost");
    if (p.weakSubjects?.length) bits.push(String(p.weakSubjects[0]).slice(0, 14));
    return bits.join("|") || "steady";
}

function hashSlot(seed) {
    let h = 0;
    for (const c of String(seed)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h;
}

export function pickUserRotation(userId, dateKey, lastFeatureIdx = -1, lastHookIdx = -1, hookVariants = []) {
    const h = hashSlot(`${userId}:${dateKey}`);
    let featureIdx = (h + Number(String(dateKey).replace(/-/g, ""))) % PUSH_FEATURES.length;
    if (featureIdx === lastFeatureIdx) featureIdx = (featureIdx + 1) % PUSH_FEATURES.length;

    const angles = (hookVariants || [])
        .map((v) => v?.angle)
        .filter((a) => a && HOOK_ANGLES.includes(a));
    const pool = angles.length ? [...new Set(angles)] : HOOK_ANGLES;

    let hookIdx = h % pool.length;
    const hookAngle = pool[hookIdx];
    const poolHookIdx = HOOK_ANGLES.indexOf(hookAngle);
    if (poolHookIdx >= 0 && poolHookIdx === lastHookIdx) {
        hookIdx = (hookIdx + 1) % pool.length;
    }

    const finalAngle = pool[hookIdx] || HOOK_ANGLES[0];
    const variantIdx = Math.max(
        0,
        hookVariants.findIndex((v) => v?.angle === finalAngle),
    );
    const safeVariantIdx = variantIdx >= 0 ? variantIdx : (h >> 5) % Math.max(hookVariants.length, 1);

    return {
        feature: PUSH_FEATURES[featureIdx],
        featureIdx,
        hookAngle: finalAngle,
        hookIdx: HOOK_ANGLES.indexOf(finalAngle),
        variantIdx: safeVariantIdx,
    };
}

/** Rotate harder when user ignored previous push — different feature + hook + variant. */
export function pickUserRotationWithBehavior(userId, dateKey, lastFeatureIdx, lastHookIdx, hookVariants, engagement = {}) {
    const streak = engagement.noClickStreak || 0;
    let rotation = pickUserRotation(userId, dateKey, lastFeatureIdx, lastHookIdx, hookVariants);

    if (streak >= 1) {
        rotation.featureIdx = (rotation.featureIdx + 2 + streak) % PUSH_FEATURES.length;
        rotation.feature = PUSH_FEATURES[rotation.featureIdx];
        const angleShift = streak >= 2 ? 4 : 2;
        const nextHook = (Math.max(0, rotation.hookIdx) + angleShift) % HOOK_ANGLES.length;
        rotation.hookIdx = nextHook;
        rotation.hookAngle = HOOK_ANGLES[nextHook];
        const variants = hookVariants || [];
        if (variants.length > 1) {
            rotation.variantIdx = (rotation.variantIdx + streak + 1) % variants.length;
        }
    }

    rotation.behaviorMode = streak >= 2 ? "recovery" : streak >= 1 ? "refresh" : "normal";
    return rotation;
}

const RECOVERY_TEMPLATES = {
    en: {
        title: "{name}, missed yesterday? {exam} is waiting ⏰",
        body: "{hook} Tap {feature} now — 10 min today beats 2 hours tomorrow.",
        bigText: "{hook}\n\n{name}, your rank won't wait. Open {feature} on AIPC now.",
    },
    hi: {
        title: "{name}, कल miss हुआ? {exam} अभी ⏰",
        body: "{hook} {feature} टैप करो — आज 10 मिनट काफी है।",
        bigText: "{hook}\n\n{name}, रैंक इंतज़ार नहीं करती — {feature} खोलो।",
    },
    bn: {
        title: "{name}, গতকাল miss? {exam} এখন ⏰",
        body: "{hook} {feature} ট্যাপ করো — আজ ১০ মিনিটই যথেষ্ট।",
        bigText: "{hook}\n\n{name}, র‍্যাঙ্ক অপেক্ষা করে না — {feature} খোলো।",
    },
};

const REFRESH_TEMPLATES = {
    en: {
        title: "{name}, new {exam} update — tap now 👆",
        body: "{hook} Try {feature} today — different from yesterday.",
        bigText: "{hook}\n\nFresh update on AIPC. Tap {feature} to start.",
    },
    hi: {
        title: "{name}, नया {exam} अपडेट 👆",
        body: "{hook} आज {feature} — कल से अलग।",
        bigText: "{hook}\n\nAIPC पर नया अपडेट — {feature} खोलें।",
    },
    bn: {
        title: "{name}, নতুন {exam} আপডেট 👆",
        body: "{hook} আজ {feature} — গতকালের থেকে আলাদা।",
        bigText: "{hook}\n\nAIPC-তে নতুন আপডেট — {feature} খোলো।",
    },
};

const TEMPLATES = {
    en: {
        admit: {
            title: "{name}, {exam} alert today 📢",
            body: "{hook} — practice now on AIPC {feature}, tap to open.",
            bigText: "{name}, {hook}\n\nSame pattern comes in real exam — start {feature} now.",
        },
        mock: {
            title: "{name}, mock time for {exam} ⏱️",
            body: "{hook} Open {feature} — build speed before exam day.",
            bigText: "{hook}\n\nDaily mock on AIPC = exam-day confidence. Tap {feature}.",
        },
        syllabus: {
            title: "{name}, {exam} syllabus tip 📚",
            body: "{hook} Use {feature} on AIPC — stay ahead of others.",
            bigText: "{hook}\n\nSmall daily steps in {feature} → big rank jump.",
        },
        result: {
            title: "{name}, {exam} result season news 🎯",
            body: "{hook} While others wait, you practice in {feature}.",
            bigText: "{hook}\n\nWinners practice early — open {feature} on AIPC.",
        },
        motivation: {
            title: "{name}, your {exam} comeback starts now 💪",
            body: "{hook} AIPC {feature} is live — tap and practice.",
            bigText: "{hook}\n\n{name}, one session in {feature} today changes your week.",
        },
        deadline: {
            title: "{name}, don't miss {exam} dates ⏳",
            body: "{hook} Lock your prep with {feature} — tap now.",
            bigText: "{hook}\n\nDeadline stress? Channel it into {feature} on AIPC.",
        },
        revision: {
            title: "{name}, quick {exam} revision 📝",
            body: "{hook} 15 min in {feature} keeps memory sharp.",
            bigText: "{hook}\n\nRevise daily in {feature} — exam feels easier.",
        },
    },
    hi: {
        admit: {
            title: "{name}, {exam} — आज की अपडेट 📢",
            body: "{hook} AIPC {feature} खोलो, अभी प्रैक्टिस करो।",
            bigText: "{hook}\n\n{name}, असली परीक्षा जैसा पैटर्न — {feature} में शुरू करो।",
        },
        mock: {
            title: "{name}, {exam} mock अभी ⏱️",
            body: "{hook} {feature} पर टैप करो — स्पीड बढ़ाओ।",
            bigText: "{hook}\n\nरोज mock = परीक्षा में आत्मविश्वास। {feature} खोलें।",
        },
        syllabus: {
            title: "{name}, {exam} सिलेबस टिप 📚",
            body: "{hook} AIPC {feature} — आगे रहो।",
            bigText: "{hook}\n\nछोटी रोज की पढ़ाई → बड़ा रैंक।",
        },
        result: {
            title: "{name}, {exam} रिज़ल्ट न्यूज 🎯",
            body: "{hook} दूसरे इंतज़ार करें, तुम {feature} करो।",
            bigText: "{hook}\n\nजीतने वाले पहले प्रैक्टिस करते हैं — {feature}।",
        },
        motivation: {
            title: "{name}, {exam} — आज से फिर शुरू 💪",
            body: "{hook} {feature} लाइव — टैप करो।",
            bigText: "{hook}\n\n{name}, आज {feature} = पूरे हफ्ते बदलाव।",
        },
        deadline: {
            title: "{name}, {exam} डेट मिस मत करो ⏳",
            body: "{hook} {feature} से तैयारी पक्की करो।",
            bigText: "{hook}\n\nटेंशन को {feature} प्रैक्टिस में बदलो।",
        },
        revision: {
            title: "{name}, {exam} रिवीजन 📝",
            body: "{hook} 15 मिनट {feature} — याददाश्त तेज।",
            bigText: "{hook}\n\nरोज {feature} — परीक्षा आसान लगेगी।",
        },
    },
    bn: {
        admit: {
            title: "{name}, {exam} — আজকের আপডেট 📢",
            body: "{hook} AIPC {feature} খুলে এখনই প্র্যাকটিস করো।",
            bigText: "{hook}\n\n{name}, আসল পরীক্ষার মতো প্যাটার্ন — {feature} এ শুরু করো।",
        },
        mock: {
            title: "{name}, {exam} mock এখন ⏱️",
            body: "{hook} {feature} ট্যাপ করো — স্পিড বাড়াও।",
            bigText: "{hook}\n\nপ্রতিদিন mock = পরীক্ষায় আত্মবিশ্বাস।",
        },
        syllabus: {
            title: "{name}, {exam} সিলেবাস টিপ 📚",
            body: "{hook} AIPC {feature} — এগিয়ে থাকো।",
            bigText: "{hook}\n\nছোট প্রতিদিনের পড়া → বড় র‍্যাঙ্ক।",
        },
        result: {
            title: "{name}, {exam} রেজাল্ট নিউজ 🎯",
            body: "{hook} অন্যরা অপেক্ষা, তুমি {feature} করো।",
            bigText: "{hook}\n\nজেতারা আগে প্র্যাকটিস করে — {feature} খোলো।",
        },
        motivation: {
            title: "{name}, {exam} — আজ থেকে আবার 💪",
            body: "{hook} {feature} লাইভ — ট্যাপ করো।",
            bigText: "{hook}\n\n{name}, আজ {feature} = পুরো সপ্তাহ বদলে যাবে।",
        },
        deadline: {
            title: "{name}, {exam} ডেট মিস করো না ⏳",
            body: "{hook} {feature} দিয়ে প্রস্তুতি ফাইনাল করো।",
            bigText: "{hook}\n\nচাপকে {feature} প্র্যাকটিসে বদলাও।",
        },
        revision: {
            title: "{name}, {exam} রিভিশন 📝",
            body: "{hook} ১৫ মিনিট {feature} — মনে রাখা সহজ।",
            bigText: "{hook}\n\nপ্রতিদিন {feature} — পরীক্ষা হালকা লাগবে।",
        },
    },
};

function fill(template, vars) {
    return String(template || "").replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}

function toneTweak(text, psych) {
    if (psych.includes("calm")) return text.replace("practice", "calm practice");
    if (psych.includes("boost")) return text.replace("practice", "confidence practice");
    return text;
}

/**
 * Build push copy from batch hooks + rotation (no LLM).
 */
export function buildPushCopyFromTemplate(user, batch, rotation, engagement = {}) {
    const bucket = langBucket(user);
    const langPack = TEMPLATES[bucket] || TEMPLATES.en;
    const angle = rotation.hookAngle || "mock";
    const mode = rotation.behaviorMode || "normal";

    let tpl;
    if (mode === "recovery") {
        tpl = RECOVERY_TEMPLATES[bucket] || RECOVERY_TEMPLATES.en;
    } else if (mode === "refresh") {
        tpl = REFRESH_TEMPLATES[bucket] || REFRESH_TEMPLATES.en;
    } else {
        tpl = langPack[angle] || langPack.mock;
    }

    const feature = rotation.feature;
    const variants = batch.hookVariants || [];
    const byAngle = variants.find((v) => v?.angle === angle);
    const picked = byAngle || variants[rotation.variantIdx % Math.max(variants.length, 1)] || {};
    let hook = picked.hook || batch.newsHook || "Today's exam update is live.";
    if (picked.sourceHint && !hook.includes(picked.sourceHint)) {
        hook = `${hook} (${picked.sourceHint})`;
    }

    const vars = {
        name: String(user?.name || "Student").split(/\s+/)[0] || "Student",
        exam: batch.examName,
        hook: hook.slice(0, 280),
        feature: feature.label,
    };

    const psych = compactPsych(user);
    return {
        title: toneTweak(fill(tpl.title, vars).slice(0, 80), psych),
        body: toneTweak(fill(tpl.body, vars).slice(0, 220), psych),
        bigText: toneTweak(fill(tpl.bigText, vars).slice(0, 400), psych),
        route: feature.route,
        featureKey: feature.key,
        hookAngle: angle,
    };
}

export { HOOK_ANGLES, compactPsych };
