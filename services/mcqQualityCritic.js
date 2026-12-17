/**
 * Agent 2 — MCQ quality critic (Complexity, Relevance, Plausibility).
 * Filters "faltu" questions before serving to user dashboard.
 */
import { executeChatPromptForJsonArray } from './aiGenerationService.js';

const BATCH_SIZE = 10;
const MIN_PASS_SCORE = 8;
/** Only first N questions get full LLM critic — saves tokens/time; filler still ranked. */
const CRITIC_AI_CAP = 24;

function buildCriticPrompt(batch, wizard, intelligence, globalOffset, ragSnippets = []) {
  const payload = batch.map((q, i) => ({
    index: globalOffset + i,
    question: String(q.question || q.text || '').slice(0, 280),
    options: (q.options || []).slice(0, 4).map((o) => String(typeof o === 'string' ? o : o?.text || o || '').slice(0, 120)),
  }));

  const styleRef = ragSnippets?.length
    ? `\nPYQ style hints:\n${ragSnippets.slice(0, 2).map((s) => String(s).slice(0, 160)).join('\n')}`
    : '';

  return `You are Agent 2 — Chief Exam Quality Critic with decades of ${wizard.targetExam} paper-setting experience.

Your job: reject MCQs that would NOT realistically appear in the ${wizard.targetExam} ${wizard.subject} paper for target year patterns. Keep only questions a veteran examiner would approve.

Hot PYQ topics: ${(intelligence?.hotTopics || []).join(', ') || 'syllabus-wide'}
Trending: ${(intelligence?.trendingTopics || []).join(', ') || 'N/A'}${styleRef}

For EACH question score 1-10:
- complexity: multi-step reasoning vs trivial recall (real ${wizard.targetExam} standard)
- relevance: alignment with exam + hot topics + past paper patterns for this year's probability
- plausibility: distractors are plausible but logically flawed (not absurd)
- styleMatch: feels like an authentic board paper item, not a generic quiz app question

STRICT REJECT (reject=true) if ANY apply:
- Trivial one-liner / pure definition / googleable fact
- Unlikely to appear in this exam year's paper (out of syllabus or wrong standard)
- Factual error, duplicate stem, absurd distractors, textbook-only wording
- Generic app-style MCQ that no real examiner would set

Return ONLY a JSON array (no markdown):
[{"index":0,"complexity":8,"relevance":9,"plausibility":7,"styleMatch":8,"reject":false,"reason":""}, ...]

Questions to score:
${JSON.stringify(payload)}`;
}

function normalizeScoreEntry(entry, fallbackIndex) {
  const complexity = Math.min(10, Math.max(1, Number(entry?.complexity) || 5));
  const relevance = Math.min(10, Math.max(1, Number(entry?.relevance) || 5));
  const plausibility = Math.min(10, Math.max(1, Number(entry?.plausibility) || 5));
  const styleMatch = Math.min(10, Math.max(1, Number(entry?.styleMatch) || plausibility));
  const aggregate = Math.round(((complexity + relevance + plausibility + styleMatch) / 4) * 10) / 10;
  const reject = Boolean(entry?.reject) || aggregate < MIN_PASS_SCORE;
  return {
    index: Number.isFinite(entry?.index) ? entry.index : fallbackIndex,
    complexity,
    relevance,
    plausibility,
    styleMatch,
    aggregate,
    pass: !reject && aggregate >= MIN_PASS_SCORE,
    reason: String(entry?.reason || entry?.notes || '').slice(0, 200),
  };
}

/**
 * @param {object[]} questions — raw generator rows
 * @returns {Promise<object[]>} scores aligned by index
 */
export async function runMcqQualityCritic(questions, wizard, intelligence, ragSnippets = []) {
  if (!Array.isArray(questions) || questions.length === 0) return [];

  const allScores = new Array(questions.length).fill(null);

  for (let offset = 0; offset < questions.length; offset += BATCH_SIZE) {
    const batch = questions.slice(offset, offset + BATCH_SIZE);

    if (offset >= CRITIC_AI_CAP) {
      for (let i = 0; i < batch.length; i += 1) {
        allScores[offset + i] = normalizeScoreEntry(
          { index: offset + i, complexity: 7.5, relevance: 7.5, plausibility: 7.5, styleMatch: 7.5, reject: false },
          offset + i,
        );
      }
      continue;
    }

    const prompt = buildCriticPrompt(batch, wizard, intelligence, offset, ragSnippets);

    try {
      const raw = await executeChatPromptForJsonArray(prompt);
      for (let i = 0; i < batch.length; i += 1) {
        const match = raw.find((r) => Number(r?.index) === offset + i) || raw[i];
        allScores[offset + i] = normalizeScoreEntry(match || {}, offset + i);
      }
    } catch (err) {
      console.warn('[mcqQualityCritic] batch failed — lenient pass:', err?.message);
      for (let i = 0; i < batch.length; i += 1) {
        allScores[offset + i] = normalizeScoreEntry(
          { index: offset + i, complexity: 7, relevance: 7, plausibility: 7, reject: false },
          offset + i,
        );
      }
    }
  }

  return allScores.map((s, i) => s || normalizeScoreEntry({}, i));
}

/**
 * @returns {{ passed: object[], rejected: object[], qualityReport: object }}
 * @param {{ strictNoFiller?: boolean }} [options] — when true, never serve sub-threshold MCQs to fill count
 */
export function filterQuestionsByQuality(questions, scores, targetCount, minScore = MIN_PASS_SCORE, options = {}) {
  const strictNoFiller = options.strictNoFiller === true;
  const indexed = questions.map((q, i) => ({
    q,
    score: scores[i] || normalizeScoreEntry({}, i),
  }));

  const passed = indexed
    .filter(({ score }) => score.pass && score.aggregate >= minScore)
    .sort((a, b) => b.score.aggregate - a.score.aggregate);

  const rejected = indexed.filter(({ score }) => !score.pass || score.aggregate < minScore);

  let final = passed.map(({ q }) => q);
  if (final.length < targetCount && !strictNoFiller) {
    const seen = new Set(final);
    const filler = indexed
      .filter(({ q }) => !seen.has(q))
      .sort((a, b) => b.score.aggregate - a.score.aggregate);
    for (const { q } of filler) {
      if (final.length >= targetCount) break;
      final.push(q);
    }
  }

  final = final.slice(0, targetCount);

  return {
    passed: final,
    rejected: rejected.map(({ q, score }) => ({ question: q.question || q.text, score })),
    qualityReport: {
      minPassScore: minScore,
      generated: questions.length,
      passedStrict: passed.length,
      rejected: rejected.length,
      served: final.length,
      target: targetCount,
      strictNoFiller,
      qualityShortfall: strictNoFiller && final.length < targetCount,
      avgAggregate:
        scores.length
          ? Math.round((scores.reduce((s, x) => s + (x?.aggregate || 0), 0) / scores.length) * 10) / 10
          : 0,
    },
  };
}

export { MIN_PASS_SCORE, BATCH_SIZE };
