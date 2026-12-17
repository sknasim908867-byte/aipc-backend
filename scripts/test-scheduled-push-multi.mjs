import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import ScheduledPush from '../models/ScheduledPush.js';
import {
    createScheduledPushItems,
    processDueScheduledPushes,
} from '../services/scheduledPushService.js';

await mongoose.connect(process.env.MONGO_URI);

const u = await User.findOne({
    fcmToken: { $exists: true, $nin: [null, ''] },
}).select('_id name').lean();

if (!u) {
    console.error('No user');
    process.exit(1);
}

const uid = String(u._id);
const t1 = new Date(Date.now() + 5_000);
const t2 = new Date(Date.now() + 12_000);

const c = await createScheduledPushItems(
    [
        {
            audience: 'single',
            targetUserId: uid,
            scheduledAt: t1.toISOString(),
            label: 'Multi #1',
            title: 'Multi schedule 1',
            body: 'First timed push',
            type: 'system',
        },
        {
            audience: 'single',
            targetUserId: uid,
            scheduledAt: t2.toISOString(),
            label: 'Multi #2',
            title: 'Multi schedule 2',
            body: 'Second timed push',
            type: 'admin_promo',
            actionLabel: 'Open',
            route: '/wallet',
        },
    ],
    { email: 'multi@test' },
);

console.log('Created', c.count, 'for', u.name);
await new Promise((r) => setTimeout(r, 7_000));
console.log('Pass1', await processDueScheduledPushes());
await new Promise((r) => setTimeout(r, 8_000));
console.log('Pass2', await processDueScheduledPushes());

const rows = await ScheduledPush.find({ label: /^Multi/ }).sort({ scheduledAt: 1 }).lean();
for (const r of rows) {
    console.log(r.label, '→', r.status, r.result?.message || r.result?.error || '');
}

await mongoose.disconnect();
const ok = rows.every((r) => r.status === 'sent');
process.exit(ok ? 0 : 1);
