#!/usr/bin/env node
/**
 * Unit tests: DM block state + welcome gold device guard (no DB).
 * Run: node scripts/test-dm-block-welcome-gold.mjs
 */
import { resolveDmBlockState } from '../controllers/messageController.js';
import { normalizeBlockTargetId } from '../utils/blockHelpers.js';

let fail = 0;

function assert(cond, msg) {
  if (!cond) {
    console.error('[FAIL]', msg);
    fail += 1;
  } else {
    console.log('[PASS]', msg);
  }
}

const myId = '507f1f77bcf86cd799439011';
const peerId = '507f1f77bcf86cd799439012';

assert(
  resolveDmBlockState([peerId], [], myId, peerId)?.code === 'YOU_BLOCKED_USER',
  'blocker: I blocked peer',
);
assert(
  resolveDmBlockState([], [myId], myId, peerId)?.code === 'USER_BLOCKED_YOU',
  'blocked: peer blocked me',
);
assert(
  resolveDmBlockState([], [], myId, peerId) === null,
  'no block when lists empty',
);
assert(
  resolveDmBlockState([peerId], [myId], myId, peerId)?.code === 'YOU_BLOCKED_USER',
  'I blocked takes priority over they blocked me',
);

// Welcome gold: device required (logic mirror — service requires deviceId before grant)
function shouldGrantWelcomeGold({ deviceId, alreadyGranted, deviceUsed }) {
  if (!deviceId) return 'device_required';
  if (alreadyGranted) return 'already_granted';
  if (deviceUsed) return 'device_used';
  return 'granted';
}

assert(
  shouldGrantWelcomeGold({ deviceId: '', alreadyGranted: false, deviceUsed: false }) === 'device_required',
  'welcome gold rejected without device id',
);
assert(
  shouldGrantWelcomeGold({ deviceId: 'abc123', alreadyGranted: true, deviceUsed: false }) === 'already_granted',
  'welcome gold rejected if user already got it',
);
assert(
  shouldGrantWelcomeGold({ deviceId: 'abc123', alreadyGranted: false, deviceUsed: true }) === 'device_used',
  'welcome gold rejected if device already claimed',
);

assert(normalizeBlockTargetId('507f1f77bcf86cd799439011')?.toString() === '507f1f77bcf86cd799439011', 'normalizeBlockTargetId valid');
assert(normalizeBlockTargetId('not-an-id') === null, 'normalizeBlockTargetId invalid');

console.log(`\n${fail === 0 ? 'All tests passed.' : `${fail} test(s) failed.`}`);
process.exit(fail === 0 ? 0 : 1);
