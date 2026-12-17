/** App UI language code → AI reply language (sync with aipc-app/lib/onboardingLanguageMap.js). */
export const APP_LANG_TO_AI_LABEL = {
    en: "English",
    hi: "Hindi",
    bn: "Bengali",
    te: "Telugu",
    ta: "Tamil",
    mr: "Marathi",
    gu: "Gujarati",
    kn: "Kannada",
    ml: "Malayalam",
    pa: "Punjabi",
    or: "Odia",
    as: "Assamese",
    ur: "Urdu",
    sa: "Sanskrit",
};

export function aiLabelForAppCode(code) {
    const c = String(code || "en").trim().toLowerCase();
    return APP_LANG_TO_AI_LABEL[c] || "English";
}

export function resolveUserPushLanguage(user) {
    const pref = String(user?.preferredLanguage || "").trim();
    if (pref) return pref;
    return aiLabelForAppCode(user?.appLanguage || "en");
}
