/**
 * Smoke: room push fan-out must not target the actor (host/joiner).
 * node scripts/test-push-actor-exclusion.mjs
 */
import {
    userDocMatchesExcludeSet,
    filterUsersExcludingActors,
} from '../utils/pushActorExclusion.js';

const exclude = new Set(['user-a', '507f1f77bcf86cd799439011']);
const mockUser = { _id: '507f1f77bcf86cd799439011', userId: 'user-a' };
const other = { _id: '507f1f77bcf86cd799439012', userId: 'user-b' };

if (!userDocMatchesExcludeSet(mockUser, exclude)) {
    console.error('FAIL: actor should match exclude set');
    process.exit(1);
}
if (userDocMatchesExcludeSet(other, exclude)) {
    console.error('FAIL: other user should not match exclude');
    process.exit(1);
}

const filtered = filterUsersExcludingActors([mockUser, other], exclude);
if (filtered.length !== 1 || String(filtered[0].userId) !== 'user-b') {
    console.error('FAIL: filterUsersExcludingActors', filtered);
    process.exit(1);
}

console.log('✅ push actor exclusion checks PASS');
process.exit(0);
