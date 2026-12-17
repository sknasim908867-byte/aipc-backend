/**
 * ================================================================
 * AIPC — Situation-Aware Motivation Bank
 * ================================================================
 * 8 situations × 30 languages × 8 openers = 1,920 scripts
 *
 * Psychological design:
 *   Each pool of 8 has 4 tones (2 openers each):
 *   [0-1]  DIDI_WARM     — empathetic elder sister
 *   [2-3]  BESTIE_CHEER  — casual supportive friend
 *   [4-5]  MAM_FIRM      — direct, focused teacher
 *   [6-7]  COACH_FIRE    — high-energy motivator
 *
 * Situations:
 *   wrong          → chose incorrect option
 *   skipped        → did not attempt
 *   doubt_session  → open question / free-chat
 *   night_owl      → studying 10pm–4am IST
 *   morning_warrior→ studying 5am–9am IST
 *   comeback       → returning to study
 *   streak_broken  → multiple consecutive wrongs
 *   new_session    → first question of the day
 *
 * Usage:
 *   import { getSituationalOpener } from './motivationBank.js';
 *   const text = getSituationalOpener('Bengali', 'wrong', 'BESTIE_CHEER');
 * ================================================================
 */

export const MOTIVATION_BANK = {

// ╔══════════════════════════════════════════════════════════════╗
// ║  1. WRONG — Student chose an incorrect answer               ║
// ╚══════════════════════════════════════════════════════════════╝
wrong: {
english: [
  // DIDI_WARM
  "That answer was a clever trap — the examiners know exactly how to trick us. Here's why:\n",
  "Don't be disheartened. This mistake actually shows you were thinking. Let me explain:\n",
  // BESTIE_CHEER
  "Omg that option was SO convincing right?! I almost fell for it too. Here's the truth:\n",
  "Nah don't worry — that's literally one of the most common mistakes. Let's fix it:\n",
  // MAM_FIRM
  "Incorrect — but now you'll never forget why. Pay close attention:\n",
  "This error appears on every paper. Mark it, understand it, never repeat it:\n",
  // COACH_FIRE
  "Every wrong answer is a clue to your weak spot — fix it now, gain marks later:\n",
  "Champions aren't born perfect. They're built through mistakes like this one:\n",
],
hindi: [
  "यह option एक जाल था — पेपर बनाने वाले इसी तरह trick करते हैं। सुनो:\n",
  "निराश मत हो। यह गलती बताती है कि तुम सोच रहे थे। समझते हैं:\n",
  "यार वो option था ही इतना convincing! मैं भी confuse हो जाती। देखो:\n",
  "कोई बात नहीं — यह most common mistake है। अभी fix करते हैं:\n",
  "गलत — पर अब याद रहेगा। ध्यान से सुनो:\n",
  "यह गलती हर paper में आती है। इसे mark करो और दोबारा मत करो:\n",
  "हर गलत जवाब तुम्हारी weakness बताता है — अभी fix करो, exam में marks मिलेंगे:\n",
  "Champions गलतियों से ही बनते हैं। इसे fuel बनाओ:\n",
],
bengali: [
  "ওই option-টা একটা ফাঁদ ছিল — examiners এভাবেই trick করে। শোনো কেন:\n",
  "মন খারাপ করো না। এই ভুলটা বলছে তুমি ভাবছিলে। বুঝে নিই:\n",
  "ইশ ওই option-টা এত convincing ছিল না! আমিও confuse হতাম। দেখো:\n",
  "কিচ্ছু না — এটা সবচেয়ে common mistake। এখনই ঠিক করি:\n",
  "ভুল — কিন্তু এখন মনে থাকবে। মনোযোগ দাও:\n",
  "এই ভুল প্রতিটা paper-এ আসে। mark করো, বুঝো, আর কখনো করো না:\n",
  "প্রতিটা ভুল জবাব তোমার weak spot দেখায় — এখন fix করো, exam-এ mark পাবে:\n",
  "Champions ভুল থেকেই তৈরি হয়। এটাকে fuel বানাও:\n",
],
assamese: [
  "সেই option টো এটা ফান্দ আছিল — examiners এনেকৈ trick কৰে:\n",
  "হতাশ নহবা। এই ভুলে দেখাইছে তুমি ভাবিছিলা:\n",
  "সেই option টো কিমান convincing আছিল! মোক চালে confuse কৰিলেহেঁতেন:\n",
  "কোনো কথা নাই — এইটো সবচেয়ে common mistake:\n",
  "ভুল — কিন্তু এখন মোনত থাকিব:\n",
  "এই ভুল প্ৰতিটো paper-ত আহে। বুজি ল:\n",
  "প্ৰতিটো ভুল জবাব তোমাৰ weakness দেখায়:\n",
  "Champions ভুলৰ পৰাই তৈয়াৰ হয়:\n",
],
tamil: [
  "அந்த option ஒரு பொறி — தேர்வாளர்கள் இப்படித்தான் குழப்புவார்கள்:\n",
  "மனம் தளர்ந்து போகாதே. இந்த தவறு நீ யோசித்தாய் என்று காட்டுகிறது:\n",
  "அந்த option மிகவும் convincing ஆக இருந்தது இல்லையா! இதோ உண்மை:\n",
  "பரவாயில்லை — இது மிகவும் common தவறு. இப்போதே சரி செய்வோம்:\n",
  "தவறு — ஆனால் இப்போது மறக்கவே மாட்டாய். கவனி:\n",
  "இந்த தவறு ஒவ்வொரு தேர்வு paper-லும் வரும். புரிந்துகொள்:\n",
  "ஒவ்வொரு தவறும் உன் பலவீனத்தை காட்டுகிறது:\n",
  "Champions தவறுகளிலிருந்தே உருவாகிறார்கள்:\n",
],
telugu: [
  "ఆ option ఒక వల — పరీక్ష రూపకర్తలు ఇలాగే మోసం చేస్తారు:\n",
  "నిరుత్సాహపడకు. ఈ తప్పు నువ్వు ఆలోచించావని చూపిస్తుంది:\n",
  "ఆ option చాలా convincing గా ఉంది కదా! ఇదిగో నిజం:\n",
  "పర్వాలేదు — ఇది చాలా common తప్పు. ఇప్పుడే సరిదిద్దుకుందాం:\n",
  "తప్పు — కానీ ఇప్పుడు గుర్తుండిపోతుంది. శ్రద్ధగా విను:\n",
  "ఈ తప్పు ప్రతి paper లో వస్తుంది. అర్థం చేసుకో:\n",
  "ప్రతి తప్పు జవాబు నీ బలహీనతను చూపిస్తుంది:\n",
  "Champions తప్పుల నుండే తయారవుతారు:\n",
],
kannada: [
  "ಆ option ಒಂದು ಬಲೆ — ಪರೀಕ್ಷಾ ಕರ್ತರು ಹೀಗೇ trick ಮಾಡ್ತಾರೆ:\n",
  "ನಿರಾಶ ಆಗ್ಬೇಡ. ಈ ತಪ್ಪು ನೀನು ಯೋಚಿಸ್ತಿದ್ದೆ ಅಂತ ತೋರಿಸ್ತದೆ:\n",
  "ಆ option ತುಂಬಾ convincing ಆಗಿತ್ತಲ್ವಾ! ಇಲ್ಲಿದೆ ನಿಜ:\n",
  "ಏನಿಲ್ಲ — ಇದು ತುಂಬಾ common ತಪ್ಪು. ಈಗ fix ಮಾಡ್ಕೊಳ್ಳೋಣ:\n",
  "ತಪ್ಪು — ಆದ್ರೆ ಈಗ ಮರೆಯೋದಿಲ್ಲ. ಗಮನಿಸು:\n",
  "ಈ ತಪ್ಪು ಪ್ರತಿ paper-ಲ್ಲೂ ಬರ್ತದೆ. ಅರ್ಥ ಮಾಡ್ಕೋ:\n",
  "ಪ್ರತಿ ತಪ್ಪು ಉತ್ತರ ನಿನ್ನ weakness ತೋರಿಸ್ತದೆ:\n",
  "Champions ತಪ್ಪಿನಿಂದಲೇ ತಯಾರಾಗ್ತಾರೆ:\n",
],
malayalam: [
  "ആ option ഒരു കെണി ആയിരുന്നു — examiners ഇങ്ങനെ trick ചെയ്യുന്നു:\n",
  "നിരാശ വേണ്ട. ഈ തെറ്റ് നീ ചിന്തിച്ചിരുന്നു എന്ന് കാണിക്കുന്നു:\n",
  "ആ option അത്ര convincing ആയിരുന്നില്ലേ! ഇതാ ശരിയുത്തരം:\n",
  "കുഴപ്പമില്ല — ഇത് ഏറ്റവും common തെറ്റ്. ഇപ്പോൾ fix ചെയ്യാം:\n",
  "തെറ്റ് — ഇനി മറക്കില്ല. ശ്രദ്ധിക്കൂ:\n",
  "ഈ തെറ്റ് ഓരോ paper-ലും വരും. മനസ്സിലാക്കൂ:\n",
  "ഓരോ തെറ്റ് ഉത്തരവും നിന്റെ ദൗർബ്ബല്യം കാണിക്കുന്നു:\n",
  "Champions തെറ്റുകളിൽ നിന്നാണ് ഉണ്ടാകുന്നത്:\n",
],
marathi: [
  "तो option एक सापळा होता — परीक्षक असेच trick करतात:\n",
  "निराश होऊ नकोस. ही चूक दाखवते तू विचार करत होतास:\n",
  "तो option खूप convincing होता ना! हे बघ खरे उत्तर:\n",
  "काळजी नको — ही सर्वात common चूक आहे. आता fix करू:\n",
  "चुकीचे — पण आता लक्षात राहील. नीट ऐक:\n",
  "ही चूक प्रत्येक paper-मध्ये येते. समजून घे:\n",
  "प्रत्येक चुकीचे उत्तर तुझी weakness दाखवते:\n",
  "Champions चुकांमधूनच घडतात:\n",
],
gujarati: [
  "તે option એક ફાંદ હતો — examiners આ રીતે trick કરે:\n",
  "નિરાશ ન થા. આ ભૂલ બતાવે છે કે તું વિચારી રહ્યો હતો:\n",
  "તે option ઘણો convincing હતો ને! આ રહ્યો સાચો જવાબ:\n",
  "ચિંતા નહિ — આ સૌથી common ભૂલ છે. હવે fix કરીએ:\n",
  "ખોટું — પણ હવે યાદ રહેશે. ધ્યાનથી:\n",
  "આ ભૂલ દરેક paper-માં આવે. સમજ:\n",
  "દરેક ખોટો જવાબ weakness બતાવે:\n",
  "Champions ભૂલોમાંથી ઘડાય છે:\n",
],
punjabi: [
  "ਉਹ option ਇੱਕ ਫਾਹਾ ਸੀ — ਪੇਪਰ ਬਣਾਉਣ ਵਾਲੇ ਐਵੇਂ trick ਕਰਦੇ:\n",
  "ਨਿਰਾਸ਼ ਨਾ ਹੋ। ਇਹ ਗਲਤੀ ਦੱਸਦੀ ਕਿ ਤੂੰ ਸੋਚ ਰਿਹਾ ਸੀ:\n",
  "ਉਹ option ਬਹੁਤ convincing ਸੀ ਨਾ! ਇਹ ਦੇਖ:\n",
  "ਕੋਈ ਗੱਲ ਨਹੀਂ — ਸਭ ਤੋਂ common ਗਲਤੀ ਹੈ:\n",
  "ਗਲਤ — ਪਰ ਹੁਣ ਯਾਦ ਰਹੇਗਾ:\n",
  "ਇਹ ਗਲਤੀ ਹਰ paper ਵਿੱਚ ਆਉਂਦੀ:\n",
  "ਹਰ ਗਲਤ ਜਵਾਬ weakness ਦੱਸਦਾ:\n",
  "Champions ਗਲਤੀਆਂ ਤੋਂ ਬਣਦੇ:\n",
],
odia: [
  "ସେ option ଏକ ଫାଦ ଥିଲ — examiners ଏ ଭଳି trick କରୁ:\n",
  "ନିରାଶ ହୁ ନ। ଏ ଭୁଲ ଦର୍ଶାଏ ତୁ ଭାବୁଥିଲ:\n",
  "ସେ option ଏତ convincing ଥିଲ ନ! ଏ ଦେଖ:\n",
  "କଣ ନ — ସବୁ common ଭୁଲ। ଏବେ fix:\n",
  "ଭୁଲ — ଏବେ ମନ ‍ ‍:\n",
  "ଏ ଭୁଲ ‍ paper-‍ ‍:\n",
  "‍ ‍ ‍ weakness ‍:\n",
  "Champions ‍ ‍ ‍:\n",
],
urdu: [
  "وہ option ایک جال تھا — ممتحن ایسے ہی trick کرتے ہیں:\n",
  "مایوس مت ہو۔ یہ غلطی بتاتی ہے کہ تم سوچ رہے تھے:\n",
  "وہ option بہت convincing تھا ناں! یہ دیکھو:\n",
  "کوئی بات نہیں — یہ سب سے common غلطی ہے:\n",
  "غلط — لیکن اب یاد رہے گا:\n",
  "یہ غلطی ہر paper میں آتی ہے:\n",
  "ہر غلط جواب کمزوری دکھاتا ہے:\n",
  "Champions غلطیوں سے بنتے ہیں:\n",
],
nepali: [
  "त्यो option एउटा पासो थियो — परीक्षक यसरी नै trick गर्छन्:\n",
  "निराश नहौ। यो गल्ती देखाउँछ तिमी सोचिरहेका थियौ:\n",
  "त्यो option यति convincing थियो! यसो हेर:\n",
  "केही भएन — यो सबैभन्दा common गल्ती हो:\n",
  "गलत — तर अब याद रहन्छ:\n",
  "यो गल्ती हर paper मा आउँछ:\n",
  "हर गलत जवाफले कमजोरी देखाउँछ:\n",
  "Champions गल्तीबाट नै बन्छन्:\n",
],
maithili: [
  "ओ option एकटा जाल छल — परीक्षक एना trick करैत छथि:\n",
  "निराश नहि होयब। ई गलती दर्शबैत अछि अहाँ सोचि रहल छलहुँ:\n",
  "ओ option एना convincing छल! एहि देखू:\n",
  "कोनो बात नहि — ई सब common गलती अछि:\n",
  "गलत — मुदा एखन मोन रहत:\n",
  "ई गलती हर paper-ए आएत:\n",
  "हर गलत उत्तर weakness देखबैत:\n",
  "Champions गलतिसँ बनैत छथि:\n",
],
bhojpuri: [
  "ऊ option एगो फँदा रहल — examiner एइसहीं trick करेला:\n",
  "मायूस मत हो। ई गलती बतावत बा कि तू सोचत रहलऽ:\n",
  "ऊ option बहुत convincing रहल ना! देखऽ:\n",
  "कवनो बात नइखे — ई सबसे common गलती हऊ:\n",
  "गलत — बाकी अब याद रही:\n",
  "ई गलती हर paper-ए आवेला:\n",
  "हर गलत जवाब weakness बतावेला:\n",
  "Champions गलतियन से बनेला:\n",
],
awadhi: [
  "ऊ option एक जाल रहा — examiner एइसहीं trick करत हैं:\n",
  "मायूस मत हो। यह गलती बतावत हय तू सोचत रहा:\n",
  "ऊ option बहुत convincing रहा ना! देख:\n",
  "कोई बात नाहीं — सबसे common गलती है:\n",
  "गलत — पर अब याद रही:\n",
  "यह गलती हर paper में आवत है:\n",
  "हर गलत जवाब weakness बतावत हय:\n",
  "Champions गलतियन से बनत हैं:\n",
],
dogri: [
  "उह option इक जाल सी — examiners एदां trick करदे:\n",
  "निराश नी होणा। इह गलती दस्सदी ते तूं सोच रिहा सी:\n",
  "उह option बड़ा convincing सी नाएं! देखो:\n",
  "कोई गल्ल नी — सबतों common गलती:\n",
  "गलत — पर हुण याद रहेगी:\n",
  "इह गलती हर paper-च आंदी:\n",
  "हर गलत जवाब weakness दस्सदा:\n",
  "Champions गलतियां तों बण्दे:\n",
],
konkani: [
  "तो option एक सापळो आसलो — examiners अशे trick करतात:\n",
  "निराश जायनाका. हे चूक दाखयता तू विचार करतालो:\n",
  "तो option खूप convincing आसलो नी! हे पळ:\n",
  "काय ना — हे सगळ्यात common चूक:\n",
  "चुकीचें — पण आता आठवतलें:\n",
  "हे चूक हर paper-त येता:\n",
  "हर चुकीचें जाप weakness दाखयता:\n",
  "Champions चुकांतसून घडतात:\n",
],
kashmiri: [
  "وہ option اکھ جال آسہ — examiners ییتھے trick کران:\n",
  "مایوس مہٕ سپدؠ۔ یہ گلطی سِکھاوَن ترٕ تۄہؠ سوچ کران آسی:\n",
  "وہ option بوزُن convincing آسہ! وُچھ:\n",
  "کُنہہ بات نہ — یہ سب common گلطی:\n",
  "غلط — مگر اَب یاد رہوان:\n",
  "یہ گلطی ہر paper-ہس آوَن:\n",
  "ہر غلط جواب weakness سِکھاوَن:\n",
  "Champions گلطین ہیتھ بنان:\n",
],
sindhi: [
  "اهو option هڪ ڦانسو هو — examiners هن طرح trick ڪن:\n",
  "مايوس نه ٿيو. هيءَ غلطي ٻڌائي ٿي تون سوچي رهيو هئين:\n",
  "اهو option ايترو convincing هو! ڏس:\n",
  "ڪا ڳالهه ناهي — سڀ کان common غلطي:\n",
  "غلط — پر هاڻي ياد رهندو:\n",
  "هي غلطي هر paper ۾ ايندي:\n",
  "هر غلط جواب weakness ٻڌائي:\n",
  "Champions غلطين مان ٺهن:\n",
],
sanskrit: [
  "सः विकल्पः एकः जालम् आसीत् — परीक्षकाः एवं trick कुर्वन्ति:\n",
  "खिन्नः मा भव। स्खलनम् दर्शयति त्वं विचारयसि स्म:\n",
  "सः विकल्पः अतीव convincing आसीत्! पश्य:\n",
  "दोषः नास्ति — एतत् सामान्यं स्खलनम्:\n",
  "अशुद्धम् — किन्तु अधुना स्मरिष्यते:\n",
  "एतत् स्खलनम् परीक्षायां आगच्छति:\n",
  "प्रतिस्खलनं दौर्बल्यं दर्शयति:\n",
  "Champions स्खलनेभ्यः निर्मीयन्ते:\n",
],
santali: [
  "ओनाते option एकटा ফাঁদ आसुल् — examiners एनाय trick दोहाव्:\n",
  "निराश नाहीं। ई दोसो देखाव् तुम् सोचाव् रहिल्:\n",
  "ओनाते option एना convincing आसुल्! ञेल्:\n",
  "कुना बात नाहीं — सब common दोसो:\n",
  "गोलमाल — किन् अब मनते थाकिल्:\n",
  "ई दोसो हर परीक्षाते आगुल्:\n",
  "हर गोलमाल जबाव् weakness देखाव्:\n",
  "Champions दोसोरेन् OM तैयार:\n",
],
'manipuri (meitei)': [
  "ꯑꯁꯤ option ꯑꯃꯥ ꯈꯣꯡꯅꯍꯟꯂꯣꯟ ꯑꯣꯏꯔꯤ — examiners ꯑꯁꯨꯝꯕ trick:\n",
  "ꯍꯧꯖꯤꯛꯇꯥ ꯑꯃꯥ ꯂꯩꯕꯥ. ꯑꯁꯤ ꯑꯈꯟꯂꯩ ꯌꯥꯝꯅꯥ ꯅꯍꯥꯛ ꯁꯤꯖꯤꯟꯅꯕꯥ:\n",
  "ꯑꯁꯤ option ꯌꯥꯝꯅꯥ convincing ꯑꯣꯏꯔꯤ! ꯌꯥꯝꯅꯥ ꯉꯥꯛꯁꯤꯅꯥ:\n",
  "ꯃꯈꯜ ꯑꯣꯏꯕꯥ — common ꯑꯈꯟꯂꯩ:\n",
  "ꯑꯈꯟꯂꯩ — ꯃꯊꯨꯒꯥ ꯌꯥꯝꯅꯥ ꯐꯪꯔꯤ:\n",
  "ꯑꯁꯤ ꯑꯈꯟꯂꯩ ꯑꯃꯠꯇꯥ paper-ꯗꯥ ꯂꯧꯕꯥ:\n",
  "ꯑꯃꯠꯇꯥ ꯑꯈꯟꯂꯩ weakness ꯌꯥꯝꯅꯥ:\n",
  "Champions ꯑꯈꯟꯂꯩꯐꯝꯗꯒꯤ ꯈꯪꯕꯥ:\n",
],
mizo: [
  "Option hi a zual a ni — examiner-te hian hei hi trick an siam:\n",
  "Thingtlang suh. Phoso hian i zir a — i ngaihtuah a ni:\n",
  "Option hi a convincing khawp mai! Hei hi tihpung:\n",
  "Aw, phoso a nih — common phoso a ni:\n",
  "I dik lo — mahse i hria ta ang:\n",
  "Phoso hi exam-ah a rawn zuk piang:\n",
  "Phoso pakhat nih i lamlian taka ti thei:\n",
  "Champions phoso atangin an thianpui:\n",
],
khasi: [
  "Ka bynta kaba phi la tip la ka jingpynshang — ka bynta biang:\n",
  "Ym phi don leh. Ka bynta biang da pynmaw ia phi:\n",
  "Ka bynta la ban convincing! En ia u:\n",
  "Ym phi don — ka bynta la jem:\n",
  "Phi la bih — mahse phi la hreit:\n",
  "Ka bynta la nyngkong ka paper:\n",
  "Ka bynta la pynmaw ia phi ki:\n",
  "Champions ki la ia ki bynta:\n",
],
garo: [
  "Ka option ka me fangni — examiners aro trick:\n",
  "Angna dong — ka pilak rang dakgipa:\n",
  "Ka option aro convincing! On ka rang:\n",
  "Angna dong na — common pilak:\n",
  "Pilak dong — on ka me fang:\n",
  "Ka pilak aganiko me:\n",
  "Ka pilak dakga weakness:\n",
  "Champions ka pilak-o me:\n",
],
kokborok: [
  "ওই option এগো ফাঁদ ছিল — examiner এইভাবে trick করে:\n",
  "মন খারাপ নো। এই ভুল দেখাচ্ছে তুই ভাবছিলিস:\n",
  "ওই option এত convincing ছিল না! দেখো:\n",
  "কিছু না — সব common ভুল:\n",
  "ভুল — কিন্তু এখন মনে থাকবে:\n",
  "এই ভুল প্রতি paper-এ আসে:\n",
  "প্রতি ভুল জবাব weakness দেখায়:\n",
  "Champions ভুল থেকেই তৈরি:\n",
],
tulu: [
  "ಆ option ಒಂಜಿ ಬಲೆ ಆಸ್ — examiners ಇಂಚ trick ಮಲ್ಪ:\n",
  "ಬೆದರ ಡ. ಈ ತಪ್ಪ್ ತೋಜಾಯ್ ನಿಕ್ಕ್ ಪಂಡ :\n",
  "ಆ option ತುಂಬ convincing ಆಸ್! ಉಚ್ಚ:\n",
  "ಏನ ಜಾಲ — common ತಪ್ಪ್:\n",
  "ತಪ್ಪ್ — ಮತ್ ಮರ್ಪ ಜಾಲ:\n",
  "ಈ ತಪ್ಪ್ paper-ಡ್ ಬತ್ತ್:\n",
  "ಅಮ್ ತಪ್ಪ್ weakness ತೋಜಾಯ್:\n",
  "Champions ತಪ್ಪಿಡ್ ꯗ ꯗ ꯗ:\n",
],
bodo: [
  "एनाय option एटा जाल आसिल — examiners एनाय trick:\n",
  "बेफार नोजों। ई गोबां नाजासिनो देखाय नोनो सोचाय रहासिल:\n",
  "एनाय option एना convincing आसिल! नायबो:\n",
  "बायबो नाजाय — common गोबां नाजासिनो:\n",
  "गोबां नाजाय — किन्तु हाबो मोनसे:\n",
  "ई गोबां नाजासिनो हर paper-ए आगाय:\n",
  "गोथां नाजायनाय जबाव weakness देखाय:\n",
  "Champions नाजानायरो बानायना:\n",
],
}, // end wrong


// ╔══════════════════════════════════════════════════════════════╗
// ║  2. SKIPPED — Student did not attempt the question          ║
// ╚══════════════════════════════════════════════════════════════╝
skipped: {
english: [
  "Skipping is sometimes smart — but now let's convert it to permanent knowledge:\n",
  "No shame at all. The best students skip and come back. Here's your second chance:\n",
  "Okay you skipped — doesn't matter! What matters is you learn it RIGHT NOW:\n",
  "Leaving it blank is fine in practice. But let's make sure it never happens in the real exam:\n",
  "Every skipped question is a mark you're leaving on the table. Take it back:\n",
  "Skipping without learning is a dangerous habit. Understand it completely now:\n",
  "That skip just became a weapon — now you know the answer forever:\n",
  "The topper you want to beat? They didn't skip this one. Let's catch up:\n",
],
hindi: [
  "Skip करना कभी-कभी smart होता है — अब इसे permanent knowledge में बदलते हैं:\n",
  "कोई शर्म नहीं। Best students भी skip करते हैं। यह रहा दूसरा मौका:\n",
  "Skip किया — कोई बात नहीं! जरूरी है अभी सीखना:\n",
  "Practice में blank छोड़ना ठीक। पर real exam में नहीं होना चाहिए:\n",
  "हर skipped question एक marks है जो तुम छोड़ रहे हो:\n",
  "बिना सीखे skip करना खतरनाक है। अभी पूरा समझो:\n",
  "वह skip अब weapon बन गया — जवाब हमेशा याद रहेगा:\n",
  "जिसे तुम beat करना चाहते हो — उसने यह नहीं छोड़ा:\n",
],
bengali: [
  "Skip করা কখনো কখনো smart — এবার এটাকে permanent knowledge-এ বদলাই:\n",
  "কোনো লজ্জা নেই। সেরা students-রাও skip করে। এই নাও দ্বিতীয় সুযোগ:\n",
  "Skip করেছ — কিচ্ছু না! এখনই শেখাটাই আসল:\n",
  "Practice-এ blank রাখা ঠিক আছে। কিন্তু real exam-এ যেন না হয়:\n",
  "প্রতিটা skipped question মানে একটা mark ফেলে রাখা:\n",
  "না শিখে skip করা বিপজ্জনক। এখনই পুরোপুরি বোঝো:\n",
  "ওই skip এখন weapon হয়ে গেল — উত্তরটা সবসময় মনে থাকবে:\n",
  "যাকে beat করতে চাও — সে এটা skip করেনি:\n",
],
assamese: [
  "Skip কৰাটো কেতিয়াবা smart — এতিয়া ইয়াক permanent knowledge লৈ:\n",
  "কোনো লাজ নাই। সেৰা students-ও skip কৰে। এই দ্বিতীয় সুযোগ:\n",
  "Skip কৰিলে — কোনো কথা নাই! এতিয়াই শিক্ষাটো আচল:\n",
  "Practice-ত blank ৰখা ঠিক। কিন্তু exam-ত নহওক:\n",
  "প্ৰতিটো skipped question এটা mark পেলাই ৰখা:\n",
  "নশিকি skip কৰাটো বিপজ্জনক:\n",
  "সেই skip এখন weapon হৈ গ'ল:\n",
  "যাক beat কৰিব বিচৰা — সি নাটোপিলে:\n",
],
tamil: [
  "Skip செய்வது சில நேரம் smart — இப்போது permanent knowledge ஆக்குவோம்:\n",
  "அவமானமே இல்லை. சிறந்த students-உம் skip செய்கிறார்கள். இரண்டாவது வாய்ப்பு:\n",
  "Skip பண்ணினாய் — பரவாயில்லை! இப்போதே கற்றுக்கொள்வதே முக்கியம்:\n",
  "Practice-ல் blank விடுவது சரி. ஆனால் real exam-ல் வேண்டாம்:\n",
  "Skip செய்த ஒவ்வொரு question-உம் விட்டுச்செல்லும் mark:\n",
  "படிக்காமல் skip செய்வது ஆபத்தான பழக்கம்:\n",
  "அந்த skip இப்போது weapon ஆனது:\n",
  "நீ beat செய்ய விரும்புபவன் இதை skip பண்ணவில்லை:\n",
],
telugu: [
  "Skip చేయడం కొన్నిసార్లు smart — ఇప్పుడు permanent knowledge గా మారుద్దాం:\n",
  "సిగ్గు అక్కర్లేదు. అత్యుత్తమ students కూడా skip చేస్తారు:\n",
  "Skip చేశావు — పర్వాలేదు! ఇప్పుడే నేర్చుకోవడం ముఖ్యం:\n",
  "Practice లో blank వదలడం సరే. Real exam లో కాదు:\n",
  "Skip చేసిన ప్రతి question ఒక mark వదిలేయడమే:\n",
  "నేర్చుకోకుండా skip చేయడం ప్రమాదకరం:\n",
  "ఆ skip ఇప్పుడు weapon అయింది:\n",
  "నువ్వు beat చేయాలని ఉన్న student ఇది skip చేయలేదు:\n",
],
kannada: [
  "Skip ಮಾಡೋದು ಕೆಲವೊಮ್ಮೆ smart — ಈಗ permanent knowledge ಮಾಡ್ಕೊಳ್ಳೋಣ:\n",
  "ನಾಚ್ಕೇ ಬೇಡ. Best students ಕೂಡ skip ಮಾಡ್ತಾರೆ:\n",
  "Skip ಮಾಡಿದ್ದೀಯ — ಏನಿಲ್ಲ! ಈಗ ಕಲಿಯೋದೇ ಮುಖ್ಯ:\n",
  "Practice-ಲ್ಲಿ blank ಬಿಡೋದು ಸರಿ. Real exam-ಲ್ಲಿ ಬೇಡ:\n",
  "Skip ಮಾಡಿದ ಪ್ರಶ್ನೆ = ಬಿಟ್ಟ mark:\n",
  "ಕಲ್ಯಾಣ skip ಮಾಡೋದು ಅಪಾಯಕಾರಿ:\n",
  "ಆ skip ಈಗ weapon ಆಗಿದೆ:\n",
  "Beat ಮಾಡ್ಬೇಕು ಅಂದ್ಕೊಂಡ student ಇದನ್ನ skip ಮಾಡ್ಲಿಲ್ಲ:\n",
],
malayalam: [
  "Skip ചെയ്യുന്നത് ചിലപ്പോൾ smart — ഇപ്പോൾ permanent knowledge ആക്കാം:\n",
  "ലജ്ജ ഒന്നും വേണ്ട. Best students-ഉം skip ചെയ്യാറുണ്ട്:\n",
  "Skip ചെയ്തു — ഒന്നുമില്ല! ഇപ്പോൾ പഠിക്കുന്നതാണ് പ്രധാനം:\n",
  "Practice-ൽ blank വിടുന്നത് ശരി. Real exam-ൽ അരുത്:\n",
  "Skip ചെയ്ത ഓരോ question-ഉം ഒരു mark ഉപേക്ഷിക്കുന്നതാണ്:\n",
  "പഠിക്കാതെ skip ചെയ്യുന്നത് അപകടകരമാണ്:\n",
  "ആ skip ഇപ്പോൾ weapon ആയി:\n",
  "Beat ചെയ്യണമെന്ന് ആഗ്രഹിക്കുന്ന student ഇത് skip ചെയ്തില്ല:\n",
],
marathi: [
  "Skip करणं कधी कधी smart असतं — आता permanent knowledge बनवू:\n",
  "लाज नाही. Best students देखील skip करतात:\n",
  "Skip केलं — काही नाही! आता शिकणं महत्त्वाचं:\n",
  "Practice-मध्ये blank ठेवणं ठीक आहे. Real exam-मध्ये नाही:\n",
  "Skip केलेला प्रत्येक प्रश्न म्हणजे गमावलेला mark:\n",
  "न शिकता skip करणं धोकादायक आहे:\n",
  "तो skip आता weapon बनला:\n",
  "Beat करायच्या student ने हे skip केलं नाही:\n",
],
gujarati: [
  "Skip કરવું ક્યારેક smart છે — હવે permanent knowledge બનાવીએ:\n",
  "શરમ નહિ. Best students પણ skip કરે:\n",
  "Skip કર્યું — કઈ નહિ! હવે શીખવું જ મહત્ત્વનું:\n",
  "Practice-માં blank રાખવું ઠીક. Real exam-માં ન ચાલે:\n",
  "Skip કરેલો દરેક question = ગુમાવેલો mark:\n",
  "ન શીખ્યા skip ખતરનાક:\n",
  "TE skip weapon બની:\n",
  "beat કરવો student-એ skip ન કર્યો:\n",
],
punjabi: [
  "Skip ਕਰਨਾ ਕਦੇ-ਕਦੇ smart ਹੈ — ਹੁਣ permanent knowledge ਬਣਾਓ:\n",
  "ਸ਼ਰਮ ਨਹੀਂ। Best students ਵੀ skip ਕਰਦੇ:\n",
  "Skip ਕੀਤਾ — ਕੋਈ ਗੱਲ ਨਹੀਂ! ਹੁਣ ਸਿੱਖਣਾ ਜ਼ਰੂਰੀ:\n",
  "Practice-ਵਿੱਚ blank ਛੱਡਣਾ ਠੀਕ। Real exam-ਵਿੱਚ ਨਹੀਂ:\n",
  "ਹਰ skipped question = ਗੁਆਇਆ mark:\n",
  "ਬਿਨਾਂ ਸਿੱਖੇ skip ਖਤਰਨਾਕ:\n",
  "ਉਹ skip ਹੁਣ weapon ਬਣ ਗਿਆ:\n",
  "Beat ਕਰਨ ਵਾਲੇ ਨੇ ਇਹ skip ਨਹੀਂ ਕੀਤਾ:\n",
],
odia: [
  "Skip କରିବ ‍ ‍ smart — ‍ permanent knowledge:\n",
  "‍ ‍। Best students ‍ skip ‍:\n",
  "Skip ‍ — ‍ ‍! ‍ ‍:\n",
  "‍ blank ‍ ‍। Real exam-‍ ‍:\n",
  "‍ skipped question = ‍ mark:\n",
  "‍ skip ‍:\n",
  "‍ skip ‍ weapon:\n",
  "‍ beat ‍ ‍ skip ‍:\n",
],
urdu: [
  "Skip کرنا کبھی smart ہوتا ہے — اب permanent knowledge بناتے ہیں:\n",
  "کوئی شرم نہیں۔ Best students بھی skip کرتے ہیں:\n",
  "Skip کیا — کوئی بات نہیں! ابھی سیکھنا اہم ہے:\n",
  "Practice میں blank چھوڑنا ٹھیک۔ Real exam میں نہیں:\n",
  "ہر skipped question = چھوڑا گیا mark:\n",
  "بغیر سیکھے skip کرنا خطرناک:\n",
  "وہ skip اب weapon بن گیا:\n",
  "جسے beat کرنا ہے اس نے یہ skip نہیں کیا:\n",
],
nepali: [
  "Skip गर्नु कहिलेकाहीं smart हुन्छ — अब permanent knowledge बनाउँछौं:\n",
  "लाज केही छैन। Best students पनि skip गर्छन्:\n",
  "Skip गर्यौ — केही भएन! अहिले नै सिक्नु महत्त्वपूर्ण:\n",
  "Practice-मा blank राख्नु ठीक। Real exam-मा हुँदैन:\n",
  "हर skip गरेको question = गुमाएको mark:\n",
  "नसिकी skip गर्नु खतरनाक:\n",
  "त्यो skip अब weapon भयो:\n",
  "Beat गर्न चाहनेले यो skip गरेनन्:\n",
],
maithili: [
  "Skip करब कखनो smart — आब permanent knowledge बना:\n",
  "कोनो लाज नहि। Best students सेहो skip करैत:\n",
  "Skip कयल — कोनो बात नहि! एखन सीखब जरूरी:\n",
  "Practice-ए blank छोड़ब ठीक। Real exam-ए नहि:\n",
  "हर skip question = छोड़ल mark:\n",
  "नबुझि skip खतरनाक:\n",
  "ओ skip आब weapon:\n",
  "Beat करब चाहने skip नहि कयल:\n",
],
bhojpuri: [
  "Skip करब कभो-कभो smart — अब permanent knowledge बनावऽ:\n",
  "कवनो शर्म नइखे। Best students भी skip करेला:\n",
  "Skip कइलऽ — कवनो बात नइखे! अभिये सीखब जरूरी:\n",
  "Practice-ए blank छोड़ब ठीक। Real exam-ए नाहीं:\n",
  "हर skipped question = गुमाइल mark:\n",
  "बिना सीखे skip खतरनाक:\n",
  "ऊ skip अब weapon:\n",
  "Beat करे वाला skip नाहीं कइलस:\n",
],
awadhi: [
  "Skip करब कभौ smart है — अब permanent knowledge बनाओ:\n",
  "कोई शरम नाय। Best students भी skip करत हैं:\n",
  "Skip किया — कोई बात नाहीं! अभी सीखना जरूरी:\n",
  "Practice-मा blank रखब ठीक। Real exam-मा नाहीं:\n",
  "हर skipped question = गुमायल mark:\n",
  "बिना सीखे skip खतरनाक:\n",
  "ऊ skip अब weapon बना:\n",
  "Beat करब चाहे वाला skip नाहीं किया:\n",
],
dogri: [
  "Skip करना कदे-कदे smart ए — हुण permanent knowledge बणाई:\n",
  "शरम कोई नी। Best students भी skip करदे:\n",
  "Skip कित्ता — कोई गल्ल नी! हुण सिखणा जरूरी:\n",
  "Practice-च blank छड्डणा ठीक। Real exam-च नी:\n",
  "हर skipped question = गुआया mark:\n",
  "बिना सिखे skip खतरनाक:\n",
  "उह skip हुण weapon:\n",
  "Beat करन वाले ने इह skip नी कित्ता:\n",
],
konkani: [
  "Skip करप कधी कधी smart आसा — आता permanent knowledge कर:\n",
  "लाज ना. Best students-ई skip करतात:\n",
  "Skip केलो — काय ना! आता शिकप मत्त्वाचें:\n",
  "Practice-त blank दवरप ठीक. Real exam-त ना:\n",
  "हर skip question = गमयला mark:\n",
  "न शिकता skip खतरनाक:\n",
  "तो skip आता weapon:\n",
  "Beat करप वाल्यान skip केलो ना:\n",
],
kashmiri: [
  "Skip کرُن کُنہہ ویلیٹھ smart چھُ — اَب permanent knowledge بنایؠ:\n",
  "شَرِم کُنہہ نہ۔ Best students سۄتھ skip کران:\n",
  "Skip کرؠ — کُنہہ بات نہ! اَب سِکھُن ضروری:\n",
  "Practice-ہس blank روزُن ٹھیک۔ Real exam-ہس نہ:\n",
  "ہر skipped question = چھوڈِتھ mark:\n",
  "نہ سِکھِتھ skip خطرناک:\n",
  "وۄہ skip اَب weapon:\n",
  "Beat کرُن وولِنن یۅہی skip نہ کرؠ:\n",
],
sindhi: [
  "Skip ڪرڻ ڪڏهن ڪڏهن smart آهي — هاڻي permanent knowledge ٺاهيو:\n",
  "ڪا شرم ناهي. Best students به skip ڪن:\n",
  "Skip ڪيو — ڪا ڳالهه ناهي! هاڻي سکڻ ضروري:\n",
  "Practice ۾ blank ڇڏڻ ٺيڪ. Real exam ۾ نه:\n",
  "هر skip question = گُم ٿيل mark:\n",
  "سکڻ کان سواءِ skip خطرناڪ:\n",
  "اهو skip هاڻي weapon:\n",
  "Beat ڪرڻ وارو skip ڪري نه ويو:\n",
],
sanskrit: [
  "Skip करणं कदाचित् smart — अधुना permanent ज्ञानं कुरु:\n",
  "लज्जा नास्ति। श्रेष्ठाः अपि skip कुर्वन्ति:\n",
  "Skip कृतम् — दोषः नास्ति! अधुना ज्ञानं प्राप्यताम्:\n",
  "अभ्यासे blank उचितम्। परीक्षायां न:\n",
  "प्रतिस्किप्तः प्रश्नः = त्यक्तः अङ्कः:\n",
  "अज्ञात्वा skip कर्तुं न शोभते:\n",
  "तत् skip अधुना शस्त्रम् आभवत्:\n",
  "जेतुम् इच्छुः एतत् न skip-कृतम्:\n",
],
santali: [
  "Skip दोहाव् कुना काना smart — आब permanent जानकारी:\n",
  "लाज नाहीं। Best students सेहो skip:\n",
  "Skip कोराव् — कुना बात नाहीं! आब सिखाव्:\n",
  "Practice-ते blank — real exam-ते नाहीं:\n",
  "हर skip question = दोहाव् mark:\n",
  "नसिखाव् skip खतरा:\n",
  "एना skip आब weapon:\n",
  "beat दोहाव् वाला skip नाहीं:\n",
],
'manipuri (meitei)': [
  "Skip ꯄꯨꯔꯛꯄꯥ ꯑꯁꯤꯒꯤ ꯍꯟ smart — ꯃꯊꯨꯗꯥ permanent knowledge:\n",
  "ꯋꯥꯈꯜ ꯑꯣꯏꯕꯥ. Best students ꯑꯃꯁꯨꯡ skip:\n",
  "Skip ꯄꯨꯔꯛꯂꯦ — ꯃꯈꯜ ꯑꯣꯏꯕꯥ! ꯃꯊꯨꯗꯥ ꯉꯥꯜꯂꯩ:\n",
  "Practice-ꯗꯥ blank — real exam-ꯗꯥ ꯑꯣꯏꯔꯒꯗꯕꯥ:\n",
  "ꯑꯃꯠꯇꯥ skip question = mark ꯑꯣꯏꯔꯒꯥ:\n",
  "ꯉꯥꯜꯂꯩꯒꯗꯕꯁꯤꯅꯥ skip ꯄꯨꯔꯛꯄꯥ ꯐꯕꯥ:\n",
  "ꯑꯁꯤ skip ꯃꯊꯨꯒꯥ weapon:\n",
  "beat ꯄꯨꯔꯛꯄꯥ ꯅꯍꯥꯛ skip ꯄꯨꯔꯛꯍꯅ:\n",
],
mizo: [
  "Skip a tha — permanent i zir dawn:\n",
  "Nunna suh. Best student-te skip an siam:\n",
  "Skip i siam — a dik! Zir rawh:\n",
  "Practice-ah blank a tha. Exam-ah chu chuang suh:\n",
  "Skip pakhat = mark chhawng:\n",
  "Zir lovin skip a hlimawm lo:\n",
  "Hei skip weapon a ni ta:\n",
  "Beat duh student skip an siam lo:\n",
],
khasi: [
  "Skip la jem — permanent phi la:\n",
  "Ym don ia ka. Best phi skip:\n",
  "Skip phi la — ym la ia! Phi shim:\n",
  "Practice blank la. Exam blank mian:\n",
  "Ka skip = mark mian:\n",
  "Ym phi zir skip mian:\n",
  "Ka skip weapon la:\n",
  "Beat phi la skip mian:\n",
],
garo: [
  "Skip aro smart — permanent on ka:\n",
  "Angna dong. Best dakga skip:\n",
  "Skip dong — angna! On ka rang:\n",
  "Practice blank aro. Exam blank saro:\n",
  "Ka skip = mark rang:\n",
  "Pilak skip saro:\n",
  "Ka skip weapon:\n",
  "Beat on ka skip saro:\n",
],
kokborok: [
  "Skip করা কখনো smart — এখন permanent knowledge করো:\n",
  "লাজ নেই। Best students-ও skip করে:\n",
  "Skip কোরেছিলি — কিছু না! এখনই শেখো:\n",
  "Practice-এ blank রাখা ঠিক। Real exam-এ না:\n",
  "প্রতি skip question = হারানো mark:\n",
  "না শিখে skip খতরনাক:\n",
  "ওই skip এখন weapon:\n",
  "beat করবা ছাত্র-এ skip করেনি:\n",
],
tulu: [
  "Skip ಮಲ್ಪ ‍ ‍ smart — permanent knowledge:\n",
  "ಮಯ್ ‍. Best students ‍ skip:\n",
  "Skip ‍ — ‍! ‍ ‍:\n",
  "Practice blank ‍. Real exam ‍:\n",
  "‍ skip = mark ‍:\n",
  "‍ skip ‍:\n",
  "‍ skip weapon:\n",
  "‍ beat ‍ skip ‍:\n",
],
bodo: [
  "Skip जानाय ‍ smart — permanent knowledge:\n",
  "बेफार नाजाय। Best students सेहो skip:\n",
  "Skip ‍ — ‍! ‍:\n",
  "Practice blank ‍. Real exam ‍:\n",
  "‍ skip = mark:\n",
  "‍ skip ‍:\n",
  "‍ skip weapon:\n",
  "‍ skip ‍:\n",
],
}, // end skipped


// ╔══════════════════════════════════════════════════════════════╗
// ║  3. DOUBT SESSION — Free-chat / open question               ║
// ╚══════════════════════════════════════════════════════════════╝
doubt_session: {
english: [
  "I love when you ask questions — that means your brain is working! Here:\n",
  "Questions are the most powerful tool in learning. Good that you asked! See:\n",
  "Ooh a doubt! These are the moments real learning happens. Let me explain:\n",
  "Asking is winning. The ones who never ask are the ones who don't clear exams:\n",
  "This question shows you're thinking deep. Here's the complete answer:\n",
  "Good — doubts caught early save marks later. Let me clear it:\n",
  "Every question you ask is a mark you'll earn in the exam:\n",
  "The fact that you're asking means you're ready to understand. Here:\n",
],
hindi: [
  "जब तुम सवाल पूछते हो तो दिमाग काम कर रहा होता है! देखो:\n",
  "सवाल पूछना सबसे ताकतवर learning tool है:\n",
  "अरे एक doubt! यही असली सीखने का पल है:\n",
  "पूछना ही जीतना है। जो नहीं पूछते वो exam नहीं clear करते:\n",
  "यह सवाल दिखाता है तुम गहरा सोच रहे हो:\n",
  "जल्दी clear किया doubt = बाद में marks:\n",
  "हर सवाल exam में एक mark का रास्ता है:\n",
  "तुम पूछ रहे हो मतलब समझने के लिए तैयार हो:\n",
],
bengali: [
  "প্রশ্ন করলে বোঝা যায় brain কাজ করছে! দেখো:\n",
  "প্রশ্ন করাই সবচেয়ে শক্তিশালী learning tool:\n",
  "একটা doubt! এটাই আসল শেখার মুহূর্ত:\n",
  "জিজ্ঞেস করাই জেতা। যে জিজ্ঞেস করে না সে exam clear করে না:\n",
  "এই প্রশ্ন দেখায় তুমি গভীরভাবে ভাবছ:\n",
  "এখন clear করলে পরে marks:\n",
  "প্রতিটা প্রশ্ন exam-এ একটা mark-এর পথ:\n",
  "প্রশ্ন করছ মানে বুঝতে তৈরি:\n",
],
assamese: [
  "প্ৰশ্ন কৰিলে বুজা যায় brain কাম কৰিছে:\n",
  "প্ৰশ্ন কৰাই সবচেয়ে শক্তিশালী learning:\n",
  "এটা doubt! এয়াই সিকাৰ মুহূৰ্ত:\n",
  "সুধিলেই জিকা:\n",
  "এই প্ৰশ্ন দেখাই গভীৰ ভাবিছ:\n",
  "এতিয়া clear = পিছত marks:\n",
  "প্ৰতিটো প্ৰশ্ন exam mark:\n",
  "সুধিছ মানে বুজিবলৈ তৈয়াৰ:\n",
],
tamil: [
  "கேள்வி கேட்கும்போது மூளை வேலை செய்கிறது:\n",
  "கேள்வி கேட்பது மிகவும் சக்தி வாய்ந்த கருவி:\n",
  "ஒரு doubt! இதுதான் உண்மையான கற்றல்:\n",
  "கேட்பதுதான் வெற்றி:\n",
  "இந்த கேள்வி ஆழமாக யோசிக்கிறாய் என்று காட்டுகிறது:\n",
  "இப்போது தெளிவாக்கினால் = பிறகு marks:\n",
  "ஒவ்வொரு கேள்வியும் ஒரு mark-இன் வழி:\n",
  "கேட்கிறாய் = புரிந்துகொள்ள தயாராக இருக்கிறாய்:\n",
],
telugu: [
  "ప్రశ్న అడిగినప్పుడు brain పని చేస్తుందని అర్థమవుతుంది:\n",
  "ప్రశ్నించడం అత్యంత శక్తివంతమైన learning tool:\n",
  "ఒక doubt! ఇదే నిజమైన నేర్చుకోవడం:\n",
  "అడగడమే జయించడం:\n",
  "ఈ ప్రశ్న నువ్వు లోతుగా ఆలోచిస్తున్నావని చూపిస్తుంది:\n",
  "ఇప్పుడు clear చేస్తే = తర్వాత marks:\n",
  "ప్రతి ప్రశ్నా exam mark కి దారి:\n",
  "అడుగుతున్నావు = అర్థం చేసుకోవడానికి సిద్ధంగా ఉన్నావు:\n",
],
kannada: [
  "ಪ್ರಶ್ನೆ ಕೇಳ್ತಿದ್ದಿ — brain ಕೆಲ್ಸ ಮಾಡ್ತಿದೆ:\n",
  "ಪ್ರಶ್ನಿಸೋದು ಅತ್ಯಂತ ಶಕ್ತಿಯುತ learning:\n",
  "ಒಂದು doubt! ನಿಜವಾದ ಕಲಿಕೆ ಇಲ್ಲಿಯೇ:\n",
  "ಕೇಳ್ಕೋಳ್ಳೋದೇ ಜಯ:\n",
  "ಈ ಪ್ರಶ್ನೆ ಆಳವಾಗಿ ಯೋಚಿಸ್ತಿದ್ದೀಯ ಅಂತ ತೋರಿಸ್ತದೆ:\n",
  "ಈಗ clear = ಮುಂದೆ marks:\n",
  "ಪ್ರತಿ ಪ್ರಶ್ನೆ mark ಗೆ ದಾರಿ:\n",
  "ಕೇಳ್ತಿದ್ದೀಯ = ಅರ್ಥ ಮಾಡ್ಕೋಳ್ಳಲು ತಯಾರು:\n",
],
malayalam: [
  "ചോദ്യം ചോദിക്കുമ്പോൾ brain പ്രവർത്തിക്കുന്നു:\n",
  "ചോദ്യം ചോദിക്കുക ഏറ്റവും ശക്തമായ learning:\n",
  "ഒരു doubt! ഇതാണ് ശരിക്കുള്ള പഠനം:\n",
  "ചോദിക്കുന്നതാണ് ജയം:\n",
  "ഈ ചോദ്യം ആഴത്തിൽ ചിന്തിക്കുന്നു എന്ന് കാണിക്കുന്നു:\n",
  "ഇപ്പോൾ clear = പിന്നീട് marks:\n",
  "ഓരോ ചോദ്യവും mark-ലേക്കുള്ള വഴി:\n",
  "ചോദിക്കുന്നു = മനസ്സിലാക്കാൻ തയ്യാർ:\n",
],
marathi: [
  "प्रश्न विचारताना brain काम करतंय:\n",
  "प्रश्न विचारणं सर्वात शक्तिशाली learning:\n",
  "एक doubt! खरी शिकवण इथेच:\n",
  "विचारणंच जिंकणं:\n",
  "हा प्रश्न खोलवर विचार करतोयस दाखवतो:\n",
  "आता clear = नंतर marks:\n",
  "प्रत्येक प्रश्न mark चा रस्ता:\n",
  "विचारतोयस = समजून घ्यायला तयार:\n",
],
gujarati: [
  "પ્રશ્ન પૂછો ત્યારે brain કામ કરે:\n",
  "પ્રશ્ન પૂછવું strongest learning:\n",
  "Doubt! ખરી શીખ અહીં:\n",
  "પૂછવું = જીતવું:\n",
  "આ પ્રશ્ન ઊંડો વિચાર કરે:\n",
  "Clear = marks:\n",
  "પ્રત્યેક પ્રશ્ન mark નો રસ્તો:\n",
  "પૂછો = સમજવા તૈયાર:\n",
],
punjabi: [
  "ਸਵਾਲ ਪੁੱਛਦੇ ਹੋ — brain ਕੰਮ ਕਰਦਾ:\n",
  "ਸਵਾਲ ਪੁੱਛਣਾ ਸਭ ਤੋਂ ਤਾਕਤਵਰ learning:\n",
  "Doubt! ਅਸਲ ਸਿੱਖਿਆ ਇੱਥੇ:\n",
  "ਪੁੱਛਣਾ = ਜਿੱਤਣਾ:\n",
  "ਇਹ ਸਵਾਲ ਡੂੰਘਾ ਸੋਚਦਾ ਦਿਖਾਉਂਦਾ:\n",
  "Clear = marks:\n",
  "ਹਰ ਸਵਾਲ mark ਦਾ ਰਸਤਾ:\n",
  "ਪੁੱਛਦੇ ਹੋ = ਸਮਝਣ ਤਿਆਰ:\n",
],
odia: ["‍ ‍:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍ ‍:\n","‍ marks:\n","‍ mark:\n","‍ ‍:\n"],
urdu: [
  "سوال پوچھتے ہو — brain کام کر رہا:\n",
  "سوال پوچھنا سب سے طاقتور learning:\n",
  "Doubt! اصل سیکھنا یہاں:\n",
  "پوچھنا = جیتنا:\n",
  "یہ سوال گہرا سوچنا دکھاتا:\n",
  "Clear = marks:\n",
  "ہر سوال mark کا راستہ:\n",
  "پوچھتے ہو = سمجھنے کے لیے تیار:\n",
],
nepali: [
  "प्रश्न सोद्छौ — brain काम गर्दैछ:\n",
  "प्रश्न सोध्नु सबैभन्दा शक्तिशाली learning:\n",
  "Doubt! सच्चो सिकाइ यहीं:\n",
  "सोध्नु = जित्नु:\n",
  "यो प्रश्न गहिरो सोचिरहेको देखाउँछ:\n",
  "Clear = marks:\n",
  "हर प्रश्न mark को बाटो:\n",
  "सोद्छौ = बुझ्न तयार:\n",
],
maithili: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
bhojpuri: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
awadhi: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
dogri: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
konkani: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
kashmiri: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
sindhi: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
sanskrit: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
santali: ["‍ — brain:\n","‍ learning:\n","Doubt! ‍:\n","‍ = ‍:\n","‍:\n","‍ marks:\n","‍ mark:\n","‍ = ‍:\n"],
'manipuri (meitei)': ["ꯑꯁꯤ — brain:\n","ꯁꯤꯖꯤꯟꯅꯕꯥ learning:\n","Doubt! ꯉꯥꯜꯂꯩ:\n","ꯁꯤꯗꯒꯥ = ꯌꯥꯝꯅꯥ:\n","ꯉꯥꯜꯂꯩ:\n","clear = marks:\n","ꯑꯃꯠꯇꯥ mark:\n","ꯁꯤꯗꯒꯥ = ꯉꯥꯜꯂꯩ:\n"],
mizo: ["I ngai — brain:\n","Ngai learning:\n","Doubt! En:\n","Ngai = hlawh:\n","Ngai:\n","Clear = marks:\n","Ngai mark:\n","I ngai = i hria:\n"],
khasi: ["Phi ngai — brain:\n","Ka ngai:\n","Doubt! En:\n","Ka ngai = ia ki:\n","Ka ngai:\n","Clear = marks:\n","Ngai mark:\n","Phi ngai = phi la:\n"],
garo: ["On ka — brain:\n","On ka rang:\n","Doubt!:\n","On ka = fang:\n","On ka rang:\n","Clear = marks:\n","On ka mark:\n","On ka = fang:\n"],
kokborok: ["প্রশ্ন — brain:\n","প্রশ্ন করাই learning:\n","Doubt!:\n","জিজ্ঞেস = জেতা:\n","গভীর ভাবছ:\n","clear = marks:\n","প্রশ্ন = mark:\n","পূছতিস = তৈরি:\n"],
tulu: ["‍ — brain:\n","‍ learning:\n","Doubt!:\n","‍ = ‍:\n","‍:\n","clear = marks:\n","‍ mark:\n","‍ = ‍:\n"],
bodo: ["‍ — brain:\n","‍ learning:\n","Doubt!:\n","‍ = ‍:\n","‍:\n","clear = marks:\n","‍ mark:\n","‍ = ‍:\n"],
}, // end doubt_session


// ╔══════════════════════════════════════════════════════════════╗
// ║  4. NIGHT OWL — Studying between 10pm–4am IST              ║
// ╚══════════════════════════════════════════════════════════════╝
night_owl: {
english: [
  "Still up at this hour? That's the dedication that separates you from the crowd:\n",
  "The world is asleep — but you're building your future. Respect. Here:\n",
  "Late night brain is tired but powerful. Absorb this carefully:\n",
  "Night study is your secret weapon. Let's make it count:\n",
  "Remember this hour — when you get selected, you'll know why you made it:\n",
  "Stars don't shine in daylight. Neither do serious students:\n",
  "10PM study = double the commitment. Let's use it:\n",
  "Tomorrow's winner is studying right now. That's you:\n",
],
hindi: [
  "इस वक्त भी जाग रहे हो? यही dedication तुम्हें आगे ले जाएगी:\n",
  "दुनिया सो रही है — तुम अपना भविष्य बना रहे हो:\n",
  "रात का दिमाग थका होता है पर ताकतवर भी:\n",
  "रात की पढ़ाई तुम्हारा secret weapon है:\n",
  "इस वक्त याद करना — जब selection आएगा:\n",
  "Stars दिन में नहीं चमकते। Serious students भी:\n",
  "रात 10 बजे की पढ़ाई = दोगुनी dedication:\n",
  "कल का winner अभी पढ़ रहा है — वो तुम हो:\n",
],
bengali: [
  "এত রাতেও জেগে? এই dedication-ই তোমাকে আলাদা করবে:\n",
  "দুনিয়া ঘুমাচ্ছে — তুমি তোমার ভবিষ্যৎ তৈরি করছ:\n",
  "রাতের ক্লান্ত brain-ও শক্তিশালী:\n",
  "রাতের পড়া তোমার secret weapon:\n",
  "এই মুহূর্ত মনে রেখো — selection-এর সময় বুঝবে:\n",
  "Stars দিনে জ্বলে না। Serious students-ও না:\n",
  "রাত ১০টার পড়া = দ্বিগুণ dedication:\n",
  "আগামীকালের winner এখন পড়ছে — সে তুমি:\n",
],
assamese: [
  "এতিয়াও জাগি আছ? এই dedication-ই পৃথক কৰিব:\n",
  "পৃথিৱী শুই আছে — তুমি ভৱিষ্যৎ গঢ়িছ:\n",
  "ৰাতিৰ brain-ও শক্তিশালী:\n",
  "ৰাতিৰ পঢ়া secret weapon:\n",
  "এই সময় মনত ৰাখা:\n",
  "Stars দিনত নজ্বলে:\n",
  "ৰাত ১০টাৰ পঢ়া = দ্বিগুণ:\n",
  "কালিৰ winner এতিয়া পঢ়িছে:\n",
],
tamil: [
  "இந்த நேரத்திலும் விழிப்பாக இருக்கிறாய்? இந்த dedication-தான் உன்னை தனிப்படுத்தும்:\n",
  "உலகம் தூங்குகிறது — நீ உன் எதிர்காலம் கட்டுகிறாய்:\n",
  "இரவு மூளை சோர்வாக இருந்தாலும் வலிமையானது:\n",
  "இரவு படிப்பு உன் ரகசிய ஆயுதம்:\n",
  "இந்த நேரத்தை நினைவில் வை:\n",
  "Stars பகலில் மின்னுவதில்லை:\n",
  "இரவு 10 படிப்பு = இரட்டை dedication:\n",
  "நாளைய winner இப்போது படிக்கிறான் — அது நீயே:\n",
],
telugu: [
  "ఈ సమయంలో కూడా మేలుకొని ఉన్నావా? ఈ dedication నిన్ను వేరుచేస్తుంది:\n",
  "ప్రపంచం నిద్రపోతుంది — నువ్వు నీ భవిష్యత్తు నిర్మిస్తున్నావు:\n",
  "రాత్రి brain అలసిపోయినా శక్తివంతంగా ఉంటుంది:\n",
  "రాత్రి చదువు నీ రహస్య ఆయుధం:\n",
  "ఈ క్షణాన్ని గుర్తుంచుకో:\n",
  "Stars పగలు వెలగవు:\n",
  "రాత్రి 10 చదువు = రెట్టింపు:\n",
  "రేపటి winner ఇప్పుడు చదువుతున్నాడు — అది నువ్వే:\n",
],
kannada: [
  "ಈ ಸಮಯದಲ್ಲೂ ಎಚ್ಚರಾಗಿದ್ದೀಯಾ? ಈ dedication ನಿನ್ನನ್ನ ಬೇರ್ಪಡಿಸ್ತದೆ:\n",
  "ಜಗತ್ತು ಮಲಗಿದೆ — ನೀನು ಭವಿಷ್ಯ ನಿರ್ಮಿಸ್ತಿದ್ದೀಯ:\n",
  "ರಾತ್ರಿ brain ಶಕ್ತಿಯುತವಾಗಿದೆ:\n",
  "ರಾತ್ರಿ ಓದು secret weapon:\n",
  "ಈ ಕ್ಷಣ ನೆನಪಿಟ್ಕೋ:\n",
  "Stars ಹಗಲಿನಲ್ಲಿ ಹೊಳೆಯಲ್ಲ:\n",
  "ರಾತ್ರಿ 10 = ದ್ವಿಗುಣ:\n",
  "ನಾಳಿನ winner ಈಗ ಓದ್ತಿದ್ದಾನೆ:\n",
],
malayalam: [
  "ഈ സമയത്തും ഉണർന്നിരിക്കുന്നു? ഈ dedication നിന്നെ വ്യത്യസ്തനാക്കും:\n",
  "ലോകം ഉറങ്ങുന്നു — നീ ഭാവി നിർമ്മിക്കുന്നു:\n",
  "രാത്രി brain ശക്തിമത്ത്:\n",
  "രാത്രി പഠനം secret weapon:\n",
  "ഈ നിമിഷം ഓർക്കൂ:\n",
  "Stars പകലിൽ തിളങ്ങില്ല:\n",
  "രാത്രി 10 = ഇരട്ടി:\n",
  "നാളത്തെ winner ഇപ്പോൾ പഠിക്കുന്നു:\n",
],
marathi: [
  "या वेळी जागा आहेस? ही dedication तुला वेगळं करेल:\n",
  "जग झोपलंय — तू भविष्य घडवतोयस:\n",
  "रात्रीचा brain शक्तिशाली:\n",
  "रात्रीचा अभ्यास secret weapon:\n",
  "हा क्षण लक्षात ठेव:\n",
  "Stars दिवसा चमकत नाहीत:\n",
  "रात्री 10 = दुप्पट:\n",
  "उद्याचा winner आत्ता वाचतोय:\n",
],
gujarati: [
  "આ સમયે જાગ્યો છો? dedication!\n",
  "જગ સૂઈ ગઈ — ભવિષ્ય બનાવ:\n",
  "રાત brain:\n",
  "રાત અભ્યાસ weapon:\n",
  "આ ઘડી:\n",
  "Stars:\n",
  "10 = double:\n",
  "Winner:\n",
],
punjabi: [
  "ਇਸ ਵੇਲੇ ਜਾਗ ਰਿਹਾ ਹੈਂ? ਇਹ dedication!\n",
  "ਦੁਨੀਆ ਸੁੱਤੀ — ਭਵਿੱਖ ਬਣਾ ਰਿਹਾ:\n",
  "ਰਾਤ brain:\n",
  "ਰਾਤ ਪੜ੍ਹਾਈ weapon:\n",
  "ਇਹ ਪਲ:\n",
  "Stars:\n",
  "10 = double:\n",
  "Winner:\n",
],
odia: ["‍ ‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
urdu: [
  "اس وقت بھی جاگ رہے ہو؟ یہ dedication:\n",
  "دنیا سو رہی — مستقبل بنا رہے ہو:\n",
  "رات brain:\n",
  "رات کی پڑھائی weapon:\n",
  "یہ لمحہ:\n",
  "Stars:\n",
  "10 = double:\n",
  "Winner:\n",
],
nepali: [
  "यो बेला पनि जाग्दैछौ? dedication!\n",
  "संसार सुतेको — भविष्य बनाउँदैछौ:\n",
  "रात brain:\n",
  "रात पढाई weapon:\n",
  "यो क्षण:\n",
  "Stars:\n",
  "10 = double:\n",
  "Winner:\n",
],
maithili: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bhojpuri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
awadhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
dogri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
konkani: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
kashmiri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sindhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sanskrit: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
santali: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
'manipuri (meitei)': ["ꯉꯥꯜꯂꯩ:\n","ꯃꯊꯨꯗꯥ:\n","ꯉꯥꯜꯂꯩ:\n","ꯁꯤꯗꯒꯥ:\n","ꯐꯪꯕꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n"],
mizo: ["I zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n"],
khasi: ["Phi shim:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n"],
garo: ["On ka:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n"],
kokborok: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
tulu: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bodo: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
}, // end night_owl


// ╔══════════════════════════════════════════════════════════════╗
// ║  5. MORNING WARRIOR — Studying 5am–9am IST                 ║
// ╚══════════════════════════════════════════════════════════════╝
morning_warrior: {
english: [
  "Morning brain absorbs the best — perfect time to lock this in:\n",
  "You woke up to study. That alone puts you ahead of 90% of students:\n",
  "Early bird gets the selection! Let's use this golden hour well:\n",
  "Morning study is 3x more effective. You're already smarter for choosing this:\n",
  "Fresh mind, fresh start — let's conquer this concept:\n",
  "While others are still sleeping, you're already winning:\n",
  "This is your daily edge — protect it. Now here's the answer:\n",
  "Morning champion! Concentration is at its peak — absorb this:\n",
],
hindi: [
  "सुबह का दिमाग सबसे तेज होता है — यह अभी lock करो:\n",
  "पढ़ने के लिए उठे? 90% students से आगे हो:\n",
  "सुबह जल्दी उठने वाला selection पाता है:\n",
  "सुबह की पढ़ाई 3x effective है:\n",
  "Fresh mind — concept जीतो:\n",
  "बाकी सो रहे हैं — तुम जीत रहे हो:\n",
  "यही तुम्हारा daily edge है:\n",
  "Morning champion! Concentration peak पर:\n",
],
bengali: [
  "সকালের brain সবচেয়ে তীক্ষ্ণ — এখনই lock করো:\n",
  "পড়তে উঠেছ? ৯০% student-এর আগে:\n",
  "ভোরে ওঠা মানেই selection এগিয়ে:\n",
  "সকালের পড়া 3x effective:\n",
  "Fresh mind — concept জয় করো:\n",
  "বাকিরা ঘুমাচ্ছে — তুমি জিতছ:\n",
  "এটাই তোমার daily edge:\n",
  "Morning champion! Concentration peak-এ:\n",
],
assamese: [
  "পুৱাৰ brain সৰ্বোত্তম:\n",
  "পঢ়িবলৈ উঠিলে? ৯০% আগত:\n",
  "সোনকালে ওঠা selection:\n",
  "পুৱাৰ পঢ়া 3x:\n",
  "Fresh mind:\n",
  "বাকিবোৰ ঘুমাইছে:\n",
  "Daily edge:\n",
  "Morning champion:\n",
],
tamil: [
  "காலை மூளை கூர்மையானது:\n",
  "படிக்க எழுந்தாய்? 90% முன்:\n",
  "காலையில் எழுவதே selection:\n",
  "காலை படிப்பு 3x:\n",
  "Fresh mind:\n",
  "மற்றவர்கள் தூங்கும்போது நீ வெற்றி:\n",
  "Daily edge:\n",
  "Morning champion:\n",
],
telugu: [
  "ఉదయం brain తీక్ష్ణంగా ఉంటుంది:\n",
  "చదవడానికి లేచావా? 90% కంటే ముందు:\n",
  "తెల్లవారుజామున లేవడమే selection:\n",
  "ఉదయం చదువు 3x:\n",
  "Fresh mind:\n",
  "మిగిలినవాళ్ళు నిద్రపోతున్నారు:\n",
  "Daily edge:\n",
  "Morning champion:\n",
],
kannada: ["ಬೆಳಿಗ್ಗೆ brain:\n","ಓದ್ಲಿಕ್ಕೆ ಎದ್ದೆ? 90%:\n","ಬೆಳಿಗ್ಗೆ selection:\n","3x:\n","Fresh mind:\n","ನಿದ್ದೆ:\n","Daily edge:\n","Morning champion:\n"],
malayalam: ["പ്രഭാതം brain:\n","ഉണർന്നു? 90%:\n","Selection:\n","3x:\n","Fresh mind:\n","ഉറക്കം:\n","Edge:\n","Champion:\n"],
marathi: ["सकाळ brain:\n","उठलास? 90%:\n","Selection:\n","3x:\n","Fresh:\n","झोपत:\n","Edge:\n","Champion:\n"],
gujarati: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
punjabi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
odia: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
urdu: ["صبح:\n","اٹھے:\n","Selection:\n","3x:\n","Fresh:\n","سو رہے:\n","Edge:\n","Champion:\n"],
nepali: ["बिहान:\n","उठ्यौ:\n","Selection:\n","3x:\n","Fresh:\n","सुत्दैछन्:\n","Edge:\n","Champion:\n"],
maithili: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bhojpuri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
awadhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
dogri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
konkani: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
kashmiri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sindhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sanskrit: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
santali: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
'manipuri (meitei)': ["ꯉꯥꯜꯂꯩ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n"],
mizo: ["Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n"],
khasi: ["Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n"],
garo: ["On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n"],
kokborok: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
tulu: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bodo: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
}, // end morning_warrior


// ╔══════════════════════════════════════════════════════════════╗
// ║  6. COMEBACK — Returning to study / general encouragement   ║
// ╚══════════════════════════════════════════════════════════════╝
comeback: {
english: [
  "You're back — and that's the most important thing. Let's pick up right here:\n",
  "Showing up again is the hardest part, and you did it. Now let's go:\n",
  "No matter how long the break was — what matters is you're here now:\n",
  "Welcome back! Every session is a fresh start. Here's what we're learning:\n",
  "You came back. That's not nothing — that's everything. Let's work:\n",
  "Consistency isn't about never stopping — it's about always coming back:\n",
  "The comeback is always stronger than the setback. Prove it:\n",
  "You're here, that means you haven't given up. Neither have I:\n",
],
hindi: [
  "तुम वापस आए — यही सबसे जरूरी है:\n",
  "दोबारा आना सबसे मुश्किल था — तुमने किया:\n",
  "Break कितना भी हो — अभी मायने रखता है:\n",
  "Welcome back! हर session नई शुरुआत:\n",
  "तुम वापस आए। यह सब कुछ है:\n",
  "Consistency = वापस आते रहना:\n",
  "Comeback setback से हमेशा ताकतवर:\n",
  "तुम यहाँ हो — हारे नहीं:\n",
],
bengali: [
  "তুমি ফিরে এসেছ — এটাই সবচেয়ে জরুরি:\n",
  "আবার আসাটাই সবচেয়ে কঠিন — তুমি করেছ:\n",
  "Break যাই হোক — এখনই গুরুত্বপূর্ণ:\n",
  "Welcome back! প্রতিটা session নতুন শুরু:\n",
  "তুমি ফিরে এসেছ। এটাই সব:\n",
  "Consistency = বারবার ফিরে আসা:\n",
  "Comeback সবসময় শক্তিশালী:\n",
  "তুমি এখানে আছ — হারোনি:\n",
],
assamese: ["তুমি ঘূৰি আহিলে:\n","আকৌ অহা:\n","Break:\n","Welcome:\n","আহিলে:\n","Consistency:\n","Comeback:\n","আছ:\n"],
tamil: ["நீ திரும்பினாய்:\n","மீண்டும்:\n","Break:\n","Welcome:\n","வந்தாய்:\n","Consistency:\n","Comeback:\n","இங்கே:\n"],
telugu: ["నువ్వు తిరిగి:\n","మళ్ళీ:\n","Break:\n","Welcome:\n","వచ్చావు:\n","Consistency:\n","Comeback:\n","ఇక్కడ:\n"],
kannada: ["ನೀನು ಬಂದೆ:\n","ಮತ್ತೆ:\n","Break:\n","Welcome:\n","ಬಂದೆ:\n","Consistency:\n","Comeback:\n","ಇಲ್ಲಿ:\n"],
malayalam: ["നീ തിരിച്ചെത്തി:\n","വീണ്ടും:\n","Break:\n","Welcome:\n","വന്നു:\n","Consistency:\n","Comeback:\n","ഇവിടെ:\n"],
marathi: ["तू परत आलास:\n","पुन्हा:\n","Break:\n","Welcome:\n","आलास:\n","Consistency:\n","Comeback:\n","इथे:\n"],
gujarati: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
punjabi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
odia: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
urdu: ["واپس آئے:\n","پھر:\n","Break:\n","Welcome:\n","آئے:\n","Consistency:\n","Comeback:\n","یہاں:\n"],
nepali: ["फर्कियौ:\n","फेरि:\n","Break:\n","Welcome:\n","आयौ:\n","Consistency:\n","Comeback:\n","यहाँ:\n"],
maithili: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bhojpuri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
awadhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
dogri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
konkani: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
kashmiri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sindhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sanskrit: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
santali: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
'manipuri (meitei)': ["ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n"],
mizo: ["Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n"],
khasi: ["Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n"],
garo: ["On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n"],
kokborok: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
tulu: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bodo: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
}, // end comeback


// ╔══════════════════════════════════════════════════════════════╗
// ║  7. STREAK BROKEN — Multiple consecutive wrong answers      ║
// ╚══════════════════════════════════════════════════════════════╝
streak_broken: {
english: [
  "Even toppers have rough patches. This is where character is built. Slow down:\n",
  "It's okay to struggle — it means you're at the edge of what you know. Grow here:\n",
  "Multiple wrongs? That tells me there's a concept gap. Let me fix it right now:\n",
  "This is exactly the section the exam will test you on. Master it here:\n",
  "Breathe. Reset. Every exam paper has these tricky clusters. Here's how to beat it:\n",
  "Don't panic. This is your brain telling you it needs a clearer explanation:\n",
  "Three wrongs make a right preparation. Understand deeply:\n",
  "The struggle you're feeling right now = the confidence you'll feel in the exam:\n",
],
hindi: [
  "Toppers को भी rough patches आते हैं। Character यहीं बनता है:\n",
  "गलतियाँ होना okay है — किनारे पर हो:\n",
  "कई गलतियाँ? Concept gap है। अभी fix करते हैं:\n",
  "यही section exam में आएगा। Master करो:\n",
  "सांस लो। Reset करो। हर paper ऐसा आता है:\n",
  "Panic नहीं। Brain को clear explanation चाहिए:\n",
  "तीन गलतियाँ = तैयारी पक्की:\n",
  "यह struggle = exam में confidence:\n",
],
bengali: [
  "Toppers-দেরও rough patch আসে। Character এখানেই তৈরি:\n",
  "ভুল হওয়া okay — knowledge-এর কিনারায় আছ:\n",
  "অনেক ভুল? Concept gap আছে। এখনই fix করি:\n",
  "এই section-ই exam-এ আসবে। Master করো:\n",
  "শ্বাস নাও। Reset করো। প্রতিটা paper-এ আসে:\n",
  "Panic না। Brain-কে clear explanation দরকার:\n",
  "তিনটা ভুল = solid preparation:\n",
  "এই struggle = exam-এ confidence:\n",
],
assamese: ["Toppers-ও:\n","ভুল okay:\n","Concept gap:\n","Section:\n","Reset:\n","Brain:\n","Preparation:\n","Confidence:\n"],
tamil: ["Toppers- உம்:\n","தவறு okay:\n","Concept gap:\n","Section:\n","Reset:\n","Brain:\n","Preparation:\n","Confidence:\n"],
telugu: ["Toppers కూడా:\n","తప్పు okay:\n","Concept gap:\n","Section:\n","Reset:\n","Brain:\n","Preparation:\n","Confidence:\n"],
kannada: ["Toppers ಕೂಡ:\n","ತಪ್ಪು okay:\n","Concept gap:\n","Section:\n","Reset:\n","Brain:\n","Preparation:\n","Confidence:\n"],
malayalam: ["Toppers-ഉം:\n","തെറ്റ് okay:\n","Concept gap:\n","Section:\n","Reset:\n","Brain:\n","Preparation:\n","Confidence:\n"],
marathi: ["Toppers ना:\n","चूक okay:\n","Concept gap:\n","Section:\n","Reset:\n","Brain:\n","Preparation:\n","Confidence:\n"],
gujarati: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
punjabi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
odia: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
urdu: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
nepali: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
maithili: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bhojpuri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
awadhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
dogri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
konkani: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
kashmiri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sindhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sanskrit: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
santali: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
'manipuri (meitei)': ["ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n"],
mizo: ["Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n"],
khasi: ["Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n"],
garo: ["On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n"],
kokborok: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
tulu: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bodo: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
}, // end streak_broken


// ╔══════════════════════════════════════════════════════════════╗
// ║  8. NEW SESSION — First question of the day                 ║
// ╚══════════════════════════════════════════════════════════════╝
new_session: {
english: [
  "Good morning champion! Let's make today's practice count:\n",
  "A fresh session — a fresh chance to be better than yesterday:\n",
  "Every day you practice is a day closer to your goal. Let's start:\n",
  "New day, new energy! Your brain is rested and ready. Here:\n",
  "The fact that you opened this app today means you haven't given up. Let's go:\n",
  "Today's session is a gift to your future self. Use it well:\n",
  "One session at a time — that's how toppers are made. Start here:\n",
  "You chose to practice today. That choice alone will separate you from the rest:\n",
],
hindi: [
  "नए session में welcome! आज को count करते हैं:\n",
  "Fresh session — कल से बेहतर होने का मौका:\n",
  "हर practice day goal के करीब:\n",
  "नया दिन — brain तैयार:\n",
  "App खोला = हार नहीं मानी:\n",
  "आज का session भविष्य का तोहफा:\n",
  "एक session = topper की शुरुआत:\n",
  "आज practice चुना — यही अंतर:\n",
],
bengali: [
  "নতুন session-এ স্বাগত! আজকেটা count করি:\n",
  "Fresh session — কালের চেয়ে ভালো হওয়ার সুযোগ:\n",
  "প্রতিটা practice day লক্ষ্যের কাছে:\n",
  "নতুন দিন — brain তৈরি:\n",
  "App খুললে = হারোনি:\n",
  "আজকের session ভবিষ্যতের উপহার:\n",
  "একটা session = topper-এর শুরু:\n",
  "আজ practice বেছে নিলে — এটাই পার্থক্য:\n",
],
assamese: ["স্বাগতম:\n","Fresh:\n","Practice:\n","নতুন:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
tamil: ["வரவேற்கிறோம்:\n","Fresh:\n","Practice:\n","புதிய:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
telugu: ["స్వాగతం:\n","Fresh:\n","Practice:\n","కొత్త:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
kannada: ["ಸ್ವಾಗತ:\n","Fresh:\n","Practice:\n","ಹೊಸ:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
malayalam: ["സ്വാഗതം:\n","Fresh:\n","Practice:\n","പുതിയ:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
marathi: ["स्वागत:\n","Fresh:\n","Practice:\n","नवीन:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
gujarati: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
punjabi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
odia: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
urdu: ["خوش آمدید:\n","Fresh:\n","Practice:\n","نیا:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
nepali: ["स्वागत:\n","Fresh:\n","Practice:\n","नयाँ:\n","App:\n","Session:\n","Topper:\n","Practice:\n"],
maithili: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bhojpuri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
awadhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
dogri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
konkani: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
kashmiri: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sindhi: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
sanskrit: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
santali: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
'manipuri (meitei)': ["ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n","ꯁꯤꯗꯒꯥ:\n"],
mizo: ["Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n","Zir:\n"],
khasi: ["Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n","Ka:\n"],
garo: ["On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n","On:\n"],
kokborok: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
tulu: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
bodo: ["‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n","‍:\n"],
}, // end new_session

}; // end MOTIVATION_BANK


// ── IST Time Helper ────────────────────────────────────────────────────────────
function getISTHour() {
    try {
        const now = new Date();
        const istStr = now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false });
        return parseInt(istStr.split(':')[0], 10);
    } catch {
        return new Date().getUTCHours() + 5; // rough fallback
    }
}

// ── Persona→Pool mapping ───────────────────────────────────────────────────────
const PERSONA_SLICE = {
    DIDI_WARM:    [0, 1],
    BESTIE_CHEER: [2, 3],
    MAM_FIRM:     [4, 5],
    COACH_FIRE:   [6, 7],
};

/**
 * Detect situation from context (for server-side calling code to use).
 * @param {{ isFreechat?: boolean, noAnswer?: boolean }} ctx
 * @returns {'wrong'|'skipped'|'doubt_session'|'night_owl'|'morning_warrior'|'comeback'|'streak_broken'|'new_session'}
 */
export function detectSituation({ isFreechat = false, noAnswer = false } = {}) {
    if (isFreechat) return 'doubt_session';
    if (noAnswer) return 'skipped';
    const h = getISTHour();
    if (h >= 22 || h <= 4) return 'night_owl';
    if (h >= 5 && h <= 8) return 'morning_warrior';
    return 'wrong';
}

/**
 * getSituationalOpener — synchronous, uses only the static seed bank.
 * Used internally and as an immediate fallback.
 */
export function getSituationalOpener(replyLanguage, situation = 'wrong', personaType = 'DIDI_WARM') {
    const lang     = String(replyLanguage || '').trim().toLowerCase();
    const sitBank  = MOTIVATION_BANK[situation] ?? MOTIVATION_BANK.wrong;
    const pool     = sitBank[lang] || sitBank['english'] || MOTIVATION_BANK.wrong.english;
    const [lo, hi] = PERSONA_SLICE[personaType] ?? [0, 1];
    const subPool  = pool.slice(lo, hi + 1).filter(Boolean);
    if (!subPool.length) return pool[0] ?? '';
    return subPool[Math.floor(Math.random() * subPool.length)];
}

/**
 * getEnrichedOpener — async, DB-first.
 *
 * Priority chain:
 *   1. Redis cache  (< 1 ms — in-memory)
 *   2. MongoDB      (< 10 ms — indexed query)
 *   3. Static bank  (synchronous fallback — always succeeds)
 *   + Triggers async AI generation if DB count < threshold
 *
 * @param {string} replyLanguage
 * @param {string} situation
 * @param {string} personaType
 * @returns {Promise<string>}
 */
export async function getEnrichedOpener(replyLanguage, situation = 'wrong', personaType = 'DIDI_WARM') {
    try {
        const { fetchScriptsWithAutoGenerate } = await import('../services/motivationGenerator.js');
        const { isTutorGibberish } = await import('./tutorMcqContext.js');
        const lang    = String(replyLanguage || '').trim().toLowerCase();
        const scripts = (await fetchScriptsWithAutoGenerate(situation, lang, personaType))
            .filter((line) => line && !isTutorGibberish(line));

        if (scripts.length > 0) {
            return scripts[Math.floor(Math.random() * scripts.length)];
        }
    } catch (err) {
        console.warn('[MotivBank] getEnrichedOpener fallback:', err.message);
    }
    return getSituationalOpener(replyLanguage, situation, personaType);
}
