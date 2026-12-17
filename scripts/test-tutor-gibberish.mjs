import { isTutorGibberish } from '../utils/tutorMcqContext.js';

const good =
    'Plants absorb carbon dioxide during photosynthesis, not oxygen. Option B is wrong because plants release oxygen as a byproduct.';
const bad = 'Qzwp Xkfg Btms Nhrd';

const cases = [
    ['exam English', good, false],
    ['keyboard smash', bad, true],
];

let ok = 0;
for (const [name, text, expect] of cases) {
    const got = isTutorGibberish(text);
    const pass = got === expect;
    console.log(pass ? 'PASS' : 'FAIL', name, 'expected', expect, 'got', got);
    if (pass) ok += 1;
}
process.exit(ok === cases.length ? 0 : 1);
