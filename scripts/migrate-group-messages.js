import "dotenv/config";
import mongoose from "mongoose";
import GroupMessage from "../models/GroupMessage.js";
import StudyGroup from "../models/StudyGroup.js";

async function main() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI is required.");
  }

  await mongoose.connect(mongoUri);

  let migratedGroups = 0;
  let migratedMessages = 0;

  const cursor = StudyGroup.find({
    messages: { $exists: true, $ne: [] },
  })
    .select("_id messages")
    .cursor({ batchSize: 10 });

  try {
    for await (const group of cursor) {
      const legacyMessages = Array.isArray(group.messages) ? group.messages : [];
      if (!legacyMessages.length) continue;

      const ops = legacyMessages
        .filter((message) => message?._id && message?.text)
        .map((message) => ({
          updateOne: {
            filter: { _id: message._id },
            update: {
              $setOnInsert: {
                _id: message._id,
                groupId: group._id,
                sender: message.sender,
                text: message.text,
                createdAt: message.createdAt || new Date(),
                isPinned: !!message.isPinned,
                archiveStatus: "active",
              },
            },
            upsert: true,
          },
        }));

      if (!ops.length) continue;

      const result = await GroupMessage.bulkWrite(ops, { ordered: false });
      const upserted = Number(result.upsertedCount || 0);

      await StudyGroup.updateOne(
        { _id: group._id },
        { $set: { messages: [] } }
      );

      migratedGroups += 1;
      migratedMessages += upserted;
      console.log(`[migrate-group-messages] Group ${group._id}: ${upserted}/${ops.length} messages migrated, embedded array cleared.`);
    }
  } finally {
    await cursor.close().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  }

  console.log(`[migrate-group-messages] Done. Groups=${migratedGroups}, newMessages=${migratedMessages}`);
}

main().catch((err) => {
  console.error("[migrate-group-messages] Failed:", err?.message || err);
  process.exit(1);
});
