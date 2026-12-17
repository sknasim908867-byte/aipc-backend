import { detectTutorReplyLanguageFromText } from '../utils/tutorPersona.js';

const cases = [
    ['Bengali Q', 'একজন plaintiff pure comparative negligence-এ ৪০% দোষী', 'Bengali'],
    ['English Q', 'A plaintiff sues a defendant for negligence under comparative fault rules', 'English'],
    ['Hindi Q', 'यह प्रश्न भारतीय संविधान के अनुच्छेद पर आधारित है', 'Hindi'],
];

for (const [name, text, expect] of cases) {
    const got = detectTutorReplyLanguageFromText(text);
    console.log(got === expect ? 'PASS' : 'FAIL', name, '→', got, `(expected ${expect})`);
}
