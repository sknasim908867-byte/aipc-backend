/**
 * Test admin scheduled push — creates 2 pushes ~90s and ~150s from now, then runs dispatcher once.
 * Usage on server: node scripts/test-scheduled-push.mjs
 * Optional: node scripts/test-scheduled-push.mjs <userId>
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import ScheduledPush from '../models/ScheduledPush.js';
import {
    createScheduledPushItems,
    processDueScheduledPushes,
    listScheduledPushes,
} from '../services/scheduledPushService.js';
import { collectFcmTokensFromLeanUser } from '../services/pushNotification.js';

await mongoose.connect(process.env.MONGO_URI);

const argUserId = process.argv[2];
let targetUserId = argUserId;

if (!targetUserId) {
    const u = await User.findOne({
        $or: [
            { fcmToken: { $exists: true, $nin: [null, ''] } },
            { fcmTokens: { $exists: true, $ne: {} } },
        ],
    })
        .select('+fcmToken +fcmTokens name userId')
        .lean();
    if (u) {
        targetUserId = String(u._id);
        console.log(`Using user: ${u.name} (${targetUserId}), tokens=${collectFcmTokensFromLeanUser(u).length}`);
    }
}

if (!targetUserId) {
    console.error('No user with FCM token found. Pass MongoDB user id as argv[2].');
    await mongoose.disconnect();
    process.exit(1);
}

const t1 = new Date(Date.now() + 90_000);
const t2 = new Date(Date.now() + 150_000);

const result = await createScheduledPushItems(
    [
        {
            audience: 'single',
            targetUserId,
            scheduledAt: t1.toISOString(),
            label: 'Scheduled test #1',
            title: 'AIPC Scheduled Push #1',
            body: 'Auto-sent from admin schedule queue (test 1).',
            type: 'admin_promo',
            actionLabel: 'Open',
            route: '/notifications',
        },
        {
            audience: 'single',
            targetUserId,
            scheduledAt: t2.toISOString(),
            label: 'Scheduled test #2',
            title: 'AIPC Scheduled Push #2',
            body: 'Auto-sent from admin schedule queue (test 2).',
            type: 'system',
        },
    ],
    { email: 'test-script@aipc' },
);

console.log('Created:', result.count, 'scheduled push(es)');
for (const row of result.items || []) {
    console.log(`  - ${row._id} at ${row.scheduledAt.toISOString()} status=${row.status}`);
}

console.log('\nWaiting 95s for first push to become due…');
await new Promise((r) => setTimeout(r, 95_000));

let dispatch = await processDueScheduledPushes();
console.log('Dispatch pass 1:', dispatch);

const pending = await listScheduledPushes({ status: 'pending' });
console.log('Pending after pass 1:', pending.length);

console.log('\nWaiting 65s for second push…');
await new Promise((r) => setTimeout(r, 65_000));

dispatch = await processDueScheduledPushes();
console.log('Dispatch pass 2:', dispatch);

const all = await ScheduledPush.find({ label: /^Scheduled test/ })
    .sort({ scheduledAt: 1 })
    .lean();
console.log('\nFinal status:');
for (const row of all) {
    console.log(`  ${row.label}: ${row.status} — ${row.result?.message || row.result?.error || ''}`);
}

await mongoose.disconnect();
console.log('\nDone.');
