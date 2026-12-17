/**
 * Canonical in-app routes for FCM / web push `link` + `route` fields.
 * Matches aipc-app expo-router paths (see aipc-app/lib/deepLinkNormalize.js).
 */

export function userProfileRoute(userId) {
    const id = userId != null ? String(userId).trim() : "";
    return id ? `/user/${encodeURIComponent(id)}` : "/(tabs)/notifications";
}

export function postRoute(postId) {
    const id = postId != null ? String(postId).trim() : "";
    return id ? `/post/${encodeURIComponent(id)}` : "/(tabs)/feed";
}

export function challengeShareRoute(shareToken) {
    const t = shareToken != null ? String(shareToken).trim() : "";
    return t ? `/challenge/c/${encodeURIComponent(t)}` : "/(tabs)/challenges";
}

export function resultShareRoute(shareToken) {
    const t = shareToken != null ? String(shareToken).trim() : "";
    return t ? `/result/share/${encodeURIComponent(t)}` : "/(tabs)/result-history";
}

export function studyJourneyShareRoute(shareToken) {
    const t = shareToken != null ? String(shareToken).trim() : "";
    return t ? `/study-journey/share/${encodeURIComponent(t)}` : "/study-journey";
}

export function pkBattleRoute(roomId) {
    const id = roomId != null ? String(roomId).trim() : "";
    return id ? `/pk-battle/${encodeURIComponent(id)}` : "/(tabs)/live-rooms";
}

export function yoloRoomRoute(roomId) {
    const id = roomId != null ? String(roomId).trim() : "";
    return id ? `/yolo-room/${encodeURIComponent(id)}` : "/(tabs)/live-rooms";
}

export function classroomRoute(roomId) {
    const id = roomId != null ? String(roomId).trim() : "";
    return id ? `/classroom/${encodeURIComponent(id)}` : "/(tabs)/classroom-lobby";
}

export const ROUTES = {
    notifications: "/(tabs)/notifications",
    feed: "/(tabs)/feed",
    wallet: "/(tabs)/wallet",
    mocks: "/mock-test",
    exams: "/(tabs)/exams",
    challenges: "/(tabs)/challenges",
    liveRooms: "/(tabs)/live-rooms",
    login: "/login",
    bank: "/(tabs)/bank",
    studyJourney: "/study-journey",
};
