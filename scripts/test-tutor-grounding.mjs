import { isTutorExplanationGrounded } from '../utils/tutorMcqContext.js';

const q = 'pure comparative negligence plaintiff 40% fault damages 100000';
const correct = '$60,000';
const good = 'pure comparative negligence e plaintiff er 40% doser karone 60% recovery, tai 60000 taka.';
const bad = 'eta ekta physics question, gravity niye bolchi.';
const wrongNum = 'apni 40000 paben karon 40% fault.';

const cases = [
    ['good', good, true],
    ['bad', bad, false],
    ['wrongNum', wrongNum, false],
    ['simpleMath', 'The correct answer is 4 because 2 + 2 equals 4.', true],
    ['simpleMathBad', 'This is about gravity and Newton laws.', false],
];

let ok = 0;
for (const [name, text, expect] of cases) {
    const qArg = name.startsWith('simpleMath') ? 'What is 2 + 2?' : q;
    const correctArg = name.startsWith('simpleMath') ? '4' : correct;
    const got = isTutorExplanationGrounded(qArg, correctArg, text);
    const pass = got === expect;
    console.log(pass ? 'PASS' : 'FAIL', name, 'expected', expect, 'got', got);
    if (pass) ok += 1;
}
process.exit(ok === cases.length ? 0 : 1);
