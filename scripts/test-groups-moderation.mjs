#!/usr/bin/env node
/**
 * Smoke test for study group moderation routes (imports + policy helpers).
 * Run: node scripts/test-groups-moderation.mjs
 */
import mongoose from "mongoose";
import StudyGroup from "../models/StudyGroup.js";
import GroupMessage from "../models/GroupMessage.js";

const groupSchemaPaths = StudyGroup.schema.paths;
const msgEnum = GroupMessage.schema.path("messageType")?.enumValues || [];

const checks = [
  ["StudyGroup.settings", Boolean(groupSchemaPaths.settings)],
  ["memberSnapshots mutedUntil", Boolean(StudyGroup.schema.path("memberSnapshots")?.schema?.paths?.mutedUntil)],
  ["GroupMessage system type", msgEnum.includes("system")],
  ["GroupMessage systemData", Boolean(GroupMessage.schema.paths.systemData)],
];

let failed = 0;
for (const [label, ok] of checks) {
  console.log(`${ok ? "OK" : "FAIL"} ${label}`);
  if (!ok) failed += 1;
}

const { default: groupRoutes } = await import("../routes/groupRoutes.js");
const stack = groupRoutes.stack
  .filter((l) => l.route?.path)
  .map((l) => `${Object.keys(l.route.methods).join(",")} ${l.route.path}`);
const need = [
  "patch /:id/settings",
  "patch /:id/members/:memberId/mute",
  "post /:id/upload-photo",
  "delete /:id/messages/:messageId",
  "post /:id/create-exam",
];

const msgPaths = GroupMessage.schema.paths;
const msgChecks = [
  ["GroupMessage group_exam type", msgEnum.includes("group_exam")],
  ["GroupMessage examChallengeData", Boolean(msgPaths.examChallengeData)],
  ["GroupMessage isDeleted", Boolean(msgPaths.isDeleted)],
];
for (const [label, ok] of msgChecks) {
  console.log(`${ok ? "OK" : "FAIL"} ${label}`);
  if (!ok) failed += 1;
}
for (const n of need) {
  const hit = stack.some((s) => s.includes(n.replace(" ", " ")));
  const ok = stack.some((s) => {
    const [method, ...rest] = n.split(" ");
    const path = rest.join(" ");
    return s.startsWith(`${method} `) && s.includes(path);
  });
  console.log(`${ok ? "OK" : "FAIL"} route ${n}`);
  if (!ok) failed += 1;
}

console.log(failed ? `\n❌ ${failed} check(s) failed` : "\n✅ Groups moderation smoke OK");
process.exit(failed ? 1 : 0);
