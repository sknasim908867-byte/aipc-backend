/**
 * ============================================================
 * 🎙️ DISCORD OAUTH2 CONTROLLER (HD Audio Engine Linker)
 * ============================================================
 * Purpose : Link a Discord account to an existing AIPC user
 *           (Google Auth primary — Discord is audio-only).
 * Flow    :
 *   1. GET /api/v1/discord/login   → redirect to Discord OAuth
 *   2. GET /api/v1/discord/callback → exchange code, save discordId,
 *                                     redirect back to /classroom
 * ============================================================
 */

import jwt from "jsonwebtoken";
import User from "../models/userModel.js";

const {
    DISCORD_CLIENT_ID,
    DISCORD_CLIENT_SECRET,
    DISCORD_REDIRECT_URI,   // e.g. https://api.aipcportal.in/api/v1/discord/callback
    FRONTEND_URL,           // e.g. https://aipcportal.in
    JWT_SECRET,
} = process.env;

const DISCORD_AUTH_BASE = "https://discord.com/api/oauth2/authorize";
const DISCORD_TOKEN_URL = "https://discord.com/api/oauth2/token";
const DISCORD_USER_URL  = "https://discord.com/api/users/@me";

// ── Helper: extract JWT from Authorization header or cookie ────────────────
function extractToken(req) {
    if (req.headers.authorization?.startsWith("Bearer ")) {
        return req.headers.authorization.split(" ")[1];
    }
    // Some frontends pass it as ?token= query param during OAuth redirects
    if (req.query.state) {
        try {
            const parsed = JSON.parse(Buffer.from(req.query.state, "base64url").toString());
            return parsed.token || null;
        } catch (_) {}
    }
    return null;
}

// ── Helper: verify JWT and return userId ───────────────────────────────────
function getUserIdFromToken(token) {
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        return decoded.id || decoded.userId || decoded._id || null;
    } catch (_) {
        return null;
    }
}

// ============================================================
// GET /api/v1/discord/login
// Redirect the logged-in user to Discord's OAuth2 consent page.
// The user's JWT is encoded into `state` so the callback can
// identify who to link — no session middleware needed.
// ============================================================
export const discordLogin = (req, res) => {
    // Token must arrive via ?token= query param from the frontend link button
    const token = req.query.token;
    if (!token) {
        return res.status(401).json({ success: false, message: "Authentication token required. Please log in first." });
    }

    const userId = getUserIdFromToken(token);
    if (!userId) {
        return res.status(401).json({ success: false, message: "Invalid or expired session. Please log in again." });
    }

    // Encode the JWT as base64url state param so the callback can retrieve it
    const state = Buffer.from(JSON.stringify({ token })).toString("base64url");

    const params = new URLSearchParams({
        client_id:     DISCORD_CLIENT_ID,
        redirect_uri:  DISCORD_REDIRECT_URI,
        response_type: "code",
        scope:         "identify",
        state,
        prompt:        "consent",
    });

    return res.redirect(`${DISCORD_AUTH_BASE}?${params.toString()}`);
};

// ============================================================
// GET /api/v1/discord/callback
// Discord redirects here after user approves.
// Exchange code → access_token → fetch Discord user → save discordId.
// ============================================================
export const discordCallback = async (req, res) => {
    const FRONTEND_CLASSROOM = `${FRONTEND_URL || "https://aipcportal.in"}/classroom`;

    console.log(`\n🚨 [discordCallback] ══════ DISCORD CALLBACK HIT ══════`);
    console.log(`🚨 Timestamp  : ${new Date().toISOString()}`);
    console.log(`🚨 Query      :`, JSON.stringify(req.query));
    console.log(`🚨 FRONTEND_URL env : "${FRONTEND_URL}"`);
    console.log(`🚨 Redirecting to classroom base: "${FRONTEND_CLASSROOM}"`);

    const { code, state, error } = req.query;

    // User denied the OAuth consent screen
    if (error) {
        return res.redirect(`${FRONTEND_CLASSROOM}?discord=denied`);
    }

    if (!code || !state) {
        return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=missing_params`);
    }

    // 1. Recover the user's JWT from state
    let token;
    try {
        const parsed = JSON.parse(Buffer.from(state, "base64url").toString());
        token = parsed.token;
    } catch (_) {
        return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=bad_state`);
    }

    const userId = getUserIdFromToken(token);
    console.log(`🚨 [discordCallback] userId from JWT state: "${userId}"`);
    if (!userId) {
        console.error(`🛑 [discordCallback] FAILED to extract userId from token — JWT expired or malformed!`);
        console.error(`   Raw token (first 40 chars): "${token?.slice(0, 40)}…"`);
        return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=expired_session`);
    }

    try {
        // 2. Exchange authorization code for Discord access token
        const tokenRes = await fetch(DISCORD_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id:     DISCORD_CLIENT_ID,
                client_secret: DISCORD_CLIENT_SECRET,
                grant_type:    "authorization_code",
                code,
                redirect_uri:  DISCORD_REDIRECT_URI,
            }),
        });

        if (!tokenRes.ok) {
            console.error("[Discord] Token exchange failed:", await tokenRes.text());
            return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=token_exchange`);
        }

        const tokenData = await tokenRes.json();
        const accessToken = tokenData.access_token;

        // 3. Fetch Discord user identity
        const userRes = await fetch(DISCORD_USER_URL, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });

        if (!userRes.ok) {
            console.error("[Discord] User fetch failed:", await userRes.text());
            return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=user_fetch`);
        }

        const discordUser = await userRes.json();
        const discordId   = discordUser.id;

        if (!discordId) {
            return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=no_discord_id`);
        }

        // 4. Persist discordId on the AIPC user document
        console.log(`\n🚨🚨🚨 [discordCallback] ─── PRE-SAVE CHECK ───────────────────────────`);
        console.log(`🚨 userId extracted from JWT  : "${userId}"`);
        console.log(`🚨 discordId from Discord API : "${discordId}"`);
        console.log(`🚨 discordUser object          :`, JSON.stringify(discordUser, null, 2));
        console.log(`🚨 About to call User.findByIdAndUpdate…`);

        const userBeforeSave = await User.findById(userId).select("_id email discordId");
        console.log(`\n🔴 [discordCallback] DB USER BEFORE SAVE:`);
        console.log(`   _id       : ${userBeforeSave?._id}`);
        console.log(`   email     : ${userBeforeSave?.email}`);
        console.log(`   discordId : "${userBeforeSave?.discordId}" (should be null/undefined if not yet linked)`);

        if (!userBeforeSave) {
            console.error(`🛑🛑🛑 [discordCallback] CRITICAL: User.findById("${userId}") returned NULL — userId is wrong or user deleted!`);
            return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=user_not_found`);
        }

        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { discordId },
            { new: true }
        ).select("_id email discordId");

        console.log(`\n🟢 [discordCallback] DB USER AFTER SAVE:`);
        console.log(`   _id       : ${updatedUser?._id}`);
        console.log(`   email     : ${updatedUser?.email}`);
        console.log(`   discordId : "${updatedUser?.discordId}" (should be "${discordId}")`);

        if (!updatedUser?.discordId || updatedUser.discordId !== discordId) {
            console.error(`🛑🛑🛑 [discordCallback] CRITICAL: discordId DID NOT SAVE CORRECTLY to MongoDB!`);
            console.error(`   Expected: "${discordId}", Got: "${updatedUser?.discordId}"`);
        } else {
            console.log(`\n✅✅✅ [discordCallback] discordId "${discordId}" CONFIRMED saved in MongoDB for user ${userId}`);
        }
        console.log(`🚨─────────────────────────────────────────────────────────────────────\n`);

        console.log(`[Discord] Linked Discord ${discordId} → AIPC user ${userId}`);

        // 5. Redirect back to classroom with success signal
        console.log(`🟢 [discordCallback] Redirecting to: ${FRONTEND_CLASSROOM}?discord=linked`);
        return res.redirect(`${FRONTEND_CLASSROOM}?discord=linked`);

    } catch (err) {
        console.error("[Discord] Callback error:", err);
        return res.redirect(`${FRONTEND_CLASSROOM}?discord=error&reason=server`);
    }
};

// ============================================================
// GET /api/v1/discord/status  (protected — used by frontend)
// Returns { linked: true/false, discordId }
// ============================================================
export const discordStatus = async (req, res) => {
    try {
        const user = await User.findById(req.user._id).select("discordId");
        return res.json({
            success:   true,
            linked:    !!user?.discordId,
            discordId: user?.discordId || null,
        });
    } catch (err) {
        console.error("[Discord] Status error:", err);
        return res.status(500).json({ success: false, message: "Server error" });
    }
};
