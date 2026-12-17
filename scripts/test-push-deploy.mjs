import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import admin from '../config/firebase.js';
import { sendPushNotification, collectFcmTokensFromLeanUser } from '../services/pushNotification.js';

await mongoose.connect(process.env.MONGO_URI);

const users = await User.find({
  $or: [
    { fcmToken: { $exists: true, $nin: [null, ''] } },
    { fcmTokens: { $exists: true, $ne: {} } },
  ],
})
  .select('+fcmToken +fcmTokens name notificationPrefs')
  .limit(5)
  .lean();

console.log('Firebase initialized:', admin.apps.length > 0);
console.log('Users with tokens (sample):', users.length);

for (const u of users) {
  const tokens = collectFcmTokensFromLeanUser(u);
  console.log(`- ${u.name}: ${tokens.length} device(s), tail=${tokens[0]?.slice(-12) ?? 'n/a'}`);
}

const target = users[0];
const token = target ? collectFcmTokensFromLeanUser(target)[0] : null;

if (!token) {
  console.log('No FCM token found — mobile app must register token after login.');
  await mongoose.disconnect();
  process.exit(0);
}

await sendPushNotification(token, {
  title: 'AIPC Push Test',
  body: 'Deploy OK — follow/like/comment notifications should show on lock screen.',
  type: 'follow',
  channelId: 'aipc-messaging',
  senderId: 'test',
});

console.log(`Test push dispatched to ${target.name}`);
await mongoose.disconnect();
