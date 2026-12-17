#!/usr/bin/env node
/**
 * E2E grading: real QuestionBank from Mongo → submit-style answers → expected marks.
 * Q1 correct, Q2 wrong, Q3 skip, Q4 correct (+4/−1 default).
 *
 * Run: node scripts/test-bank-exam-e2e.mjs
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import QuestionBank from '../models/QuestionBank.js';

const isTrueLike = (val) => val === true || val === 'true' || val === 1 || val === '1';
const OPT_LETTER_KEYS = ['A', 'B', 'C', 'D', 'E'];

const findOptionByKeyOrId = (options = [], keyOrId) => {
  if (keyOrId == null) return null;
  const val = String(keyOrId).trim();
  if (!val) return null;
  const letterIdx = OPT_LETTER_KEYS.indexOf(val.toUpperCase());
  if (letterIdx >= 0) return options[letterIdx] ?? null;
  const byId = options.find((o) => {
    const candidates = [o?.id, o?._id, o?.sourceId, o?.mongoOptionId, o?.optionId, o?.value];
    return candidates.some((c) => c != null && String(c).trim() === val);
  });
  if (byId) return byId;
  if (/^opt\d+$/i.test(val)) {
    const idx = parseInt(val.replace(/\D/g, ''), 10) - 1;
    return options[idx] ?? null;
  }
  if (!Number.isNaN(parseInt(val, 10))) return options[parseInt(val, 10)] ?? null;
  return null;
};

/** Mirrors examController.js (isCorrect flag first). */
const resolveCorrectAnswerKey = (q = {}) => {
  const options = Array.isArray(q.options) ? q.options : [];
  const correctIdx = options.findIndex((opt) => isTrueLike(opt?.isCorrect));
  if (correctIdx >= 0) {
    const opt = options[correctIdx] || {};
    const optId = opt.id ?? opt._id ?? null;
    if (optId != null && String(optId).trim() !== '') return String(optId).trim();
    return `opt${correctIdx + 1}`;
  }
  const direct = q.correctAnswer ?? q.right_ans ?? q.correctOption ?? q.answer ?? q.correct ?? null;
  if (direct != null && String(direct).trim() !== '') return String(direct).trim();
  return null;
};

const optionIdentityKey = (opt) => {
  if (!opt || typeof opt !== 'object') return '';
  return String(opt.id || opt._id || opt.sourceId || '').trim();
};

function flattenBankQuestions(bank) {
  let questions = [];
  if (Array.isArray(bank.questions) && bank.questions.length) questions = [...bank.questions];
  if (Array.isArray(bank.sections)) {
    for (const sec of bank.sections) {
      if (Array.isArray(sec.questions)) questions.push(...sec.questions);
    }
  }
  return questions;
}

function pickCorrectAndWrongIds(q) {
  const opts = Array.isArray(q.options) ? q.options : [];
  const correctIdx = opts.findIndex((o) => isTrueLike(o?.isCorrect));
  if (correctIdx < 0) return null;
  const correctOpt = opts[correctIdx];
  const correctId = String(correctOpt?.id ?? correctOpt?._id ?? `opt${correctIdx + 1}`).trim();
  const wrongOpt = opts.find((o, i) => i !== correctIdx && (o?.text || o?.id || o?._id));
  const wrongId = wrongOpt
    ? String(wrongOpt.id ?? wrongOpt._id ?? '').trim()
    : '';
  if (!wrongId || wrongId === correctId) return null;
  return { correctId, wrongId };
}

function gradeAnswer(dbQ, rawUser, posMark, negMark) {
  const mappedOpts = (dbQ.options || []).map((o, idx) => ({
    id: String(o.id || o._id || `opt${idx + 1}`),
    _id: o?._id != null ? String(o._id) : '',
    sourceId: o?.id != null ? String(o.id) : '',
    text: o?.text || '',
  }));
  const correctOption = resolveCorrectAnswerKey(dbQ);
  const hasAnswer = rawUser != null && String(rawUser).trim() !== '';
  if (!hasAnswer) return { isCorrect: false, marksObtained: 0, status: 'skipped' };

  const uAns = String(rawUser).trim();
  const cAns = String(correctOption || '').trim();
  const selectedResolvedOpt = findOptionByKeyOrId(mappedOpts, uAns);
  const correctResolvedOpt =
    findOptionByKeyOrId(mappedOpts, cAns)
    || mappedOpts.find((_, i) => isTrueLike((dbQ.options || [])[i]?.isCorrect));

  const selKey = optionIdentityKey(selectedResolvedOpt);
  const corKey = optionIdentityKey(correctResolvedOpt);
  const isCorrect = selKey && corKey ? selKey === corKey : uAns === cAns;

  if (!correctOption) return { isCorrect: false, marksObtained: 0, status: 'skipped' };
  if (isCorrect) return { isCorrect: true, marksObtained: posMark, status: 'correct' };
  return { isCorrect: false, marksObtained: -negMark, status: 'wrong' };
}

let fail = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error('[FAIL]', msg);
    fail += 1;
  } else {
    console.log('[PASS]', msg);
  }
}

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) {
  console.error('MONGO_URI missing — cannot load real bank');
  process.exit(1);
}

await mongoose.connect(uri, { serverSelectionTimeoutMS: 25000 });

const banks = await QuestionBank.find({
  $or: [
    { 'questions.3': { $exists: true } },
    { 'sections.questions.3': { $exists: true } },
  ],
  isDeleted: { $ne: true },
})
  .select('title questions sections config meta')
  .limit(30)
  .lean();

let bank = null;
let questions = [];
for (const b of banks) {
  const qs = flattenBankQuestions(b).filter((q) => pickCorrectAndWrongIds(q));
  if (qs.length >= 4) {
    bank = b;
    questions = qs.slice(0, 4);
    break;
  }
}

if (!bank) {
  console.error('[FAIL] No bank with 4+ gradable questions found');
  await mongoose.disconnect();
  process.exit(1);
}

const pos = Number(bank.config?.marksPerQuestion ?? bank.meta?.marksPerQuestion ?? 4) || 4;
const neg = Number(bank.config?.negativeMarks ?? bank.meta?.negativeMarks ?? 1) || 1;

console.log(`\nBank: ${bank.title || bank._id} (${questions.length} questions tested)`);
console.log(`Marking: +${pos} / -${neg}\n`);

const plan = [
  { label: 'Q1 correct', pick: 'correct' },
  { label: 'Q2 wrong', pick: 'wrong' },
  { label: 'Q3 skip', pick: 'skip' },
  { label: 'Q4 correct', pick: 'correct' },
];

let score = 0;
let correct = 0;
let wrong = 0;
let skipped = 0;

for (let i = 0; i < plan.length; i++) {
  const q = questions[i];
  const ids = pickCorrectAndWrongIds(q);
  const qid = String(q._id || q.id || `q${i}`);
  let selected = '';
  if (plan[i].pick === 'correct') selected = ids.correctId;
  else if (plan[i].pick === 'wrong') selected = ids.wrongId;

  const g = gradeAnswer(q, selected || null, pos, neg);
  score += g.marksObtained;
  if (g.status === 'correct') correct += 1;
  else if (g.status === 'wrong') wrong += 1;
  else skipped += 1;

  const expectCorrect = plan[i].pick === 'correct';
  const expectWrong = plan[i].pick === 'wrong';
  const expectSkip = plan[i].pick === 'skip';

  assert(
    expectCorrect ? g.isCorrect && g.marksObtained === pos
      : expectWrong ? !g.isCorrect && g.marksObtained === -neg
        : expectSkip ? g.marksObtained === 0 && !g.isCorrect
          : false,
    `${plan[i].label} → ${g.status} (${g.marksObtained > 0 ? '+' : ''}${g.marksObtained}) qid=${qid.slice(0, 12)}`,
  );
}

const expectedScore = pos - neg + pos;
assert(score === expectedScore, `total score ${score} === ${expectedScore}`);
assert(correct === 2, `correct count ${correct}`);
assert(wrong === 1, `wrong count ${wrong}`);
assert(skipped === 1, `skipped count ${skipped}`);

console.log('\n--- Result summary (server grading mirror) ---');
console.log(`Score: ${Math.max(score, 0)} (raw ${score}) | Correct: ${correct} | Wrong: ${wrong} | Skipped: ${skipped}`);

await mongoose.disconnect();

if (fail) {
  console.error(`\n${fail} check(s) failed.`);
  process.exit(1);
}
console.log('\nBank exam E2E (server grading): ALL PASS');
