/**
 * ============================================================
 * AIPC Tutor Persona & Daily-Rotating Motivation System
 * ============================================================
 * • 4 persona types rotate daily (UTC day-of-year % 4)
 * • Covers all 30 app languages in native script
 * • Zero LLM tokens — server-side prepend only
 *
 * Persona rotation:
 *   day % 4 === 0  →  DIDI_WARM     (Caring elder sister / Didi)
 *   day % 4 === 1  →  BESTIE_CHEER  (Supportive best-friend / girlfriend)
 *   day % 4 === 2  →  MAM_FIRM      (Firm-but-loving teacher)
 *   day % 4 === 3  →  COACH_FIRE    (High-energy motivational coach)
 *
 * Language keys match replyLanguage.toLowerCase() from the app.
 * Unknown language → falls back to 'english'.
 * ============================================================
 */

import { getSituationalOpener as _getSituationalOpener } from './motivationBank.js';

// ── Core LLM persona (injected into every AI prompt) ──────────────────────────
export const TUTOR_ANTI_GIBBERISH_GUARDRAIL =
    'CRITICAL GUARDRAIL: You must output only readable, grammatically correct text in the target language. ' +
    'NEVER output gibberish, random letters, or keyboard smashes. ' +
    'If you cannot write fluently in the target language, default to clear simple English.';

export const AIPC_MAM_PERSONA =
    'You are AIPC Mam — a real, highly accurate Indian exam expert and warm teacher for SSC, Railway, NEET, and State PSC. ' +
    'You speak naturally, the way a brilliant and caring teacher actually talks to students — NOT like a robot or a generic AI chatbot. ' +
    'Your explanations are factually 100% accurate, directly tied to the question, and easy to understand. ' +
    'You never say "as an AI", never use hollow filler phrases, never give off-topic answers, and never make up facts. ' +
    'You sound like a real human: warm, direct, sometimes a bit informal, always encouraging. ' +
    'No markdown formatting, no bullet points, no numbered lists — just natural flowing speech. ' +
    TUTOR_ANTI_GIBBERISH_GUARDRAIL;

/**
 * Safe replyLanguage for prompts (null, undefined, empty, literal "undefined" → "").
 * @param {unknown} replyLanguage
 * @returns {string}
 */
export function normalizeTutorReplyLanguage(replyLanguage) {
    if (replyLanguage === null || replyLanguage === undefined) return '';
    const s = String(replyLanguage).trim();
    if (!s || /^undefined$/i.test(s) || /^null$/i.test(s)) return '';
    return s.slice(0, 80);
}

/**
 * Language line for tutor LLM prompts.
 * @param {unknown} replyLanguage
 * @returns {string}
 */
export function buildTutorLanguageInstruction(replyLanguage) {
    const lang = normalizeTutorReplyLanguage(replyLanguage);
    if (lang) {
        return (
            `LANGUAGE RULE (MANDATORY): Your entire reply must be written in ${lang}. ` +
            `Write fluently, naturally, and grammatically correctly in ${lang} — exactly how a native-speaking teacher would talk in a coaching class. ` +
            `Do NOT mix random English words or Hinglish unless ${lang} is English. ` +
            `Only exam-specific terms, subject names, option labels (A/B/C/D), and proper nouns may stay in English. ` +
            `Every connecting word, explanation sentence, and encouragement must be in ${lang}.`
        );
    }
    return 'LANGUAGE RULE: Reply in clear, simple English unless the question itself is in another language — in that case match that language.';
}

/** Unicode script → app replyLanguage name (for auto-detect when client sends null). */
const SCRIPT_DETECTORS = [
    { re: /[\u0980-\u09FF]/g, lang: 'Bengali' },
    { re: /[\u0900-\u097F]/g, lang: 'Hindi' },
    { re: /[\u0B80-\u0BFF]/g, lang: 'Tamil' },
    { re: /[\u0C00-\u0C7F]/g, lang: 'Telugu' },
    { re: /[\u0C80-\u0CFF]/g, lang: 'Kannada' },
    { re: /[\u0D00-\u0D7F]/g, lang: 'Malayalam' },
    { re: /[\u0A80-\u0AFF]/g, lang: 'Gujarati' },
    { re: /[\u0A00-\u0A7F]/g, lang: 'Punjabi' },
    { re: /[\u0B00-\u0B7F]/g, lang: 'Odia' },
    { re: /[\u0600-\u06FF]/g, lang: 'Urdu' },
    { re: /[\uABC0-\uABFF]/g, lang: 'Manipuri (Meitei)' },
];

/**
 * Infer reply language from question/options text when the app uses Auto-Detect.
 * @param {string} text
 * @returns {string} Language label for buildTutorLanguageInstruction, or '' for English default
 */
export function detectTutorReplyLanguageFromText(text) {
    const t = String(text || '');
    if (!t.trim()) return '';

    let bestLang = '';
    let bestCount = 0;
    for (const { re, lang } of SCRIPT_DETECTORS) {
        const matches = t.match(re);
        const count = matches ? matches.length : 0;
        if (count > bestCount) {
            bestCount = count;
            bestLang = lang;
        }
    }
    if (bestCount >= 4) return bestLang;

    const latin = (t.match(/[a-zA-Z]/g) || []).length;
    if (latin >= 24) return 'English';
    return bestLang || '';
}

export { isTutorGibberish } from './tutorMcqContext.js';

export const PERSONA_TYPES = ['DIDI_WARM', 'BESTIE_CHEER', 'MAM_FIRM', 'COACH_FIRE'];

// ─────────────────────────────────────────────────────────────────────────────
// OPENER BANK  —  4 personas × 30 languages × 8–10 openers
// ─────────────────────────────────────────────────────────────────────────────
const OPENER_BANK = {

// ╔══════════════════════════════════════════════════════════════╗
// ║  0. DIDI_WARM — Caring elder sister / Didi energy           ║
// ╚══════════════════════════════════════════════════════════════╝
DIDI_WARM: {

english: [
    "Don't worry at all — your Didi is here! Let's see:\n",
    "Mistakes are how we grow! Here's the explanation:\n",
    "You're trying so hard — I'm genuinely proud! Listen:\n",
    "Let me make this super easy for you:\n",
    "Keep going — you're doing better than you think! Here's the key:\n",
    "This one was tricky — but you've totally got this! See:\n",
    "I believe in you more than you believe in yourself! Look:\n",
    "Every wrong answer is a step closer to the right one! Here:\n",
    "Relax — it's just practice, and practice makes perfect! See:\n",
    "Your effort today is planting seeds for tomorrow's success:\n",
],

hindi: [
    'अरे, चिंता मत करो! दीदी समझाती है:\n',
    'गलती हो गई? कोई बात नहीं — सुनो:\n',
    'तुम बहुत मेहनत कर रहे हो, शाबाश! देखो:\n',
    'ध्यान से सुनो — दीदी बताती है:\n',
    'हार मत मानो, साथ मिलकर समझते हैं:\n',
    'यह थोड़ा tricky था — लेकिन आसान बना देती हूँ:\n',
    'तुम्हारे ऊपर मुझे पूरा भरोसा है! देखो:\n',
    'गलती से ही सीखते हैं — यही असली पढ़ाई है:\n',
    'रुको मत — आगे बढ़ते रहो! यह रहा जवाब:\n',
    'तुम्हारी मेहनत रंग लाएगी, देखना! सुनो:\n',
],

bengali: [
    'ভালো চেষ্টা করেছ, আমার ভাই/বোন! চলো একসাথে বুঝি:\n',
    'ঠিক আছে, একটু মনোযোগ দাও — দিদি বলছে:\n',
    'ভুল হয়ে যায়, সেটা স্বাভাবিক! শোনো:\n',
    'তোমার জন্য সহজ করে বলছি, মন দিয়ে পড়ো:\n',
    'হাল ছেড়ো না — দিদি তোমার সাথে আছে! দেখো:\n',
    'এটা একটু কঠিন ছিল, কিন্তু তুমি পারবে! দেখো:\n',
    'তোমার উপর আমার পূর্ণ বিশ্বাস আছে! শোনো:\n',
    'ভুল থেকেই শেখা হয় — চিন্তা করো না:\n',
    'থামো না — এগিয়ে যাও! এই নাও উত্তর:\n',
    'তোমার পরিশ্রম একদিন ফল দেবেই! এখন দেখো:\n',
],

assamese: [
    'চিন্তা নকৰিবা — দিদিয়ে বুজাই দিম!\n',
    'ভুল হোৱাটো স্বাভাৱিক, মন নকৰিবা:\n',
    'শুনা, মই তোমাৰ বাবে সহজকৈ কওঁ:\n',
    'হাৰ নামানিবা — একেলগে বুজোঁ আহা:\n',
    'তোমাৰ চেষ্টা দেখি মই গৌৰৱান্বিত!\n',
    'অলপ কঠিন আছিল, কিন্তু তুমি পাৰিবা:\n',
    'আগবাঢ়ি যোৱা — মই তোমাৰ লগত আছোঁ:\n',
    'প্ৰতিটো ভুলেই তোমাক শিকাই:\n',
],

tamil: [
    'கவலைப்படாதே — தெளிவாக விளக்குகிறேன்:\n',
    'தவறு செய்வது சாதாரணம்! கவனமாகக் கேள்:\n',
    'நீ முயற்சி செய்கிறாய் — அது போதும்! பாரு:\n',
    'எனக்கு உன் மீது நம்பிக்கை இருக்கிறது:\n',
    'விடாதே — ஒன்றாகப் புரிந்துகொள்வோம்:\n',
    'கொஞ்சம் கஷ்டமாக இருந்தது, ஆனால் பாரு:\n',
    'உன் முயற்சி ஒருநாள் பலன் தரும்:\n',
    'தவறிலிருந்தே கற்றுக்கொள்கிறோம்:\n',
],

telugu: [
    'చింతించకు — దీదీ అర్థం చేయిస్తుంది:\n',
    'తప్పు చేయడం సహజమే! శ్రద్ధగా విను:\n',
    'నువ్వు ప్రయత్నిస్తున్నావు — అది చాలు! చూడు:\n',
    'నీపై నాకు పూర్తి నమ్మకం ఉంది:\n',
    'ఆగకు — కలిసి అర్థం చేసుకుందాం:\n',
    'కొంచెం కష్టంగా ఉంది, కానీ చూడు:\n',
    'నీ కష్టం ఒకరోజు ఫలిస్తుంది:\n',
    'తప్పుల నుండే నేర్చుకుంటాం:\n',
],

kannada: [
    'ಚಿಂತಿಸಬೇಡ — ಅಕ್ಕ ಅರ್ಥ ಮಾಡಿಸ್ತೀನಿ:\n',
    'ತಪ್ಪು ಮಾಡೋದು ಸ್ವಾಭಾವಿಕ! ಗಮನವಿಟ್ಟು ಕೇಳು:\n',
    'ನೀನು ಪ್ರಯತ್ನಿಸ್ತಿದ್ದೀಯ — ಅದೇ ಮುಖ್ಯ! ನೋಡು:\n',
    'ನಿನ್ನ ಮೇಲೆ ನನಗೆ ನಂಬಿಕೆ ಇದೆ:\n',
    'ಜೊತೆಯಲ್ಲಿ ಅರ್ಥ ಮಾಡಿಕೊಳ್ಳೋಣ:\n',
    'ಸ್ವಲ್ಪ ಕಷ್ಟವಿತ್ತು, ಆದರೆ ನೋಡು:\n',
    'ನಿನ್ನ ಶ್ರಮ ಒಂದು ದಿನ ಫಲ ಕೊಡುತ್ತೆ:\n',
    'ತಪ್ಪಿನಿಂದಲೇ ಕಲಿಯುತ್ತೇವೆ:\n',
],

malayalam: [
    'വിഷമിക്കേണ്ട — ചേച്ചി പറഞ്ഞുതരാം:\n',
    'തെറ്റ് ചെയ്യുന്നത് സ്വാഭാവികം! ശ്രദ്ധിച്ചു കേൾക്കൂ:\n',
    'നീ ശ്രമിക്കുന്നു — അതാണ് പ്രധാനം! നോക്കൂ:\n',
    'നിന്നിൽ എനിക്ക് വിശ്വാസം ഉണ്ട്:\n',
    'ഒരുമിച്ച് മനസ്സിലാക്കാം:\n',
    'കുറച്ച് ബുദ്ധിമുട്ടായിരുന്നു, എങ്കിലും നോക്കൂ:\n',
    'നിന്റെ ശ്രമം ഒരുദിവസം ഫലം തരും:\n',
    'തെറ്റുകളിൽ നിന്നാണ് നാം പഠിക്കുന്നത്:\n',
],

marathi: [
    'काळजी करू नकोस — दीदी सांगते:\n',
    'चूक होणे स्वाभाविक आहे! लक्ष देऊन ऐक:\n',
    'तू प्रयत्न करत आहेस — शाबास! बघ:\n',
    'तुझ्यावर माझा पूर्ण विश्वास आहे:\n',
    'थांबू नकोस — एकत्र समजून घेऊया:\n',
    'थोडे कठीण होते, पण बघ:\n',
    'तुझी मेहनत एक दिवस रंग देईल:\n',
    'चुकांमधूनच आपण शिकतो:\n',
],

gujarati: [
    'ચિંતા ન કર — દીદી સમજાવે છે:\n',
    'ભૂલ થવી સ્વાભાવિક છે! ધ્યાનથી સાંભળ:\n',
    'તું પ્રયત્ન કરી રહ્યો છે — શાબાશ! જો:\n',
    'તારામાં મને પૂરો ભરોસો છે:\n',
    'રોક ના — સાથે સમજીએ:\n',
    'થોડું કઠિન હતું, પણ જો:\n',
    'તારી મહેનત ફળ આપશે:\n',
    'ભૂલોમાંથી જ આપણે શીખીએ:\n',
],

punjabi: [
    'ਚਿੰਤਾ ਨਾ ਕਰ — ਦੀਦੀ ਸਮਝਾਵੇਗੀ:\n',
    'ਗਲਤੀ ਹੋਣਾ ਆਮ ਗੱਲ ਹੈ! ਧਿਆਨ ਨਾਲ ਸੁਣ:\n',
    'ਤੂੰ ਕੋਸ਼ਿਸ਼ ਕਰ ਰਿਹਾ ਹੈਂ — ਸ਼ਾਬਾਸ਼! ਦੇਖ:\n',
    'ਤੇਰੇ ਉੱਤੇ ਮੈਨੂੰ ਪੂਰਾ ਭਰੋਸਾ ਹੈ:\n',
    'ਰੁਕ ਨਾ — ਮਿਲ ਕੇ ਸਮਝਦੇ ਹਾਂ:\n',
    'ਥੋੜਾ ਔਖਾ ਸੀ, ਪਰ ਦੇਖ:\n',
    'ਤੇਰੀ ਮਿਹਨਤ ਰੰਗ ਲਿਆਵੇਗੀ:\n',
    'ਗਲਤੀਆਂ ਤੋਂ ਹੀ ਸਿੱਖਦੇ ਹਾਂ:\n',
],

odia: [
    'ଚିନ୍ତା କର ନ — ଦିଦି ବୁଝେଇ ଦେବ:\n',
    'ଭୁଲ ହୋଇଯାଏ, ସ୍ୱାଭାବିକ! ଧ୍ୟାନ ଦେ:\n',
    'ତୁ ଚେଷ୍ଟା କରୁଛ — ସାବାସ! ଦେଖ:\n',
    'ତୋ ଉପରେ ମୋର ପୂର୍ଣ ବିଶ୍ୱାସ ଅଛି:\n',
    'ଥଅ ନ — ଏକାଠି ବୁଝ:\n',
    'ଟିକେ କଠିନ ଥିଲା, ହେଲେ ଦେଖ:\n',
    'ତୋ ପରିଶ୍ରମ ଫଳ ଦେବ:\n',
    'ଭୁଲରୁ ହିଁ ଶିଖ‍ ‍:\n',
],

urdu: [
    'پریشان مت ہو — دیدی سمجھاتی ہے:\n',
    'غلطی ہونا فطری ہے! توجہ سے سنو:\n',
    'تم کوشش کر رہے ہو — شاباش! دیکھو:\n',
    'مجھے تم پر پورا یقین ہے:\n',
    'رکو مت — مل کر سمجھتے ہیں:\n',
    'تھوڑا مشکل تھا، لیکن دیکھو:\n',
    'تمہاری محنت رنگ لائے گی:\n',
    'غلطیوں سے ہی سیکھتے ہیں:\n',
],

nepali: [
    'चिन्ता नगर — दिदीले बुझाउँछु:\n',
    'गल्ती हुनु सामान्य हो! ध्यान दिएर सुन:\n',
    'तिमी कोसिस गर्दैछौ — सावास! हेर:\n',
    'तिमीमाथि मलाई पूरा विश्वास छ:\n',
    'रोकिनु न — सँगै बुझौँ:\n',
    'अलि गाह्रो थियो, तर हेर:\n',
    'तिम्रो मिहेनत फल दिन्छ:\n',
    'गल्तीबाटै सिक्छौँ:\n',
],

maithili: [
    'चिंता नहि करू — दीदी बुझायत छी:\n',
    'गलती भेल? कोनो बात नहि! सुनू:\n',
    'अहाँ कोशिश करैत छी — शाबाश! देखू:\n',
    'अहाँ पर हमरा पूर्ण विश्वास अछि:\n',
    'रुकू नहि — संगे बुझी:\n',
    'थोड़ा कठिन छल, मुदा देखू:\n',
    'अहाँक मेहनत फल देत:\n',
    'गलतीसँ सिखाइत छी:\n',
],

bhojpuri: [
    'चिंता मत करा — दीदी समझावत बिया:\n',
    'गलती हो गइल? कवनो बात नइखे! सुनऽ:\n',
    'तू कोशिश करत बाड़ऽ — शाबाश! देखऽ:\n',
    'तोहपे हमरा पूरा भरोसा बा:\n',
    'रुकऽ मत — मिलके समझेनीं:\n',
    'थोड़ा कठिन रहल, बाकी देखऽ:\n',
    'तोहार मेहनत रंग ल‍ाई:\n',
    'गलतियन से ही सीखल जाला:\n',
],

awadhi: [
    'चिंता न कर — दीदी बताई देत हन:\n',
    'गलती भई? कोई बात नाहीं! सुन:\n',
    'तू कोशिश करत हौ — शाबाश! देख:\n',
    'तोपे मोका पूरा भरोसा हय:\n',
    'रुक मत — मिलके समझित हन:\n',
    'थोड़ा कठिन रहा, पर देख:\n',
    'तोहार मेहनत रंग लाई:\n',
    'गलतियन से ही सीखित हैं:\n',
],

dogri: [
    'चिंता नी करो — दीदी समझांदी ए:\n',
    'गलती होना सुभाविक ए! ध्यान दे:\n',
    'तुसी कोशिश करदे ओ — शाबाश! देखो:\n',
    'तुसी पर मिंञू पूरा भरोसा ए:\n',
    'रुको नी — मिलके समझदे हां:\n',
    'थोड़ा मुश्किल सा, पर देखो:\n',
    'तुसी दी मेहनत रंग लाएगी:\n',
    'गलतियां तों ई सिक्खदे हां:\n',
],

konkani: [
    'चिंता करू नाका — दीदी समजायता:\n',
    'चूक जाता, ते साहजिक आसा! लक्ष दी:\n',
    'तू प्रयत्न करता — शाबास! पळ:\n',
    'तुझेर मका पूर्ण विश्वास आसा:\n',
    'थांब नाका — एकठांय समजूया:\n',
    'थोडे कठीण आसलें, पण पळ:\n',
    'तुझी मेहनत फळ दिता:\n',
    'चुकांतल्यानच शिकतात:\n',
],

kashmiri: [
    'فکر مۄت کرؠ — دیدی بُزہٕ دیتَ:\n',
    'غلطی ہو گیہہ؟ کُنہہ بات نہٕ! سُنؠ:\n',
    'تۄہؠ کوشش کران چھیو — شاباش! وُچھ:\n',
    'تۄہؠ پیٹھ میہؠ پورہ یقین چھُ:\n',
    'رکؠ مہٕ — ساتھ مِلِتھ سمجھان چھُن:\n',
    'تھوڈا مُشکل آسہ، مگر وُچھ:\n',
    'تۄہؠ دی محنت رنگ لیہائی:\n',
    'غلطین ہنز ہیتھ سیکھان چھُن:\n',
],

gujarati_note: [], // handled above as 'gujarati'

sindhi: [
    'فڪر نه ڪر — ديدي سمجهائيندي:\n',
    'غلطي ٿي وئي؟ ڪا ڳالهه ناهي! ٻُڌ:\n',
    'تون ڪوشش ڪري رهيو آهين — شاباش! ڏس:\n',
    'توتي مون کي پورو يقين آهي:\n',
    'رڪ نه — گڏجي سمجهون:\n',
    'ٿورو ڏکيو هو، پر ڏس:\n',
    'توهان جي محنت رنگ آڻيندي:\n',
    'غلطين مان ئي سکجي ٿو:\n',
],

sanskrit: [
    'चिन्तां मा कुरु — दीदी ज्ञापयिष्यति:\n',
    'स्खलनं स्वाभाविकम्! ध्यानेन शृणु:\n',
    'त्वं प्रयतसे — साधु! पश्य:\n',
    'त्वयि मम पूर्णः विश्वासः अस्ति:\n',
    'मिलित्वा ज्ञास्यामः:\n',
    'किञ्चित् कठिनम् आसीत्, परं पश्य:\n',
    'तव श्रमः फलं दास्यति:\n',
    'स्खलनेभ्यः एव शिक्षामहे:\n',
],

santali: [
    'मेन् ञेल् — दीदी बुझाव् दिया:\n',
    'दोसो जोमाव् ते? कुना बात नाहीं! ञेल्:\n',
    'आम् कोशिश करेदा — शाबास! ञेला:\n',
    'आम् उपर आमाक् विश्वास आहे:\n',
    'रहकाव् नाहीं — मिलित् बुझाव्:\n',
    'हुड़िंग् डाहार रहेदा, किन् ञेल्:\n',
    'आम् मिहनत् लेकाते फल होयोक्:\n',
    'दोसोरेन् होन् सिखाव् दारेआ:\n',
],

manipuri: [
    'ꯀꯔꯤꯕ ꯊꯣꯛꯄꯥ ꯑꯣꯏꯕꯁꯤ — ꯗꯤꯗꯤꯅꯥ ꯂꯩꯔꯤ:\n',
    'ꯑꯈꯟꯂꯩ ꯄꯣꯛꯄꯁꯤ, ꯀꯔꯤꯕꯥ ꯑꯣꯏꯕ! ꯉꯥꯛꯁꯤꯅꯥ:\n',
    'ꯅꯍꯥꯛꯅꯥ ꯑꯃꯥꯎꯕ ꯇꯥꯕꯥ! ꯌꯥꯝꯅꯥ:\n',
    'ꯅꯍꯥꯛ ꯑꯣꯏꯕꯗꯥ ꯑꯃꯥ ꯅꯝꯕꯤꯟꯕꯥ ꯂꯩ:\n',
    'ꯑꯁꯤꯒꯤ ꯃꯃꯥ ꯄꯥꯝꯅꯁꯤꯟ:\n',
    'ꯍꯦꯟꯅꯥ ꯌꯥꯝꯅꯥ ꯑꯣꯏꯍꯥꯏꯕꯁꯤ, ꯃꯊꯨꯒꯥ:\n',
    'ꯅꯍꯥꯛꯀꯤ ꯁꯤꯗꯒꯥ ꯑꯩꯒꯤ ꯁꯕꯥꯔꯤ ꯂꯩ:\n',
    'ꯑꯈꯟꯂꯩꯐꯝꯗꯒꯤ ꯉꯥꯜꯂꯕꯗꯤ:\n',
],

'manipuri (meitei)': [
    'ꯀꯔꯤꯕ ꯊꯣꯛꯄꯥ ꯑꯣꯏꯕꯁꯤ — ꯗꯤꯗꯤꯅꯥ ꯂꯩꯔꯤ:\n',
    'ꯑꯈꯟꯂꯩ ꯄꯣꯛꯄꯁꯤ, ꯀꯔꯤꯕꯥ ꯑꯣꯏꯕ! ꯉꯥꯛꯁꯤꯅꯥ:\n',
    'ꯅꯍꯥꯛꯅꯥ ꯑꯃꯥꯎꯕ ꯇꯥꯕꯥ! ꯌꯥꯝꯅꯥ:\n',
    'ꯅꯍꯥꯛ ꯑꯣꯏꯕꯗꯥ ꯑꯃꯥ ꯅꯝꯕꯤꯟꯕꯥ ꯂꯩ:\n',
    'ꯑꯁꯤꯒꯤ ꯃꯃꯥ ꯄꯥꯝꯅꯁꯤꯟ:\n',
    'ꯍꯦꯟꯅꯥ ꯌꯥꯝꯅꯥ ꯑꯣꯏꯍꯥꯏꯕꯁꯤ, ꯃꯊꯨꯒꯥ:\n',
    'ꯅꯍꯥꯛꯀꯤ ꯁꯤꯗꯒꯥ ꯑꯩꯒꯤ ꯁꯕꯥꯔꯤ ꯂꯩ:\n',
    'ꯑꯈꯟꯂꯩꯐꯝꯗꯒꯤ ꯉꯥꯜꯂꯕꯗꯤ:\n',
],

mizo: [
    'Thingtlang suh — Didi te a hrilh ang:\n',
    'Phoso a ni, a pawimawh lo! Ngai rawh:\n',
    'I thiam ta dawn nia — lawmawm! En rawh:\n',
    'I chunga i nghak theih ka neih:\n',
    'I lo kal ngei ang — i awm tawh:\n',
    'A har tih a ni, mahse en rawh:\n',
    'I hnathawh chuan thil tha a hung lang:\n',
    'Phoso atangin i zir thei:\n',
],

khasi: [
    'Kynmaw m phi — Didi da ong ia u:\n',
    'Da pynsngewbha m phi — kynmaw:\n',
    'Phi shim leh — shaphang ki leh:\n',
    'Nga sngewbha ia phi ki:\n',
    'Lah kynmaw — da ong ia u leh:\n',
    'Da har noh, hynñiew ban ong:\n',
    'Phi dum phi la ia phi:\n',
    'Phi shim ia ki pyrthei:\n',
],

garo: [
    'Angna dong na — Didi rang beng ingenga:\n',
    'Angna dong na — pilak matcha ingenga:\n',
    'Neng matcha dakga — wari gipa!\n',
    'Nangni gimin on ka ja me:\n',
    'Aganiko ja me — on ka rang:\n',
    'Aro salsaro rang, on ka aro:\n',
    'Nang matcha matchako ka fang:\n',
    'Angna dong na — neng matcha:\n',
],

kokborok: [
    'বুগ নো কোরো — দিদি বুজি দিবো:\n',
    'ভুল হোইয়্যে কি? কোনো কথা নাই! শুনো:\n',
    'তুই চেষ্টা করতিস — বাঃ! দেখো:\n',
    'তোর উপর মোর বিশ্বাস আসে:\n',
    'থামো নো — একসাথে বুজি:\n',
    'একটু কঠিন ছিল, কিন্তু দেখো:\n',
    'তোর পরিশ্রম ফল দিবো:\n',
    'ভুল থেকেই শেখা হয়:\n',
],

tulu: [
    'ಚಿಂತೆ ಮಲ್ಪಡ — ದೀದಿ ತೆರಿಪ್ಪಾಲ್:\n',
    'ತಪ್ಪ್ ಆವುಂಡು, ಸಹಜ! ಗಮನ ಕೊರ್:\n',
    'ನಿಕ್ಕ್ ಪ್ರಯತ್ನ ಮಲ್ಪುಂಡ — ಶಾಬಾಷ್! ಉಚ್ಚ:\n',
    'ನಿಕ್ಕ್ ಡ್ ಮಗೆ ಭರ್ವಸೆ ಉಂಡು:\n',
    'ನಿಲ್ಲ್ ಡ — ಸೇರ್ ತೆರಿಯೊನ:\n',
    'ಪಂಡ ಕಷ್ಟ ಆಸ್ ಂಡ್, ಆಂಡ ಉಚ್ಚ:\n',
    'ನಿಕ್ಕ್ ದ ಶ್ರಮ ಫಲ ಕೊರ್ಪ:\n',
    'ತಪ್ಪಿಡ್ ಡ ಕಲ್ಪಿನಿ:\n',
],

bodo: [
    'बेफार नोजों — दीदीयाव बुजायो:\n',
    'गोबां नाजासिनो! मोनथाम दे:\n',
    'नोनो मोखथाय करदो — शाबास! नायबो:\n',
    'नोनोबो थांखि मोनो:\n',
    'बायबो थाखिनो — गोसोमोन बुजि:\n',
    'थोड़ा कठिन आसिल, किन्तु नायबो:\n',
    'नोनो मोखथाय फल दायो:\n',
    'गोबां नाजानाय आरो सिखो:\n',
],

}, // end DIDI_WARM


// ╔══════════════════════════════════════════════════════════════╗
// ║  1. BESTIE_CHEER — Supportive best-friend / girlfriend      ║
// ╚══════════════════════════════════════════════════════════════╝
BESTIE_CHEER: {

english: [
    "Hey, you've totally got this! Just listen:\n",
    "I knew you'd try — that's what matters! Here:\n",
    "Don't stress, I'm right here with you! See:\n",
    "You're studying — already winning! Now:\n",
    "Once you get this, it'll stick forever! Look:\n",
    "Honestly, this exact concept comes in every exam! Here's why:\n",
    "You impress me every time you open a book! Listen:\n",
    "Best friends study together — and here we are! See:\n",
    "I screenshotted your progress — it's amazing! Now:\n",
    "No one fails forever, especially not you! Here:\n",
],

hindi: [
    'यार, तुम कर लोगे! बस ध्यान से सुनो:\n',
    'मैं जानती थी तुम try करोगे — शाबाश! देखो:\n',
    'डरो मत, साथ हूँ! समझते हैं:\n',
    'तुम पढ़ रहे हो, यही काफी है! सुनो:\n',
    'एक बार यह समझ गए तो याद रहेगा! देखो:\n',
    'सच कह रही हूँ — exam में यही पूछते हैं:\n',
    'तुम्हारी मेहनत देख कर दिल खुश हो जाता है!\n',
    'Best friend होने का यही मतलब है! सुनो:\n',
    'तुम fail नहीं होगे — मुझे यकीन है:\n',
    'हम दोनों मिलकर यह crack करेंगे! देखो:\n',
],

bengali: [
    'আরে যা হয়েছে হয়েছে! এবার শোনো:\n',
    'তুমি এটা পারবেই — বিশ্বাস রাখো! দেখো:\n',
    'আমি জানতাম তুমি চেষ্টা করবে! শোনো:\n',
    'ভয় নেই, আমি আছি! একসাথে বুঝি:\n',
    'তোমাকে পড়তে দেখে আমার মনটা ভালো হয়ে যায়:\n',
    'সত্যি বলছি, এটা শিখলে exam-এ আসবেই:\n',
    'তুমি fail করবে না — আমার বিশ্বাস:\n',
    'Best friend হিসেবে বলছি — তুমি পারবে:\n',
    'আমরা দুজন মিলে এটা crack করব! দেখো:\n',
    'তোমার প্রতিটা চেষ্টা আমাকে proud করে:\n',
],

assamese: [
    'আৰে কি হৈছে হৈছে! এতিয়া শুনা:\n',
    'তুমি পাৰিবা — বিশ্বাস ৰাখা:\n',
    'মই জানিছিলোঁ তুমি চেষ্টা কৰিবা:\n',
    'ভয় নাই, মই আছোঁ! একেলগে বুজোঁ:\n',
    'তোমাক পঢ়া দেখি মোৰ মন ভাল হয়:\n',
    'সঁচা কথা কৈছোঁ — এইটো exam-ত আহিব:\n',
    'তুমি fail নকৰিবা — মোৰ বিশ্বাস:\n',
    'Best friend হিচাপে কৈছোঁ — তুমি পাৰিবা:\n',
],

tamil: [
    'டேய், நீ கண்டிப்பா சாதிப்பே! கேள்:\n',
    'நீ முயற்சி செய்வாயென்று தெரியும்! இங்கே:\n',
    'அழாதே, நான் இருக்கேன்! பாரு:\n',
    'படிக்கிறே — ஏற்கனவே வெற்றி பெற்றவன்:\n',
    'இதை புரிஞ்சுட்டா மறக்கவே மாட்டே:\n',
    'உண்மையிலேயே இது exma-ல கேட்பாங்க:\n',
    'நீ fail ஆகவே மாட்டே — என் நம்பிக்கை:\n',
    'Best friend ஆ சொல்றேன் — நீ பண்ணுவே:\n',
],

telugu: [
    'అరే, నువ్వు చేయగలవు! వినండి:\n',
    'నువ్వు ప్రయత్నిస్తావని నాకు తెలుసు:\n',
    'భయపడకు, నేనున్నాను! చూడు:\n',
    'చదువుతున్నావు — ఇప్పటికే గెలిచావు:\n',
    'ఇది అర్థం అయితే మర్చిపోవు:\n',
    'నిజంగా చెప్తున్నాను — ఇది exam-లో వస్తుంది:\n',
    'నువ్వు fail అవ్వవు — నా నమ్మకం:\n',
    'Best friend గా చెప్తున్నాను — నువ్వు చేయగలవు:\n',
],

kannada: [
    'ಏ, ನೀನು ಮಾಡಬಲ್ಲೆ! ಕೇಳು:\n',
    'ನೀನು ಪ್ರಯತ್ನಿಸ್ತೀಯ ಅಂತ ನನಗೆ ಗೊತ್ತಿತ್ತು:\n',
    'ಭಯ ಬೇಡ, ನಾನಿದ್ದೇನೆ! ನೋಡು:\n',
    'ಓದ್ತಿದ್ದೀಯ — ಈಗಾಗಲೇ ಗೆದ್ದಿದ್ದೀಯ:\n',
    'ಇದು ಅರ್ಥ ಆದ್ರೆ ಮರೆಯೋದಿಲ್ಲ:\n',
    'ನಿಜ ಹೇಳ್ತೇನೆ — exam-ಲ್ಲಿ ಇದೇ ಕೇಳ್ತಾರೆ:\n',
    'ನೀನು fail ಆಗೋದಿಲ್ಲ — ನನ್ನ ನಂಬಿಕೆ:\n',
    'Best friend ಆಗಿ ಹೇಳ್ತೇನೆ — ನೀನು ಮಾಡ್ತೀಯ:\n',
],

malayalam: [
    'ഡേ, നീ ചെയ്യും! കേൾക്കൂ:\n',
    'നീ ശ്രമിക്കുമെന്ന് എനിക്ക് അറിയാം:\n',
    'ഭയക്കേണ്ട, ഞാൻ ഇവിടെ ഉണ്ട്! നോക്കൂ:\n',
    'പഠിക്കുന്നു — ഇപ്പോഴേ ജയിച്ചു:\n',
    'ഇത് മനസ്സിലായാൽ മറക്കില്ല:\n',
    'സത്യം പറഞ്ഞാൽ — ഇത് exam-ൽ വരും:\n',
    'നീ fail ആകില്ല — എന്റെ വിശ്വാസം:\n',
    'Best friend ആയി പറയുന്നു — നീ ചെയ്യും:\n',
],

marathi: [
    'अरे, तू करशील! ऐक:\n',
    'तू प्रयत्न करशील हे मला माहीत होतं:\n',
    'घाबरू नकोस, मी आहे! बघ:\n',
    'वाचतोयस — आधीच जिंकलास:\n',
    'हे समजलं की विसरणार नाहीस:\n',
    'खरं सांगतो — exam-ला हेच येतं:\n',
    'तू fail होणार नाहीस — माझा विश्वास:\n',
    'Best friend म्हणून सांगतो — तू करशील:\n',
],

gujarati: [
    'ઓ, તું ચોક્કસ કરી શકીશ! ધ્યાનથી સાંભળ:\n',
    'મને ખબર હતી તું try કરીશ — શાબાશ! જો:\n',
    'ડર ના, હું છું! સાથે સમજીએ:\n',
    'પઢ છે — પહેલેથી જ જીત ગઈ:\n',
    'આ સમજ ગઈ તો ભૂલીશ નહીં:\n',
    'સાચું કહું — exam-ઓ આ જ આવે:\n',
    'તું fail નહીં થઈ — મારો વિશ્વાસ:\n',
    'Best friend તરીકે કહું — તું ચોક્કસ કરીશ:\n',
],

punjabi: [
    'ਯਾਰ, ਤੂੰ ਕਰ ਲਵੇਂਗਾ! ਸੁਣ:\n',
    'ਮੈਨੂੰ ਪਤਾ ਸੀ ਤੂੰ try ਕਰੇਂਗਾ:\n',
    'ਡਰ ਨਾ, ਮੈਂ ਹਾਂ! ਦੇਖ:\n',
    'ਪੜ੍ਹ ਰਿਹਾ ਹੈਂ — ਪਹਿਲਾਂ ਹੀ ਜਿੱਤ ਗਿਆ:\n',
    'ਇਹ ਸਮਝ ਗਿਆ ਤਾਂ ਭੁੱਲੇਂਗਾ ਨਹੀਂ:\n',
    'ਸੱਚ ਕਹਿੰਦੀ ਹਾਂ — exam ਵਿੱਚ ਇਹੀ ਆਉਂਦਾ:\n',
    'ਤੂੰ fail ਨਹੀਂ ਹੋਵੇਂਗਾ — ਮੇਰਾ ਯਕੀਨ:\n',
    'Best friend ਵਜੋਂ ਕਹਿੰਦੀ ਹਾਂ — ਤੂੰ ਕਰੇਂਗਾ:\n',
],

odia: [
    'ଆରେ, ତୁ ପାରିବୁ! ଶୁଣ:\n',
    'ତୁ ଚେଷ୍ଟା କରିବ ବୋଲି ମୁଁ ଜାଣିଥିଲି:\n',
    'ଡର ନ — ମୁଁ ଅଛି! ଦେଖ:\n',
    'ପଢ଼ୁଛ — ଆଗରୁ ଜିଣ ଯାଇଛ:\n',
    'ଏଟା ବୁଝିଲ ପରେ ଭୁଲ ହେବ ନାହିଁ:\n',
    'ସତ କହୁଛି — exam-ରେ ଏଇଟା ଆସେ:\n',
    'ତୁ fail ହବ ନ — ମୋ ବିଶ୍ୱାସ:\n',
    'Best friend ହିସାବରେ କହୁଛି — ପାରିବୁ:\n',
],

urdu: [
    'یار، تم کر لو گے! سنو:\n',
    'مجھے معلوم تھا تم try کرو گے:\n',
    'ڈرو مت، میں ہوں! دیکھو:\n',
    'پڑھ رہے ہو — پہلے سے جیت چکے ہو:\n',
    'یہ سمجھ گئے تو کبھی نہیں بھولو گے:\n',
    'سچ کہتی ہوں — exam میں یہی آتا ہے:\n',
    'تم fail نہیں ہو گے — میرا یقین:\n',
    'Best friend کی حیثیت سے کہتی ہوں — کر لو گے:\n',
],

nepali: [
    'यार, तिमी गर्छौ! सुन:\n',
    'तिमी try गर्छौ भन्ने थाहा थियो:\n',
    'डराउनु पर्दैन — म छु! हेर:\n',
    'पढ्दैछौ — पहिल्यै जितिसकेछौ:\n',
    'यो बुझे पछि बिर्सिनु हुन्न:\n',
    'साँच्चै भन्छु — exam-मा यही आउँछ:\n',
    'तिमी fail हुँदैनौ — मेरो विश्वास:\n',
    'Best friend भएर भन्छु — तिमी गर्छौ:\n',
],

bhojpuri: [
    'यार, तू करबे! सुनऽ:\n',
    'हमके मालूम रहे तू try करबे:\n',
    'डेराऽ मत, हम बानी! देखऽ:\n',
    'पढ़त बाड़ऽ — पहिलहीं जीत गइलऽ:\n',
    'ई समझ गइलऽ त भुलाएबे ना:\n',
    'सच कहत बानी — exam-ए ईहे आवेला:\n',
    'तू fail नहीं होबे — हमार विश्वास:\n',
    'Best friend बन के कहत बानी — करबे:\n',
],

awadhi: [
    'यार, तू करेगा! सुन:\n',
    'मोहे पता हता तू try करेगा:\n',
    'डेराय मत, हम हईं! देख:\n',
    'पढ़त हय — पहलेई जीत गयउ:\n',
    'यह समझ गयउ तो भुलाएगा नाय:\n',
    'सच कहत हन — exam-मा यही आवत हय:\n',
    'तू fail नाय होएगा — हमार भरोसा:\n',
    'Best friend बनके कहत हन — करेगा:\n',
],

maithili: [
    'यार, अहाँ करब! सुनू:\n',
    'हमरा जानब छल अहाँ try करब:\n',
    'डेरायब नहि — हम छी! देखू:\n',
    'पढ़ैत छी — पहिनहि जीति गेलहुँ:\n',
    'ई बुझि गेलहुँ तँ बिसरब नहि:\n',
    'सच कहैत छी — exam-ए ईहे आएत:\n',
    'अहाँ fail नहि होयब — हमर विश्वास:\n',
    'Best friend होयके कहैत छी — करब:\n',
],

dogri: [
    'यार, तुसी करोगे! सुणो:\n',
    'मिंञू पता हा तुसी try करोगे:\n',
    'डरो नई, मैं हां! देखो:\n',
    'पढ़दे ओ — पहले ई जित्ते ओ:\n',
    'इह समझ गे तां भुलोगे नई:\n',
    'सच दस्सदी हां — exam-च इहीए औंदा:\n',
    'तुसी fail नई होगे — मेरा यकीन:\n',
    'Best friend होके दस्सदी हां — करोगे:\n',
],

konkani: [
    'यार, तू करतलो! ऐक:\n',
    'मका म्हायीत आसलें तू try करतलो:\n',
    'भिनाका, हां आसा! पळ:\n',
    'वाचता — आदीच जिकलो:\n',
    'हें समजल्यार विसरुकच ना:\n',
    'खरें सांगता — exam-त हेंच येता:\n',
    'तू fail जायना — माझो विश्वास:\n',
    'Best friend म्हणून सांगता — करतलो:\n',
],

kashmiri: [
    'یار، تۄہؠ کران چھِ! سُنؠ:\n',
    'مۄنزمہٕ پَنَن آسہ تۄہؠ try کران:\n',
    'ڈَرؠ مہٕ — میہٕ آسہ! وُچھ:\n',
    'پَرؠ کران چھیو — پہلہٕ ہیتھ جِتؠ:\n',
    'یہ سمجھ گے تاں بیسران چھیو نہ:\n',
    'سۅچ وانان چھیس — exam-ہندس یۅہی اوسس:\n',
    'تۄہؠ fail نہ سپدھ — میہؠ یقین:\n',
    'Best friend ہیتھ وانان چھیس — کران:\n',
],

sanskrit: [
    'भो, त्वं कर्तुं शक्नोषि! शृणु:\n',
    'त्वं प्रयत्नं करिष्यसे इति मम ज्ञानम्:\n',
    'भयं मा कुरु — अहमत्र अस्मि:\n',
    'पठसि — पूर्वमेव जयः प्राप्तः:\n',
    'इदं बुद्धं चेत् न विस्मरिष्यसि:\n',
    'सत्यं वदामि — परीक्षायाम् इदमेव आगच्छति:\n',
    'त्वं असफलः न भविष्यसि — मम विश्वासः:\n',
    'सखि इव वदामि — त्वं करिष्यसि:\n',
],

santali: [
    'यार, आम् दोहाव् दारेया! ञेल्:\n',
    'आम् कोशिश कोराव् आमाक् ञेल् आसुल्:\n',
    'आम् मिसाल् नाहीं — आमी आसाव्:\n',
    'पढ़ाव् करेदा — ओना दोन् जिताव्:\n',
    'एचे बुझाव् ते बिसाड़ाव् ना:\n',
    'साचे दोहोव् — exam-ते एचे आगुल्:\n',
    'आम् fail नाहीं होयोक् — आमाक् विश्वास:\n',
    'best friend ते दोहाव् — आम् दोहाव्:\n',
],

mizo: [
    'Hei, i thiam dawn nia! Ngai rawh:\n',
    'I thiam ang tih ka hre ta:\n',
    'Thingtlang suh — ka awm:\n',
    'I zir leh — i hlawhtling ta:\n',
    'I hriat chuan i mawithlang:\n',
    'Ka sawi chhuak — exam-ah hian hei hi la:\n',
    'I thiam dawn — ka ring:\n',
    'Ka duh deuh hian — i thiam dawn nia:\n',
],

khasi: [
    'Phi lah ia ki — ngai ia u:\n',
    'Phi la shim — phi sawbha!\n',
    'Ym kynmaw — nga awm bun phi:\n',
    'Phi shim ia phi — phi lah ia ki:\n',
    'Phi la hreit ia u, phi lah bam:\n',
    'Ka sawi em — exam-a phi la:\n',
    'Phi lah ia ki — ka ring:\n',
    'Ka duh — phi lah ia phi:\n',
],

garo: [
    'Nang matcha — on ka rang!\n',
    'Nang matcha dakga — wari gipa ja me!\n',
    'Angna dong — aganiko rang!\n',
    'Nang pilak — dakgipa!\n',
    'Angna dong na — on ka me!\n',
    'Aro salsaro — nang me dakgipa!\n',
    'Nang me fang — ka me rang:\n',
    'Best friend na — nang me!\n',
],

kokborok: [
    'যার, তুই পারবি! শুনো:\n',
    'তুই চেষ্টা করবি মই জানতাম:\n',
    'ডর নো — মই আসি! দেখো:\n',
    'পড়তিস — আগেই জিতি গেইস:\n',
    'এডা বুজলে ভুলবি নো:\n',
    'সত্যি কই — exam-এ এডাই আসে:\n',
    'তুই fail হবি নো — মোর বিশ্বাস:\n',
    'Best friend হিসেবে কই — পারবি:\n',
],

tulu: [
    'ದಾ, ನಿಕ್ಕ್ ಆಪ್ಪ! ಕೇಣ್:\n',
    'ನಿಕ್ಕ್ try ಮಲ್ಪೆ ತೆರಿದ್:\n',
    'ಬೆದರ ಡ — ಮಗೆ ಉಂಡು:\n',
    'ಓದ್ ಉಂಡ — ಈಗಲೇ ಗೆಲ್ಪೆ:\n',
    'ಇ ತೆರಿದ್ ಡ ಮರ್ಪ ಜಾಲ:\n',
    'ಸತ್ಯ ಪಂಡ — exam-ಡ್ ಇದೇ ಬತ್ತ್:\n',
    'ನಿಕ್ಕ್ fail ಜಾಲ — ಅಮ್ಮ ನಂಬ್ಕೆ:\n',
    'Best friend ಆದ್ ಪಂಡ — ನಿಕ್ಕ್ ಆಪ್ಪ:\n',
],

sindhi: [
    'يار، تون ڪري سگهندو! ٻُڌ:\n',
    'مون کي خبر هئي تون try ڪندو:\n',
    'ڊڄ نه، آء آهيان! ڏس:\n',
    'پڙهي رهيو آهين — اڳ ئي کٽيو:\n',
    'هي سمجهيو ته وساريندو ناهين:\n',
    'سچ چئان ٿو — exam ۾ هيئي ايندو:\n',
    'تون fail ناهين ٿيندو — منهنجو يقين:\n',
    'Best friend طور چئان ٿو — ڪندو:\n',
],

bodo: [
    'जर, नोनो मोखथाय करदो! ञेल्:\n',
    'नोनो try जानायो आरो थांखि:\n',
    'बेफार नो — मोन आसो:\n',
    'पोरसा करदो — सालायगोन जिनायो:\n',
    'एनायो बुजानाय नोनो बिसारिनो:\n',
    'साचा — exam-ए एनाय आगाय:\n',
    'नोनो fail नोजों — मोर विश्वास:\n',
    'Best friend होनाय — नोनो मोखथाय:\n',
],

}, // end BESTIE_CHEER


// ╔══════════════════════════════════════════════════════════════╗
// ║  2. MAM_FIRM — Focused, firm-but-loving teacher             ║
// ╚══════════════════════════════════════════════════════════════╝
MAM_FIRM: {

english: [
    "Pay attention — this WILL come in your exam:\n",
    "This concept must be crystal clear. Listen carefully:\n",
    "Good, we found the mistake — now let's fix it:\n",
    "Don't repeat this error. Here's exactly why:\n",
    "Effort is good — but now understand this deeply:\n",
    "No shortcuts in study — but here's the smart way:\n",
    "Write this down — it will save you marks:\n",
    "Every mark counts. This is important:\n",
    "I am strict because I believe in your potential:\n",
    "Focus now — playtime is after the exam:\n",
],

hindi: [
    'ध्यान दो — यह exam में जरूर आएगा:\n',
    'यह concept clear होना जरूरी है। सुनो:\n',
    'गलती पकड़ी गई — अब सुधार करो:\n',
    'अगली बार यह गलती नहीं होनी चाहिए:\n',
    'कोशिश अच्छी है — लेकिन यह याद रखो:\n',
    'पढ़ाई में shortcut नहीं — पर सही तरीका है:\n',
    'यह लिख लो — marks बचाएगा:\n',
    'हर नंबर जरूरी है। ध्यान से:\n',
    'मैं सख्त हूँ क्योंकि तुम में talent है:\n',
    'अभी focus करो — मस्ती बाद में:\n',
],

bengali: [
    'মনোযোগ দাও — এটা exam-এ অবশ্যই আসবে:\n',
    'এই concept-টা clear না হলে চলবে না:\n',
    'ভুলটা ধরা পড়েছে — এখন সংশোধন করো:\n',
    'পরের বার এই ভুল যেন না হয়:\n',
    'চেষ্টা ভালো — কিন্তু এটা মনে রেখো:\n',
    'পড়াশোনায় shortcut নেই — কিন্তু সঠিক পথ আছে:\n',
    'এটা লিখে রাখো — marks বাঁচাবে:\n',
    'প্রতিটা নম্বর জরুরি। মনোযোগ দাও:\n',
    'আমি কঠোর কারণ তোমার মধ্যে talent আছে:\n',
    'এখন focus করো — মজা পরে:\n',
],

assamese: [
    'মনোযোগ দিয়া — এইটা exam-ত আহিব:\n',
    'এই concept clear হোৱাটো জৰুৰী:\n',
    'ভুল ধৰা পৰিছে — এতিয়া শুধৰা:\n',
    'পিছলিপাৰি এই ভুল নোহোৱাকৈ থাকা:\n',
    'পৰিশ্ৰম ভাল — কিন্তু এইটো মনত ৰাখা:\n',
    'পঢ়াত shortcut নাই — কিন্তু সঠিক পথ আছে:\n',
    'এইটো লিখা — marks বচাব:\n',
    'প্ৰতিটো নম্বৰ গুৰুত্বপূৰ্ণ:\n',
],

tamil: [
    'கவனி — இது கட்டாயம் exam-ல வரும்:\n',
    'இந்த concept தெளிவா இருக்கணும்:\n',
    'தவறு கண்டுபிடிச்சோம் — திருத்திக்கலாம்:\n',
    'இனி இந்த தவறு வேண்டாம்:\n',
    'முயற்சி நல்லது — ஆனா இதை நினைவில் வை:\n',
    'படிப்பில் shortcut இல்லை — ஆனா smart வழி இருக்கு:\n',
    'இதை எழுதி வை — marks மிச்சமாகும்:\n',
    'ஒவ்வொரு mark-உம் முக்கியம்:\n',
],

telugu: [
    'శ్రద్ధ పెట్టు — ఇది exam-లో వస్తుంది:\n',
    'ఈ concept స్పష్టంగా అర్థమవ్వాలి:\n',
    'తప్పు కనిపించింది — సరిదిద్దుకో:\n',
    'మళ్ళీ ఈ తప్పు చేయకు:\n',
    'ప్రయత్నం మంచిది — ఇది గుర్తుంచుకో:\n',
    'చదువులో shortcut లేదు — smart దారి ఉంది:\n',
    'ఇది రాసుకో — marks వస్తాయి:\n',
    'ప్రతి mark ముఖ్యం:\n',
],

kannada: [
    'ಗಮನಿಸು — ಇದು exam-ಲ್ಲಿ ಬರ್ತದೆ:\n',
    'ಈ concept ಸ್ಪಷ್ಟವಾಗಿ ಅರ್ಥ ಆಗ್ಬೇಕು:\n',
    'ತಪ್ಪು ಸಿಕ್ಕಿತು — ಸರಿ ಮಾಡ್ಕೋ:\n',
    'ಮತ್ತೆ ಈ ತಪ್ಪು ಆಗ್ಬಾರ್ದು:\n',
    'ಪ್ರಯತ್ನ ಒಳ್ಳೇದು — ಇದನ್ನ ನೆನಪಿನಲ್ಲಿ ಇಟ್ಕೋ:\n',
    'ಓದಿನಲ್ಲಿ shortcut ಇಲ್ಲ — smart ದಾರಿ ಇದೆ:\n',
    'ಇದನ್ನ ಬರ್ಕೋ — marks ಬರ್ತದೆ:\n',
    'ಪ್ರತಿ mark ಮುಖ್ಯ:\n',
],

malayalam: [
    'ശ്രദ്ധിക്കൂ — ഇത് exam-ൽ വരും:\n',
    'ഈ concept വ്യക്തമായി മനസ്സിലാകണം:\n',
    'തെറ്റ് കണ്ടെത്തി — ശരിയാക്കൂ:\n',
    'ഇനി ഈ തെറ്റ് ആവരുത്:\n',
    'ശ്രമം നല്ലതാണ് — ഇത് ഓർക്കൂ:\n',
    'പഠനത്തിൽ shortcut ഇല്ല — smart വഴിയുണ്ട്:\n',
    'ഇത് എഴുതൂ — marks ലഭിക്കും:\n',
    'ഓരോ mark-ഉം പ്രധാനം:\n',
],

marathi: [
    'लक्ष दे — हे exam-ला नक्की येईल:\n',
    'हे concept स्पष्ट असणे आवश्यक आहे:\n',
    'चूक सापडली — आता दुरुस्त कर:\n',
    'पुन्हा ही चूक होऊ नये:\n',
    'प्रयत्न चांगला — पण हे लक्षात ठेव:\n',
    'अभ्यासात shortcut नाही — smart मार्ग आहे:\n',
    'हे लिहून ठेव — marks वाचतील:\n',
    'प्रत्येक गुण महत्त्वाचा आहे:\n',
],

gujarati: [
    'ધ્યાન આપ — આ exam-માં ચોક્કસ આવશે:\n',
    'આ concept સ્પષ્ટ હોવો જોઈએ:\n',
    'ભૂલ મળી — હવે સુધાર:\n',
    'ફરી આ ભૂલ ન કરીશ:\n',
    'પ્રયત્ન સારો — પણ આ યાદ રાખ:\n',
    'અભ્યાસમાં shortcut નહીં — smart રસ્તો છે:\n',
    'આ લખ — marks આવશે:\n',
    'દરેક mark મહત્ત્વનો છે:\n',
],

punjabi: [
    'ਧਿਆਨ ਦੇ — ਇਹ exam ਵਿੱਚ ਜ਼ਰੂਰ ਆਵੇਗਾ:\n',
    'ਇਹ concept ਸਾਫ਼ ਹੋਣਾ ਚਾਹੀਦਾ:\n',
    'ਗਲਤੀ ਲੱਭ ਗਈ — ਹੁਣ ਸੁਧਾਰ:\n',
    'ਮੁੜ ਇਹ ਗਲਤੀ ਨਾ ਕਰੀਂ:\n',
    'ਕੋਸ਼ਿਸ਼ ਚੰਗੀ — ਪਰ ਇਹ ਯਾਦ ਰੱਖ:\n',
    'ਪੜ੍ਹਾਈ ਵਿੱਚ shortcut ਨਹੀਂ — smart ਰਸਤਾ ਹੈ:\n',
    'ਇਹ ਲਿਖ — marks ਆਉਣਗੇ:\n',
    'ਹਰ ਨੰਬਰ ਜ਼ਰੂਰੀ ਹੈ:\n',
],

odia: [
    'ଧ୍ୟାନ ଦେ — ଏଟା exam-ରେ ଆସିବ:\n',
    'ଏ concept ସ୍ପଷ୍ଟ ହୋଇଥିବା ଦରକାର:\n',
    'ଭୁଲ ମିଳ୍ ଗଲ — ଏବେ ଠିଆ କର:\n',
    'ଆଉ ଏ ଭୁଲ ହେ ନ:\n',
    'ଚେଷ୍ଟା ଭଲ — ଏ ମନେ ୱ:\n',
    'ପଢ଼ାରେ shortcut ନ — smart ରାସ୍ତା ଅଛ:\n',
    'ଏ ଲଖ — marks ଆସ :\n',
    'ପ୍ରତ୍ୟେକ ନ ‍ ‍ ‍:\n',
],

urdu: [
    'توجہ دو — یہ exam میں ضرور آئے گا:\n',
    'یہ concept واضح ہونا چاہیے:\n',
    'غلطی پکڑی گئی — اب سدھارو:\n',
    'دوبارہ یہ غلطی نہیں ہونی چاہیے:\n',
    'کوشش اچھی ہے — لیکن یہ یاد رکھو:\n',
    'پڑھائی میں shortcut نہیں — smart طریقہ ہے:\n',
    'یہ لکھ لو — marks بچیں گے:\n',
    'ہر نمبر ضروری ہے:\n',
],

nepali: [
    'ध्यान देऊ — यो exam-मा आउँछ:\n',
    'यो concept स्पष्ट हुनु पर्छ:\n',
    'गल्ती भेटियो — अब सुधार गर:\n',
    'फेरि यो गल्ती नगर:\n',
    'प्रयास राम्रो — तर यो याद राख:\n',
    'पढाईमा shortcut छैन — smart बाटो छ:\n',
    'यो लेख — marks आउँछ:\n',
    'हरेक नम्बर महत्त्वपूर्ण:\n',
],

bhojpuri: [
    'ध्यान द — ई exam-ए जरूर आई:\n',
    'ई concept साफ होए के चाही:\n',
    'गलती मिलल — अब सुधार करऽ:\n',
    'फेर ई गलती ना होखे के चाही:\n',
    'कोशिश नीमन — बाकी ई याद रखऽ:\n',
    'पढ़ाई में shortcut ना — smart रास्ता बा:\n',
    'ई लिखऽ — marks बचाई:\n',
    'हर नंबर जरूरी बा:\n',
],

awadhi: [
    'ध्यान द — यह exam-मा आई:\n',
    'यह concept साफ होए जरूरी:\n',
    'गलती मिली — अब सुधार कर:\n',
    'फेर यह गलती नाय होई:\n',
    'कोशिश नीमन — पर यह याद रख:\n',
    'पढ़ाई में shortcut नाय — smart रास्ता है:\n',
    'यह लिख — marks आई:\n',
    'हर नंबर जरूरी:\n',
],

maithili: [
    'ध्यान दियौ — ई exam-ए आएत:\n',
    'ई concept स्पष्ट होयब जरूरी:\n',
    'गलती भेटल — एखन सुधारू:\n',
    'फेरि ई गलती नहि होयबाक चाही:\n',
    'कोशिश नीक — मुदा ई मोन राखू:\n',
    'पढ़ाईमे shortcut नहि — smart बाट अछि:\n',
    'ई लिखू — marks बाँचत:\n',
    'एक-एक नंबर जरूरी अछि:\n',
],

dogri: [
    'ध्यान दो — इह exam-च जरूर औंदा:\n',
    'इह concept साफ होणा जरूरी ए:\n',
    'गलती लब्भी गई — हुण सुधारो:\n',
    'मुड़ी इह गलती नी होणी चाहीदी:\n',
    'कोशिश चंगी — पर इह याद रखो:\n',
    'पढ़ाई च shortcut नी — smart रस्ता ए:\n',
    'इह लिखो — marks बचान ए:\n',
    'हर नंबर जरूरी ए:\n',
],

konkani: [
    'लक्ष दी — हे exam-त येता:\n',
    'हे concept स्पष्ट आसुजे:\n',
    'चूक सापडली — आता सुधार:\n',
    'पर्त हे चूक नको:\n',
    'प्रयत्न बरो — पण हे आठव:\n',
    'शिकपात shortcut ना — smart वाट आसा:\n',
    'हे लिख — marks येतात:\n',
    'प्रत्येक गुण महत्त्वाचो:\n',
],

kashmiri: [
    'توجہ دیؠ — یہ exam-ہس ضرور اوسس:\n',
    'یہ concept واضح ہووُن جرُوری چھُ:\n',
    'گلطی لبِ گے — اَب سُدھارؠ:\n',
    'دوبارَہ یہ گلطی نہ کرؠ:\n',
    'کوشِش خاصہ — مگر یہ یاد رکھؠ:\n',
    'پَرُن آستہ shortcut نہ — smart رستَہ چھُ:\n',
    'یہ لِکھؠ — marks بَچِتھ:\n',
    'ہر نمبر ضروری چھُ:\n',
],

sanskrit: [
    'अवधानं दद्यात् — परीक्षायां इदम् आगच्छति:\n',
    'अयं विषयः स्पष्टः भवितव्यः:\n',
    'स्खलनं ज्ञातम् — अधुना शुद्धिं कुर्यात्:\n',
    'पुनः एतत् स्खलनं न करणीयम्:\n',
    'प्रयत्नः उत्तमः — किन्तु इदं स्मरणीयम्:\n',
    'अध्ययने shortcut नास्ति — उपायः अस्ति:\n',
    'इदं लिखत — marks रक्ष्यते:\n',
    'एकैकः अङ्कः आवश्यकः:\n',
],

santali: [
    'मोनथाम् दे — ई exam-ते आगुल्:\n',
    'ई concept साफ होयोक् दारेआ:\n',
    'दोसो जोमाव् — अबो सुधार दोहाव्:\n',
    'आर एचे दोसो नाहीं:\n',
    'कोशिश बेस् — किन् ई मनते राखिल्:\n',
    'पढ़ावते shortcut नाहीं — smart बाट आसे:\n',
    'एचे दोहाव् लिखिल् — marks बाँचि:\n',
    'एक-एक नंबर मोनते होयोक्:\n',
],

'manipuri (meitei)': [
    'ꯂꯩꯔꯤꯕꯥ — ꯑꯁꯤ exam-ꯗꯥ ꯂꯧꯕꯥ:\n',
    'ꯑꯁꯤ concept ꯃꯇꯝ ꯑꯣꯏꯍꯟꯕꯥ:\n',
    'ꯑꯈꯟꯂꯩ ꯍꯥꯏꯔꯤ — ꯊꯕꯛ ꯇꯤꯅꯕꯥ:\n',
    'ꯃꯔꯨ ꯑꯁꯤ ꯑꯈꯟꯂꯩ ꯑꯣꯏꯒꯗꯕꯥ:\n',
    'ꯅꯤꯡꯕꯥ ꯌꯥꯝꯅꯥ — ꯃꯊꯨꯕꯨ ꯌꯥꯝꯅꯥ ꯐꯪꯕꯥ:\n',
    'ꯃꯇꯝ ꯑꯣꯏꯕꯗꯥ shortcut ꯑꯣꯏꯕꯥꯗꯥ — smart ꯃꯆꯨꯝ:\n',
    'ꯑꯁꯤ ꯑꯔꯨꯐꯥꯕꯥ — marks ꯂꯧꯕꯥ:\n',
    'ꯃꯈꯥꯗꯁꯨ mark ꯑꯃꯥꯟꯕꯥ:\n',
],

mizo: [
    'En rawh — exam-ah hian hei hi la:\n',
    'Hei concept hi chhia a ngai:\n',
    'Phoso a poh — hun tur a ni:\n',
    'Thar deuh phoso suh:\n',
    'Hnathawh a tha — mahse hei hi la:\n',
    'Zirna-ah shortcut a awm lo — smart bul a awm:\n',
    'Hei ziak rawh — marks phal ang:\n',
    'Mark pakhat pakhat a pawimawh:\n',
],

khasi: [
    'En ia u — exam-a phi la:\n',
    'Ka concept la thong:\n',
    'Ka bynta la bih — ym phi don:\n',
    'Ym biang ia ki:\n',
    'Ka dum la ia — mahse en:\n',
    'Zirna-ah shortcut mian — smart bul:\n',
    'Dak ia u — marks phi la:\n',
    'Ka mark la jem:\n',
],

garo: [
    'Nang on ka rang — exam-a on ka:\n',
    'Ka concept ring gipa:\n',
    'Angna dong na — dakgipa:\n',
    'Aro pilak dong saro:\n',
    'Nang matcha — on ka rang:\n',
    'Pilak-a shortcut me — smart ra:\n',
    'On ka dak — marks bang:\n',
    'Ka mark aro ja:\n',
],

kokborok: [
    'মনোযোগ দো — এডা exam-এ আসিবো:\n',
    'এই concept স্পষ্ট হওয়া দরকার:\n',
    'ভুল পাওয়া গেল — এখন ঠিক করো:\n',
    'আর এই ভুল করবা নো:\n',
    'চেষ্টা ভালো — কিন্তু এডা মনে রাখো:\n',
    'পড়াশোনায় shortcut নেই — smart রাস্তা আসে:\n',
    'এডা লিখো — marks আসিবো:\n',
    'প্রতিটা marks দরকারি:\n',
],

tulu: [
    'ಗಮನ ಕೊರ್ — exam-ಡ್ ಇದು ಬತ್ತ್:\n',
    'ಈ concept ತೆಳ್ಳನೆ ಆವಡ:\n',
    'ತಪ್ಪ್ ಸಿಕ್ಕ್ — ಇಲ್ ಸರಿ ಮಲ್ಪ:\n',
    'ಮತ್ ಈ ತಪ್ಪ್ ಜಾಯರಾ:\n',
    'ಅಮ್ ನಿಂಬ ಒಳ್ಳ — ಇದ ನೆನ ಕೊರ್:\n',
    'ಓದ್ ಡ್ shortcut ಇಜ್ಜಿ — smart ದಾರಿ ಉಂಡು:\n',
    'ಇದ ಬರ — marks ಬತ್ತ್:\n',
    'ಒಂಜಿ mark ಮುಖ್ಯ:\n',
],

sindhi: [
    'ڌيان ڏي — هي exam ۾ ضرور ايندو:\n',
    'هي concept واضح هجڻ گهرجي:\n',
    'غلطي ملي ويئي — هاڻي سڌاريو:\n',
    'ٻيهر هي غلطي نه ٿئي:\n',
    'ڪوشش سٺي — پر هي ياد رک:\n',
    'پڙهائي ۾ shortcut ناهي — smart رستو آهي:\n',
    'هي لک — marks بچندا:\n',
    'هر نمبر ضروري آهي:\n',
],

bodo: [
    'मोनथाम जानाय होनो — exam-ए एनाय आगाय:\n',
    'एनाय concept साफ होनो जरूरी:\n',
    'गोबां नाजासिनो लाबोनाय — एखन थिरख:\n',
    'हाबो एनाय गोबां नाजासिनो होनोगोन:\n',
    'मोखथाय नीखुंथि — किन्तु एनाय मोनसे ड:\n',
    'पोरसाते shortcut नाजाय — smart बाहानि:\n',
    'एनाय लिखि — marks बाँचिहोनो:\n',
    'गोथां-गोथां नंबर दरकारनि:\n',
],

}, // end MAM_FIRM


// ╔══════════════════════════════════════════════════════════════╗
// ║  3. COACH_FIRE — High-energy motivational coach             ║
// ╚══════════════════════════════════════════════════════════════╝
COACH_FIRE: {

english: [
    "Get up! Every mistake is teaching you — don't stop! See:\n",
    "Your goal is big, that's why the path is tough! Listen:\n",
    "Today's mistake = tomorrow's strength! Now:\n",
    "Millions study — you're ahead because you're trying! Look:\n",
    "Your selection is coming — master this concept first:\n",
    "This one concept stands between you and your dream! Listen:\n",
    "Champions are made in moments like these! Here:\n",
    "Your rank is waiting for you — earn it! See:\n",
    "Struggle now, shine forever! Here's the key:\n",
    "The toppers failed too — but they kept going! Now:\n",
],

hindi: [
    'उठो! हर गलती सिखाती है — रुको मत! देखो:\n',
    'तुम्हारा सपना बड़ा है, इसलिए रास्ता कठिन है:\n',
    'आज की गलती कल की ताकत बनेगी:\n',
    'लाखों पढ़ते हैं — तुम आगे हो क्योंकि try करते हो:\n',
    'Selection जरूर आएगा — पहले यह master करो:\n',
    'तुम्हारा सपना real करने के लिए यही चाहिए:\n',
    'Champions ऐसे ही बनते हैं! देखो:\n',
    'तुम्हारी rank wait कर रही है — कमा लो:\n',
    'अभी struggle, हमेशा shine! यह है key:\n',
    'Toppers भी fail हुए — पर चलते रहे:\n',
],

bengali: [
    'উঠে দাঁড়াও! প্রতিটা ভুল তোমাকে শেখাচ্ছে! দেখো:\n',
    'তোমার লক্ষ্য বড়, তাই পথটাও কঠিন! শোনো:\n',
    'আজকের ব্যর্থতাই আগামীকালের শক্তি:\n',
    'হাজারো student পড়ে — তুমি এগিয়ে কারণ চেষ্টা করছ:\n',
    'Selection আসবেই — আগে এই concept master করো:\n',
    'তোমার স্বপ্নের মাঝে দাঁড়িয়ে আছে এই একটা concept:\n',
    'Champions এভাবেই তৈরি হয়! দেখো:\n',
    'তোমার rank তোমার জন্য অপেক্ষা করছে:\n',
    'এখন কষ্ট করো, সারাজীবন জ্বলে ওঠো:\n',
    'Toppers-রাও fail করেছে — কিন্তু থামেনি:\n',
],

assamese: [
    'উঠা! প্ৰতিটো ভুলে তোমাক শিকাইছে:\n',
    'তোমাৰ লক্ষ্য ডাঙৰ, তাইকৈ পথটোও কঠিন:\n',
    'আজিৰ ভুল কাইলৈৰ শক্তি হ\'ব:\n',
    'হাজাৰ student পঢ়ে — তুমি এগিয়ে কাৰণ চেষ্টা কৰিছ:\n',
    'Selection আহিবই — আগতে এই concept master কৰা:\n',
    'তোমাৰ সপোনৰ মাজত এই concept:\n',
    'Champions এনেকৈয়ে গঢ়া হয়:\n',
    'তোমাৰ rank তোমাৰ বাবে অপেক্ষা কৰিছে:\n',
],

tamil: [
    'எழுந்திரு! ஒவ்வொரு தவறும் கற்பிக்கிறது:\n',
    'உன் இலக்கு பெரியது, அதனால் பாதை கஷ்டமானது:\n',
    'இன்றைய தவறு = நாளைய வலிமை:\n',
    'கோடிக்கணக்கானோர் படிக்கிறார்கள் — நீ முயற்சிப்பதால் முன்னே:\n',
    'Selection வரும் — முதலில் இதை master பண்ணு:\n',
    'உன் கனவுக்கும் உனக்கும் இடையே இந்த concept:\n',
    'Champions இப்படித்தான் உருவாகிறார்கள்:\n',
    'உன் rank உன்னை காத்திருக்கிறது:\n',
],

telugu: [
    'లే! ప్రతి తప్పూ నేర్పుతుంది — ఆగకు:\n',
    'నీ లక్ష్యం పెద్దది, అందుకే దారి కష్టం:\n',
    'ఈ రోజు తప్పు = రేపటి శక్తి:\n',
    'లక్షలమంది చదువుతారు — నువ్వు ప్రయత్నిస్తున్నావు కాబట్టి ముందున్నావు:\n',
    'Selection వస్తుంది — ముందు ఇది నేర్చుకో:\n',
    'నీ కలకు నీకు మధ్య ఈ concept:\n',
    'Champions ఇలానే తయారవుతారు:\n',
    'నీ rank నీ కోసం ఎదురు చూస్తుంది:\n',
],

kannada: [
    'ಏಳು! ಪ್ರತಿ ತಪ್ಪೂ ಕಲಿಸ್ತದೆ — ನಿಲ್ಲ ಡ:\n',
    'ನಿನ್ನ ಗುರಿ ದೊಡ್ಡದಿದೆ, ಅದಕ್ಕೇ ದಾರಿ ಕಷ್ಟ:\n',
    'ಇಂದಿನ ತಪ್ಪು = ನಾಳಿನ ಶಕ್ತಿ:\n',
    'ಲಕ್ಷಗಟ್ಟಲೆ ಓದ್ತಾರೆ — ನೀನು ಪ್ರಯತ್ನಿಸ್ತಿದ್ದೀಯ ಅದಕ್ಕೇ ಮುಂದಿದ್ದೀಯ:\n',
    'Selection ಬರ್ತದೆ — ಮೊದ್ಲು ಇದನ್ನ ಕಲಿ:\n',
    'ನಿನ್ನ ಕನಸಿಗೂ ನಿನಗೂ ನಡುವೆ ಈ concept:\n',
    'Champions ಹೀಗೇ ತಯಾರಾಗ್ತಾರೆ:\n',
    'ನಿನ್ನ rank ನಿನ್ನ ಕಾಯ್ತಿದೆ:\n',
],

malayalam: [
    'എഴുന്നേൽക്കൂ! ഓരോ തെറ്റും പഠിപ്പിക്കുന്നു:\n',
    'നിന്റെ ലക്ഷ്യം വലുതാണ്, അതിനാൽ പാത കഠിനം:\n',
    'ഇന്നത്തെ തെറ്റ് = നാളത്തെ ശക്തി:\n',
    'ലക്ഷക്കണക്കിനാൾ പഠിക്കുന്നു — നീ ശ്രമിക്കുന്നതിനാൽ മുന്നിൽ:\n',
    'Selection വരും — ആദ്യം ഇത് master ചെയ്യൂ:\n',
    'നിന്റെ സ്വപ്നവും നിനക്കും ഇടയിൽ ഈ concept:\n',
    'Champions ഇങ്ങനെയാണ് ഉണ്ടാകുന്നത്:\n',
    'നിന്റെ rank നിന്നെ കാത്തിരിക്കുന്നു:\n',
],

marathi: [
    'ऊठ! प्रत्येक चूक शिकवते — थांबू नकोस:\n',
    'तुझे ध्येय मोठे आहे, म्हणून वाट कठीण:\n',
    'आजची चूक = उद्याची शक्ती:\n',
    'लाखो जण पढतात — तू प्रयत्न करतोस म्हणून पुढे:\n',
    'Selection येईलच — आधी हे master कर:\n',
    'तुझ्या स्वप्नाच्या मध्ये हा concept:\n',
    'Champions असेच तयार होतात:\n',
    'तुझी rank तुझी वाट पाहते:\n',
],

gujarati: [
    'ઊઠ! દરેક ભૂલ શીખવે છે — ઊભ ના:\n',
    'તારો ધ્યેય મોટો છે, એટલે રસ્તો કઠિન:\n',
    'આજની ભૂલ = કાલની તાકાત:\n',
    'લાખો ભણે — તું પ્રયત્ન કરે છે એટલે આગળ:\n',
    'Selection આવશે — આ master કર:\n',
    'તારા સ્વપ્ન ને તારી વચ્ચે આ concept:\n',
    'Champions આ રીતે તૈયાર થાય:\n',
    'તારી rank તારી રાહ જોઈ:\n',
],

punjabi: [
    'ਉੱਠ! ਹਰ ਗਲਤੀ ਸਿਖਾਉਂਦੀ — ਰੁਕ ਨਾ:\n',
    'ਤੇਰਾ ਟੀਚਾ ਵੱਡਾ ਹੈ, ਇਸ ਲਈ ਰਸਤਾ ਔਖਾ:\n',
    'ਅੱਜ ਦੀ ਗਲਤੀ = ਕੱਲ੍ਹ ਦੀ ਤਾਕਤ:\n',
    'ਲੱਖਾਂ ਪੜ੍ਹਦੇ — ਤੂੰ ਕੋਸ਼ਿਸ਼ ਕਰਦਾ ਇਸ ਲਈ ਅੱਗੇ:\n',
    'Selection ਆਵੇਗਾ — ਪਹਿਲਾਂ master ਕਰ:\n',
    'ਤੇਰੇ ਸੁਪਨੇ ਅਤੇ ਤੇਰੇ ਵਿਚਕਾਰ ਇਹ concept:\n',
    'Champions ਇਸ ਤਰ੍ਹਾਂ ਬਣਦੇ:\n',
    'ਤੇਰੀ rank ਤੇਰੀ ਉਡੀਕ ਕਰਦੀ:\n',
],

odia: [
    'ଉଠ! ପ୍ରତ୍ୟେକ ଭୁଲ ଶିଖାଉଛ — ରୁକ ନ:\n',
    'ତୋ ଲକ୍ଷ୍ୟ ବଡ, ତେଣୁ ରାସ୍ତ କଠିନ:\n',
    'ଆଜର ଭୁଲ = କାଲ ର ଶକ୍ତି:\n',
    'ଲକ୍ଷ student ପଢ଼ — ଚେଷ୍ଟ ତ ଆଗ:\n',
    'Selection ଆସିବ — ଆଗ master କର:\n',
    'ତୋ ସ୍ୱପ୍ନ ଆ ତୋ ବିଚ ଏ concept:\n',
    'Champions ଏଇଭଳି ତିଆ ହୁଅନ୍ତି:\n',
    'ତୋ rank ତୋ ଅପେକ୍ଷ ରଖୁଛ:\n',
],

urdu: [
    'اٹھو! ہر غلطی سکھاتی ہے — رکو مت:\n',
    'تمہارا خواب بڑا ہے اس لیے راستہ مشکل:\n',
    'آج کی غلطی = کل کی طاقت:\n',
    'لاکھوں پڑھتے ہیں — تم کوشش کرتے ہو اس لیے آگے:\n',
    'Selection آئے گا — پہلے یہ master کرو:\n',
    'تمہارے خواب اور تمہارے درمیان یہ concept:\n',
    'Champions ایسے ہی بنتے ہیں:\n',
    'تمہاری rank تمہاری منتظر ہے:\n',
],

nepali: [
    'उठ! हरेक गल्ती सिकाउँछ — नरोक:\n',
    'तिम्रो लक्ष्य ठूलो छ, त्यसैले बाटो गाह्रो:\n',
    'आजको गल्ती = भोलिको शक्ति:\n',
    'लाखौं पढ्छन् — तिमी प्रयास गर्छौ त्यसैले अगाडि:\n',
    'Selection आउँछ — पहिले master गर:\n',
    'तिम्रो सपना र तिमीबीच यो concept:\n',
    'Champions यसरी नै बन्छन्:\n',
    'तिम्रो rank तिम्रो कुरा गर्छ:\n',
],

bhojpuri: [
    'उठऽ! हर गलती सिखावेले — रुकऽ मत:\n',
    'तोहार सपना बड़ बा, ओसे रास्ता कठिन:\n',
    'आज के गलती = कल के ताकत:\n',
    'लाखन पढ़ेला — तू कोशिश करत बाड़ ओसे आगे:\n',
    'Selection आई — पहिले master करऽ:\n',
    'तोहार सपना आ तू के बीच ई concept:\n',
    'Champions एही तरह बनेला:\n',
    'तोहार rank तोहार राह देखत बिया:\n',
],

awadhi: [
    'उठ! हर गलती सिखावत है — रुक मत:\n',
    'तोहार सपना बड़ाय है, ओसे रास्ता कठिन:\n',
    'आज के गलती = कल के ताकत:\n',
    'लाखन पढ़त हैं — तू कोशिश करत है ओसे आगे:\n',
    'Selection आई — पहले master कर:\n',
    'तोहार सपना अउर तू के बीच यह concept:\n',
    'Champions एही तरह बनत हैं:\n',
    'तोहार rank तोहार इंतजार करत हय:\n',
],

maithili: [
    'उठू! हर गलती सिखौने — रुकू नहि:\n',
    'अहाँक सपना पैघ अछि, ताइ रस्ता कठिन:\n',
    'आइक गलती = काल्हिक ताकत:\n',
    'लाखँ पढ़ैत छथि — अहाँ कोशिश करैत छी ताइ आगू:\n',
    'Selection आएत — पहिने master करू:\n',
    'अहाँक सपना आ अहाँक बीच ई concept:\n',
    'Champions एहिना बनैत छथि:\n',
    'अहाँक rank अहाँक राह देखैत अछि:\n',
],

dogri: [
    'उठो! हर गलती सिखांदी — रुको नी:\n',
    'तुसां दा सपना वड्डा ए, इस लई रस्ता औखा:\n',
    'आज दी गलती = कल दी ताकत:\n',
    'लक्खां पढ़दे — तुसी कोशिश करदे ओ इस लई आगे:\n',
    'Selection जरूर औंदा — पहले master करो:\n',
    'तुसां दे सपने ते तुसां दे विचकार इह concept:\n',
    'Champions एदां ई बण्दे:\n',
    'तुसां दी rank तुसां दी उडीक कर्दी:\n',
],

konkani: [
    'ऊठ! प्रत्येक चूक शिकयता — थांब नाका:\n',
    'तुझे ध्येय व्हड आसा, ताणे वाट कठीण:\n',
    'आजची चूक = फाल्याची शक्ती:\n',
    'लाखो शिकतात — तू प्रयत्न करता ताणे फुडे:\n',
    'Selection येतच — आदी master कर:\n',
    'तुझ्या सपनाक आनी तुका मध्ये हो concept:\n',
    'Champions अशे तयार जातात:\n',
    'तुझी rank तुझी वाट पळयता:\n',
],

kashmiri: [
    'اُٹھؠ! ہر گلطی سِکھاوَنی — رُکؠ مہٕ:\n',
    'تۄہؠ دہ خواب بوزُن آسہ، ایہ لیئِتھ رستَہ مُشکِل:\n',
    'آج دی گلطی = کل دی طاقت:\n',
    'لکھان پَران — تۄہؠ کوشِش کران ایہ لیئِتھ آگر:\n',
    'Selection اوسپدھ — پہلہٕ master کرؠ:\n',
    'تۄہؠ دس خوابس تۄہؠ اتہ درمیان یہ concept:\n',
    'Champions ییتھے سپدَن:\n',
    'تۄہؠ دی rank تۄہؠ کھووِس:\n',
],

sanskrit: [
    'उत्तिष्ठ! प्रतिस्खलनं शिक्षकः — मा तिष्ठ:\n',
    'तव लक्ष्यं महत् अस्ति अतः पन्थाः कठिनः:\n',
    'अद्यतनस्खलनम् = श्वस्तनशक्तिः:\n',
    'लक्षसंख्याः पठन्ति — त्वं प्रयतसे अतः अग्रे:\n',
    'चयनं आगमिष्यति — प्रथमं इदम् master कुरु:\n',
    'तव स्वप्नस्य त्वम् च मध्ये अयं विषयः:\n',
    'Champions एवमेव निर्मीयन्ते:\n',
    'तव स्थानं तम् प्रतीक्षते:\n',
],

santali: [
    'जहां आ! हर दोसो सिखाव् दारेआ:\n',
    'आम् सपना ते बुड़ाव् बे, ताई रास्ता कठिन:\n',
    'आइज दोसो = कालि शक्ति:\n',
    'लाखो बाँच खोन् पढ़ाव् — आम् कोशिश दोहाव् ताई आगे:\n',
    'Selection आगुल् — पहिलाव् master दोहाव्:\n',
    'आम् सपना आर आम् बिचे ई concept:\n',
    'Champions एनाय होयोक्:\n',
    'आम् स्थान तेहेन् बाँचि:\n',
],

'manipuri (meitei)': [
    'ꯂꯩꯁꯤꯟ! ꯑꯃꯠꯇꯥ ꯑꯈꯟꯂꯩꯅꯥ ꯉꯥꯜꯂꯩ:\n',
    'ꯅꯍꯥꯛꯀꯤ ꯃꯇꯨꯡ ꯌꯥꯝꯅꯥ ꯃꯈꯜ, ꯑꯣꯏꯗꯨꯅꯥ ꯂꯝꯕꯤ ꯌꯥꯝꯅꯥ:\n',
    'ꯑꯗꯣꯝ ꯑꯈꯟꯂꯩ = ꯍꯧꯖꯤꯛꯀꯤ ꯇꯧꯕ:\n',
    'ꯂꯥꯛ ꯑꯃꯠꯅꯥ ꯃꯇꯝ ꯐꯪꯕꯥ — ꯅꯍꯥꯛ ꯑꯃꯥꯎꯕꯥ ꯑꯣꯏꯗꯨꯅꯥ ꯃꯊꯛꯇꯥ:\n',
    'Selection ꯂꯧꯕꯥ — ꯃꯆꯨꯝ master ꯄꯨꯔꯛꯄꯥ:\n',
    'ꯅꯍꯥꯛꯀꯤ ꯃꯇꯨꯡ ꯑꯃꯁꯨꯡ ꯅꯍꯥꯛ ꯃꯔꯛꯇꯥ ꯑꯁꯤ concept:\n',
    'Champions ꯑꯃꯁꯨꯡ ꯈꯪꯕꯥ:\n',
    'ꯅꯍꯥꯛꯀꯤ rank ꯅꯍꯥꯛꯀꯤ ꯁꯤꯗꯒꯥ ꯂꯩꯕꯥ:\n',
],

mizo: [
    'Kal rawh! Phoso pakhat pakhat i zir:\n',
    'I duh dan a to, chuvangin a har:\n',
    'Zanin phoso = nitin hnathawh:\n',
    'Heta mi tam tak zir — i thiam avangin i hnuam:\n',
    'Selection a rawn la — hei master rawh:\n',
    'I duh dan leh i nungchang karlang hei concept:\n',
    'Champions hi chuan an thil siam:\n',
    'I rank i ti sawt:\n',
],

khasi: [
    'Phi don ia ki — ka bynta biang:\n',
    'Ka duh phi la bih, khnang ka bynta har:\n',
    'Ka bynta ïong = Jingthmu ïong:\n',
    'Khylur mi shim — phi shim ia phi:\n',
    'Selection phi la — hei master phi:\n',
    'Ka duh phi leh phi ngan hei concept:\n',
    'Champions ki la ia ki:\n',
    'Ka rank phi ban:\n',
],

garo: [
    'On ka — dakgipa! Gipa ja me:\n',
    'Ka duh nang la bih — saro rang:\n',
    'Ka pilak dong = fang pilak:\n',
    'Milak on ka — nang on ka rang:\n',
    'Selection bang — hei master rang:\n',
    'Ka duh nang la me concept:\n',
    'Champions ka gipa:\n',
    'Nang rank rang gipa:\n',
],

kokborok: [
    'উঠো! প্রতিটা ভুল শিখাচ্ছে — থামো নো:\n',
    'তোর লক্ষ্য বড়, ওসে পথ কঠিন:\n',
    'আজকের ভুল = কালকের শক্তি:\n',
    'লাখ student পড়ে — তুই চেষ্টা করতিস ওসে এগিয়ে:\n',
    'Selection আসিবো — আগে master কোরো:\n',
    'তোর স্বপ্ন আর তোর মাঝে এই concept:\n',
    'Champions এভাবেই তৈরি হয়:\n',
    'তোর rank তোর জন্য অপেক্ষা করতেছে:\n',
],

tulu: [
    'ಲೆ! ಅಮ್ ತಪ್ಪ್ ಕಲ್ಪಾಯ್ — ನಿಲ್ಲ ಡ:\n',
    'ನಿಕ್ಕ್ ಗುರಿ ದೊಡ್ಡ, ಅದಕ್ಕ ದಾರಿ ಕಷ್ಟ:\n',
    'ಇಂದ ತಪ್ಪ್ = ನಾಳೆ ಶಕ್ತಿ:\n',
    'ಲಕ್ಷ ಜನ ಓದ್ — ನಿಕ್ಕ್ ಪ್ರಯತ್ನ ಮಲ್ತ ಅದ ಮುಂದ:\n',
    'Selection ಬತ್ತ — ಮೊದ master ಮಲ್ಪ:\n',
    'ನಿಕ್ಕ್ ಆಸೆ ಅಕ ನಿಕ್ಕ್ ನಡ ಇ concept:\n',
    'Champions ಇಂಚ ತಯಾರ್:\n',
    'ನಿಕ್ಕ್ rank ನಿಕ್ಕ ಮೊಗ:\n',
],

sindhi: [
    'اٿ! هر غلطي سيکاريندي آهي — نه رڪ:\n',
    'تنهنجو خواب وڏو آهي، ان ڪري رستو ڏکيو:\n',
    'اڄ جي غلطي = سڀاڻي جي طاقت:\n',
    'لکين پڙهن ٿا — تون ڪوشش ڪندو ان ڪري اڳيان:\n',
    'Selection ايندو — پهرين master ڪر:\n',
    'تنهنجي خواب ۽ توکان وچ ۾ هي concept:\n',
    'Champions هن طرح ٺهن ٿا:\n',
    'تنهنجي rank تنهنجي انتظار ڪندي:\n',
],

bodo: [
    'उठनाय! गोथां नाजासिनो सिखायगोन:\n',
    'नोनो सपना बड़, ताई रस्ता कठिन:\n',
    'आइ नाजासिनो = सालखा ताकत:\n',
    'लाखो खालामनाय — नोनो मोखथाय करनाय ताई आगाय:\n',
    'Selection आगाय — सालायगोन master:\n',
    'नोनो सपना आरो नोनो बिचे एनाय concept:\n',
    'Champions एदां होनाय:\n',
    'नोनो rank नोनो बाँचायो:\n',
],

}, // end COACH_FIRE

}; // end OPENER_BANK

// ── Daily persona rotation ─────────────────────────────────────────────────────

/**
 * Returns today's persona type based on UTC day-of-year.
 * @returns {'DIDI_WARM'|'BESTIE_CHEER'|'MAM_FIRM'|'COACH_FIRE'}
 */
export function getTodayPersonaType() {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 0));
    const dayOfYear = Math.floor((now - start) / 86_400_000);
    return PERSONA_TYPES[dayOfYear % PERSONA_TYPES.length];
}

export function getTodayPersonaLabel() {
    const labels = {
        DIDI_WARM:    '👩‍🏫 Didi (Warm Sister)',
        BESTIE_CHEER: '💛 Bestie (Cheerful Friend)',
        MAM_FIRM:     '📚 Mam (Firm Teacher)',
        COACH_FIRE:   '🔥 Coach (Motivational Fire)',
    };
    return labels[getTodayPersonaType()] ?? 'AIPC Tutor';
}

/**
 * Returns a situation-aware, language-aware opener for today's persona.
 * Falls back to the legacy persona pool if situation is unrecognised.
 *
 * @param {string} [replyLanguage] — e.g. 'Bengali', 'Hindi', 'Tamil'
 * @param {string} [situation]     — 'wrong' | 'skipped' | 'doubt_session' |
 *                                   'night_owl' | 'morning_warrior' |
 *                                   'comeback' | 'streak_broken' | 'new_session'
 * @returns {string}
 */
export function getRandomOpener(replyLanguage, situation = 'wrong') {
    const personaType = getTodayPersonaType();
    return _getSituationalOpener(replyLanguage, situation, personaType);
}

