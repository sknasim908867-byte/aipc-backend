/**
 * Wealth XP curve — shared utility (self-contained copy for aipc-backend).
 * Level 1 requires 0 XP. For N ≥ 2, minimum total XP to display as level N is
 * Math.floor(1000 * 1.5^(N-1)).
 */

export function xpThresholdForWealthLevel(n) {
  if (n <= 1) return 0;
  return Math.floor(1000 * Math.pow(1.5, n - 1));
}

/** Total XP → displayed wealth level (1+). */
export function wealthLevelFromXp(xpTotal) {
  const x = Math.max(0, Math.floor(Number(xpTotal) || 0));
  let level = 1;
  for (let guard = 0; guard < 10_000; guard++) {
    const need = xpThresholdForWealthLevel(level + 1);
    if (x < need) break;
    level++;
  }
  return level;
}
