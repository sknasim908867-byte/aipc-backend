/**
 * Smoke test: notification deep link helpers resolve to valid app routes.
 * Run: node scripts/test-notification-deep-links.mjs
 */
import {
    ROUTES,
    userProfileRoute,
    postRoute,
    challengeShareRoute,
    pkBattleRoute,
    yoloRoomRoute,
    classroomRoute,
} from "../utils/notificationDeepLinks.js";

const cases = [
    ["userProfile", userProfileRoute("507f1f77bcf86cd799439011"), "/user/507f1f77bcf86cd799439011"],
    ["post", postRoute("abc123"), "/post/abc123"],
    ["challenge", challengeShareRoute("tok_xyz"), "/challenge/c/tok_xyz"],
    ["pk", pkBattleRoute("room1"), "/pk-battle/room1"],
    ["yolo", yoloRoomRoute("room2"), "/yolo-room/room2"],
    ["classroom", classroomRoute("room3"), "/classroom/room3"],
    ["wallet", ROUTES.wallet, "/(tabs)/wallet"],
    ["mocks", ROUTES.mocks, "/mock-test"],
];

let failed = 0;
for (const [name, got, want] of cases) {
    if (got !== want) {
        console.error(`FAIL ${name}: got ${got} want ${want}`);
        failed++;
    } else {
        console.log(`OK ${name}: ${got}`);
    }
}

process.exit(failed ? 1 : 0);
