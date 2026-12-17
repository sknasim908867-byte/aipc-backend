/** Quick scheduled push smoke test — ~15s total. Run on server after deploy. */
import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import ScheduledPush from '../models/ScheduledPush.js';
import {
    createScheduledPushItems,
    processDueScheduledPushes,
} from '../services/scheduledPushService.js';
import { collectFcmTokensFromLeanUser } from '../services/pushNotification.js';

await mongoose.connect(process.env.MONGO_URI);

const u = await User.findOne({
    $or: [
        { fcmToken: { $exists: true, $nin: [null, ''] } },
        { fcmTokens: { $exists: true, $ne: {} } },
    ],
})
    .select('+fcmToken +fcmTokens name')
    .lean();

if (!u) {
    console.error('No FCM user');
    process.exit(1);
}

const userId = String(u._id);
const tokens = collectFcmTokensFromLeanUser(u);
console.log(`Target: ${u.name}, tokens=${tokens.length}`);

const dueAt = new Date(Date.now() + 8_000);
const created = await createScheduledPushItems(
    [
        {
            audience: 'single',
            targetUserId: userId,
            scheduledAt: dueAt.toISOString(),
            label: 'Quick schedule smoke',
            title: 'Scheduled push smoke test',
            body: `Auto-sent at ${dueAt.toISOString()}`,
            type: 'system',
        },
    ],
    { email: 'smoke@aipc' },
);

const id = created.items[0]._id;
console.log('Scheduled id=', id, 'at', dueAt.toISOString());

console.log('Waiting 10s…');
await new Promise((r) => setTimeout(r, 10_000));

const run = await processDueScheduledPushes();
console.log('Dispatch:', run);

const row = await ScheduledPush.findById(id).lean();
console.log('Status:', row.status, row.result?.message || row.result?.error);

await mongoose.disconnect();
process.exit(row.status === 'sent' ? 0 : 1);
