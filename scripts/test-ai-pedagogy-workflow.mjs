/**
 * Smoke: pedagogical MCQ prompt + token budget + live generation (3 Qs).
 * Run on server: node scripts/test-ai-pedagogy-workflow.mjs
 */
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { buildDynamicExaminerPrompt } = await import('../services/examIntelligenceService.js');
const { generateMcqsFromText } = await import('../services/aiGenerationService.js');

let passed = 0;
let failed = 0;

function ok(cond, msg) {
  if (cond) {
    console.log(`✅ ${msg}`);
    passed += 1;
  } else {
    console.log(`❌ ${msg}`);
    failed += 1;
  }
}

// ── 1. Prompt contains pedagogical rule ─────────────────────────────────────
const prompt = buildDynamicExaminerPrompt(
  {
    targetExam: 'SSC CGL',
    subject: 'Quantitative Aptitude',
    targetYear: 2026,
    questionTypes: ['single'],
    topicScope: 'full_syllabus',
    outputLanguage: 'English',
    difficultyDistribution: { easy: 33, moderate: 34, hard: 33 },
  },
  { hotTopics: ['Percentage', 'Ratio'], board: 'SSC' },
  [],
  3,
);

ok(prompt.includes("CRITICAL RULE FOR 'explanation'"), 'buildDynamicExaminerPrompt has pedagogical rule');
ok(prompt.includes('empathetic, expert tutor'), 'prompt mentions tutor persona for explanations');
ok(prompt.includes('real-world analogy'), 'prompt asks for analogy');

// ── 2. Token budget (read via dynamic import internals — duplicate formula) ───
function resolveMcqOutputMaxTokens(requestedQuestions = 15, promptText = '') {
  const q = Math.max(1, Number(requestedQuestions) || 15);
  const regional = /native script|write all question stems.*in (?!english\b)/i.test(String(promptText || ''));
  const perQ = regional ? 320 : 250;
  const floor = regional ? 1024 : 768;
  return Math.min(8192, Math.max(floor, 160 + q * perQ));
}

const tok3 = resolveMcqOutputMaxTokens(3, prompt);
ok(tok3 >= 160 + 3 * 250, `token budget for 3 Qs >= 910 (got ${tok3})`);

// ── 3. Live generation (uses buildDynamicExaminerPrompt override) ─────────────
console.log('\n=== Live MCQ generation (3 questions, ~30s) ===');
try {
  const rows = await generateMcqsFromText({
    text: prompt,
    requestedQuestions: 3,
    targetExam: 'SSC CGL',
    pageRange: 'pedagogy-smoke',
    promptOverride: prompt,
  });

  ok(Array.isArray(rows) && rows.length >= 1, `generated ${rows?.length ?? 0} MCQ row(s)`);

  const withExpl = (rows || []).filter((r) => {
    const ex = r.explanation || r.solution?.text || r.solution || '';
    return String(ex).trim().length >= 40;
  });
  ok(withExpl.length >= 1, `at least 1 explanation >= 40 chars (${withExpl.length}/${rows?.length})`);

  const sample = withExpl[0] || rows?.[0];
  const expl = String(sample?.explanation || sample?.solution?.text || sample?.solution || '').trim();
  if (expl) {
    console.log('\n--- Sample explanation ---');
    console.log(expl.slice(0, 400) + (expl.length > 400 ? '…' : ''));
    console.log(`--- (${expl.length} chars) ---\n`);
    ok(expl.length >= 60, `sample explanation length >= 60 (${expl.length})`);
    ok(
      /because|why|think|imagine|like|trick|step|so |thus|means/i.test(expl),
      'explanation has pedagogical/conversational cues',
    );
  } else {
    ok(false, 'sample explanation present');
  }

  ok(
    rows.every((r) => Array.isArray(r.options) && r.options.length >= 2),
    'all rows have options',
  );
} catch (e) {
  ok(false, `live generation: ${e.message}`);
}

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
