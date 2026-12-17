/**
 * Push delivery logic tests (follow scope + follower merge helpers).
 * Run: node scripts/test-push-delivery-logic.mjs
 */

import assert from 'node:assert/strict';
import { recipientAllowsActivity } from '../services/engagementPushService.js';

function runRecipientScopeTests() {
  const recipient = {
    notificationPrefs: { pushAll: true, follows: true, activityScope: 'following_only' },
    following: ['actor-other'],
  };

  assert.equal(
    recipientAllowsActivity(recipient, { type: 'follow' }, 'new-follower-id'),
    true,
    'follow push must bypass following_only (new follower not in following list yet)',
  );

  assert.equal(
    recipientAllowsActivity(recipient, { type: 'message' }, 'sender-id'),
    true,
    'message push must bypass following_only',
  );

  assert.equal(
    recipientAllowsActivity(recipient, { type: 'friend_activity' }, 'actor-other'),
    true,
    'friend_activity allowed when recipient follows actor',
  );

  assert.equal(
    recipientAllowsActivity(recipient, { type: 'friend_activity' }, 'stranger-id'),
    false,
    'friend_activity blocked when following_only and actor not followed',
  );

  assert.equal(
    recipientAllowsActivity(
      { notificationPrefs: { pushAll: false, follows: true }, following: [] },
      { type: 'follow' },
      'x',
    ),
    false,
    'pushAll false blocks all pushes',
  );

  console.log('✅ recipientAllowsActivity tests passed');
}

runRecipientScopeTests();
