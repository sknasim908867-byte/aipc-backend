/**
 * Production test: all push types + deep-link route validation.
 * Run: node scripts/test-push-all-types-production.mjs [--send]
 * Without --send: validates routes only.
 * With --send: sends [TEST] pushes to Sk Nasim (or PUSH_TEST_USER_ID env).
 */
import dotenv from "dotenv";
dotenv.config();

const SEND = process.argv.includes("--send");
const DELAY_MS = 3500;

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

/** Mirror app resolveNotificationDeepLink (subset for server-side validation). */
function mapWebPathToAppHref(pathWithQuery) {
    let pathname = pathWithQuery;
    let search = "";
    const qi = pathname.indexOf("?");
    if (qi >= 0) {
        search = pathname.slice(qi);
        pathname = pathname.slice(0, qi);
    }
    const p = pathname.startsWith("/") ? pathname : `/${pathname}`;
    if (p.startsWith("/(tabs)") || p.startsWith("/(auth)")) return `${p}${search}`;
    const parts = p.split("/").filter(Boolean);
    if (parts[0] === "user" && parts[1]) return `/user/${decodeURIComponent(parts[1])}${search}`;
    if (parts[0] === "post" && parts[1]) return `/post/${decodeURIComponent(parts[1])}${search}`;
    if (parts[0] === "mock-test") return `${p}${search}`;
    if (parts[0] === "pk-battle" && parts[1]) return `/pk-battle/${decodeURIComponent(parts[1])}${search}`;
    if (parts[0] === "yolo-room" && parts[1]) return `/yolo-room/${decodeURIComponent(parts[1])}${search}`;
    if (parts[0] === "classroom" && parts[1]) return `/classroom/${decodeURIComponent(parts[1])}${search}`;
    if (parts[0] === "challenge" && parts[1] === "c" && parts[2]) {
        return `/challenge/c/${decodeURIComponent(parts[2])}${search}`;
    }
    if (parts[0] === "study-journey") return `${p}${search}`;
    if (parts[0] === "ai-tutor") return `${p}${search}`;
    if (parts[0] === "kbc-exam") return `${p}${search}`;
    if (parts[0] === "messages") return `/(tabs)/messages${search}`;
    if (parts[0] === "wallet") return `/(tabs)/wallet${search}`;
    if (parts[0] === "challenges") return `/(tabs)/challenges${search}`;
    return `${p}${search}`;
}

function resolveRoute(raw) {
    if (raw == null) return null;
    const s = String(raw).trim();
    if (!s) return null;
    if (s.startsWith("/")) return mapWebPathToAppHref(s);
    return null;
}

/** Expected screen after tap (notificationActionHandler logic). */
function expectedScreen(type, data) {
    const t = String(type || "").toLowerCase();
    if (t === "message" || t === "message_request") {
        const sid = data.senderId ? String(data.senderId).trim() : "";
        return sid ? `/(tabs)/messages?userId=${encodeURIComponent(sid)}` : "/(tabs)/messages";
    }
    if (t === "follow") {
        const sid = data.senderId ? String(data.senderId).trim() : "";
        return sid ? `/user/${encodeURIComponent(sid)}` : resolveRoute(data.route ?? data.link);
    }
    if (t === "like" || t === "comment") {
        const pid = data.postId ? String(data.postId).trim() : "";
        return pid ? `/post/${pid}` : "/(tabs)/feed";
    }
    if (t === "new_post" || t === "exam_countdown" || t === "admin_promo") {
        const pid = data.postId ? String(data.postId).trim() : "";
        if (pid) return `/post/${pid}`;
        return resolveRoute(data.route ?? data.link ?? data.url);
    }
    if (t === "exam_daily_update") {
        return resolveRoute(data.route ?? data.link ?? data.url) || "/mock-test";
    }
    return resolveRoute(data.route ?? data.link ?? data.url);
}

async function main() {
    const mongoose = (await import("mongoose")).default;
    await mongoose.connect(process.env.MONGO_URI);

    const User = (await import("../models/userModel.js")).default;
    const { sendAIPCNotification } = await import("../services/retentionEngine.js");
    const {
        newFriendFollowPayload,
        directMessagePayload,
        messageRequestPayload,
        dailySilverCoinPayload,
        goldLootPromoPayload,
        pkBattleLivePayload,
        yoloLiveTalkPayload,
        classroomLivePayload,
        challengeCreatedPayload,
        postCreatedPayload,
    } = await import("../services/engagementPushService.js");
    const { ROUTES, pkBattleRoute, userProfileRoute, postRoute, challengeShareRoute } = await import(
        "../utils/notificationDeepLinks.js"
    );

    const targetId = process.env.PUSH_TEST_USER_ID?.trim();
    let target = targetId
        ? await User.findById(targetId).select("+fcmToken name").lean()
        : await User.findOne({ name: /sk nasim/i }).select("+fcmToken name").lean();

    if (!target?.fcmToken) {
        target = await User.findOne({
            fcmToken: { $exists: true, $nin: [null, ""] },
        })
            .select("+fcmToken name")
            .lean();
    }

    if (!target) {
        console.error("No test user with FCM token");
        process.exit(1);
    }

    const sender = await User.findOne({ _id: { $ne: target._id } })
        .select("name photoUrl _id")
        .lean();
    const post = await mongoose.connection.db
        .collection("posts")
        .findOne({}, { sort: { createdAt: -1 }, projection: { _id: 1 } });
    const challenge = await mongoose.connection.db
        .collection("challenges")
        .findOne({ shareToken: { $exists: true, $ne: "" } }, { projection: { _id: 1, title: 1, shareToken: 1 } });
    const pkRoom = await mongoose.connection.db
        .collection("yologroups")
        .findOne({ status: "live" }, { projection: { _id: 1, roomId: 1 } })
        .catch(() => null);

    const postId = post?._id ? String(post._id) : "507f1f77bcf86cd799439011";
    const shareToken = challenge?.shareToken || "testtoken";
    const roomId = pkRoom?.roomId || pkRoom?._id?.toString() || "testroom";
    const senderId = sender?._id ? String(sender._id) : String(target._id);

    const cases = [
        {
            label: "Follow",
            payload: newFriendFollowPayload({ _id: senderId, name: sender?.name || "Test Friend", photoUrl: "" }),
            expectIncludes: "/user/",
        },
        {
            label: "Direct message",
            payload: directMessagePayload(
                { _id: senderId, name: sender?.name || "Test Friend", photoUrl: "" },
                "TEST: tap should open chat",
            ),
            expectIncludes: "/messages",
        },
        {
            label: "Message request",
            payload: messageRequestPayload(
                { _id: senderId, name: sender?.name || "Stranger", photoUrl: "" },
                "TEST: message request",
            ),
            expectIncludes: "/messages",
        },
        {
            label: "Like on post",
            payload: {
                title: "[TEST] Like",
                body: "Tap → post screen",
                type: "like",
                route: postRoute(postId),
                link: postRoute(postId),
                postId,
                senderId,
            },
            expectIncludes: "/post/",
        },
        {
            label: "Comment",
            payload: {
                title: "[TEST] Comment",
                body: "Tap → post screen",
                type: "comment",
                route: postRoute(postId),
                link: postRoute(postId),
                postId,
                senderId,
            },
            expectIncludes: "/post/",
        },
        {
            label: "New post",
            payload: postCreatedPayload(
                { _id: senderId, name: sender?.name || "Friend", photoUrl: "" },
                { _id: postId, text: "Test post" },
            ),
            expectIncludes: "/post/",
        },
        {
            label: "Exam daily update → mock",
            payload: {
                title: "[TEST] Exam update",
                body: "Tap → mock test",
                type: "exam_daily_update",
                route: "/mock-test",
                link: "/mock-test",
            },
            expectIncludes: "/mock-test",
        },
        {
            label: "Exam daily update → study journey",
            payload: {
                title: "[TEST] Study Journey",
                body: "Tap → study journey",
                type: "exam_daily_update",
                route: "/study-journey",
                link: "/study-journey",
            },
            expectIncludes: "/study-journey",
        },
        {
            label: "Exam daily update → AI tutor",
            payload: {
                title: "[TEST] AI Tutor",
                body: "Tap → AI tutor",
                type: "exam_daily_update",
                route: "/ai-tutor",
                link: "/ai-tutor",
            },
            expectIncludes: "/ai-tutor",
        },
        {
            label: "Exam daily update → challenges",
            payload: {
                title: "[TEST] Challenges",
                body: "Tap → challenges tab",
                type: "exam_daily_update",
                route: "/(tabs)/challenges",
                link: "/(tabs)/challenges",
            },
            expectIncludes: "/challenges",
        },
        {
            label: "Exam daily update → KBC",
            payload: {
                title: "[TEST] KBC",
                body: "Tap → KBC exam",
                type: "exam_daily_update",
                route: "/kbc-exam",
                link: "/kbc-exam",
            },
            expectIncludes: "/kbc-exam",
        },
        {
            label: "Daily silver → wallet",
            payload: dailySilverCoinPayload("Test"),
            expectIncludes: "/wallet",
        },
        {
            label: "Gold loot promo",
            payload: goldLootPromoPayload(),
            expectIncludes: null,
        },
        {
            label: "PK battle live",
            payload: pkBattleLivePayload({
                hostName: "Test Host",
                hostAvatar: "",
                roomId,
                hostUserId: senderId,
            }),
            expectIncludes: "/pk-battle/",
        },
        {
            label: "YOLO live",
            payload: yoloLiveTalkPayload({
                hostName: "Test Host",
                hostAvatar: "",
                roomId,
                hostUserId: senderId,
            }),
            expectIncludes: "/yolo-room/",
        },
        {
            label: "Classroom live",
            payload: classroomLivePayload({
                hostName: "Test Host",
                hostAvatar: "",
                roomId,
                hostUserId: senderId,
            }),
            expectIncludes: "/classroom/",
        },
        {
            label: "Challenge created",
            payload: challengeCreatedPayload(
                { _id: senderId, name: sender?.name || "Friend", photoUrl: "" },
                { _id: "x", title: "Test Challenge", shareToken },
            ),
            expectIncludes: "/challenge/c/",
        },
        {
            label: "Exam countdown",
            payload: {
                title: "[TEST] Exam countdown",
                body: "Tap → exams",
                type: "exam_countdown",
                route: ROUTES.exams,
                link: ROUTES.exams,
            },
            expectIncludes: "/exams",
        },
    ];

    console.log("=== PUSH DEEP-LINK TEST ===");
    console.log("Target user:", target.name, String(target._id));
    console.log("Mode:", SEND ? "SEND + validate" : "validate only");
    console.log("");

    let passed = 0;
    let failed = 0;

    for (const c of cases) {
        const p = c.payload;
        const data = {
            type: p.type,
            route: p.route,
            link: p.link,
            url: p.link,
            senderId: p.senderId,
            postId: p.postId,
            ...(p.data || {}),
        };
        const screen = expectedScreen(p.type, data);
        const routeRaw = p.route || p.link;
        const resolved = resolveRoute(routeRaw);

        let ok = Boolean(screen);
        if (c.expectIncludes && screen) {
            ok = screen.includes(c.expectIncludes);
        }

        if (ok) {
            passed += 1;
            console.log("PASS:", c.label, "→", screen);
        } else {
            failed += 1;
            console.log("FAIL:", c.label, "route=", routeRaw, "screen=", screen, "expected*", c.expectIncludes);
        }

        if (SEND) {
            const title = String(p.title || "[TEST]").startsWith("[TEST]")
                ? p.title
                : `[TEST] ${p.title}`;
            const sent = await sendAIPCNotification(target._id, title, p.body, {
                ...p,
                title,
            });
            console.log("  → push sent:", sent ? "yes" : "no");
            await sleep(DELAY_MS);
        }
    }

    console.log("\n=== SUMMARY ===");
    console.log(`Route validation: ${passed}/${cases.length} passed, ${failed} failed`);
    if (SEND) {
        console.log(`Sent ${cases.length} test pushes to ${target.name}`);
        console.log("Tap each notification on phone — verify correct screen opens.");
    } else {
        console.log("Run with --send to deliver test pushes to production device.");
    }

    await mongoose.disconnect();
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
