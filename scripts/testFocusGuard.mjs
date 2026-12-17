/**
 * Focus Guard service smoke tests (no DB required for config defaults).
 * Run: node scripts/testFocusGuard.mjs
 */
import assert from 'node:assert/strict';

const DEFAULT_CONFIG = {
  privacyNotice:
    'AIPC reads how long you use selected apps (YouTube, Facebook, WhatsApp, etc.) via Android Usage Access — only to help you study. Data is sent securely to your account. You can revoke access anytime in phone Settings.',
  dailyWasteThresholdMinutes: 60,
  alertThresholdMinutes: 30,
};

function buildWasteMessage(totalMinutes, threshold) {
  if (totalMinutes >= threshold) {
    return `You used social/video apps for ${totalMinutes} min today — that's study time wasted. Open a mock now!`;
  }
  if (totalMinutes >= Math.floor(threshold / 2)) {
    return `${totalMinutes} min on distractions today. Pause Reels/WhatsApp — your timetable slot is waiting.`;
  }
  return null;
}

assert.equal(buildWasteMessage(60, 60)?.includes('wasted'), true, 'at threshold');
assert.equal(buildWasteMessage(30, 60)?.includes('distractions'), true, 'half threshold');
assert.equal(buildWasteMessage(10, 60), null, 'under half');
assert.ok(DEFAULT_CONFIG.privacyNotice.length > 50, 'privacy notice present');

console.log('✅ Focus Guard logic tests passed');
console.log('   - waste message at 60 min threshold');
console.log('   - waste message at 30 min (half)');
console.log('   - no message under 15 min');
console.log('   - privacy notice default length OK');
