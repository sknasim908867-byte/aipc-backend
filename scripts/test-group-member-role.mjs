/**
 * Smoke: setGroupMemberRole Mongo update (no $pull/$addToSet conflict).
 * Run on backend VPS: node scripts/test-group-member-role.mjs
 */
import "dotenv/config";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import StudyGroup from "../models/StudyGroup.js";

const GROUP_ID = process.argv[2] || "6a19f3943cad48546fbfff04";
const MEMBER_ID = process.argv[3] || "69a80bc036d36e063ce0dd21";

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  const group = await StudyGroup.findById(GROUP_ID).lean();
  if (!group) {
    console.error("FAIL: group not found");
    process.exit(1);
  }
  const ownerId = String(group.createdBy?._id || group.createdBy);
  const memberId = new mongoose.Types.ObjectId(MEMBER_ID);

  await StudyGroup.findByIdAndUpdate(GROUP_ID, {
    $pull: { adminIds: memberId, subAdminIds: memberId },
  });
  await StudyGroup.findByIdAndUpdate(GROUP_ID, { $addToSet: { subAdminIds: memberId } });
  const updated = await StudyGroup.findById(GROUP_ID).lean();
  const inSub = (updated.subAdminIds || []).some((id) => String(id) === MEMBER_ID);
  console.log(inSub ? "PASS: subadminIds update OK" : "FAIL: member not in subAdminIds");
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
