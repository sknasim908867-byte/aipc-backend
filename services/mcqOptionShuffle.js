/**
 * Fisher–Yates shuffle for MCQ options — breaks LLM positional (Option A) bias at persist time.
 */

/** @template T @param {T[]} array @returns {T[]} */
export function fisherYatesShuffle(array) {
  if (!Array.isArray(array) || array.length < 2) return Array.isArray(array) ? [...array] : [];
  const out = [...array];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Shuffle option texts while preserving which one is correct.
 * @param {string[]} optionTexts
 * @param {number} correctIdx 0-based index into optionTexts before shuffle
 * @param {() => string} makeOptId
 */
export function buildShuffledMcqOptions(optionTexts, correctIdx, makeOptId) {
  const tagged = optionTexts.map((text, idx) => ({
    text,
    isCorrect: idx === correctIdx,
  }));
  return fisherYatesShuffle(tagged).map((item) => ({
    id: makeOptId(),
    text: item.text,
    isCorrect: item.isCorrect,
  }));
}
