/**
 * Fisher-Yates in-place shuffle (returns new array — never mutates input).
 */
export function shuffleArray(array) {
  if (!array || !Array.isArray(array)) return [];
  const out = [...array];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export default shuffleArray;
