import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import User from "../models/userModel.js"; // ✅ FIXED: Correct file path
import AuditLog from "../models/AuditLog.js";
import { loginLimiter, getClientIp, isSafeEmail } from "../utils/security.js";
import dotenv from "dotenv";
import crypto from "crypto";
import { applyNewUserFollowsOfficialAccount } from "../services/officialAutoFollow.js";

dotenv.config();

// ─── REDIRECT URI DEBUG ─────────────────────────────────────────────────────
// GOOGLE_CALLBACK_URL is the redirect URI sent to Google for the Passport web
// OAuth flow. It must be listed under "Authorised redirect URIs" for the Web
// client ID in Google Cloud Console. Log it here so the developer can confirm
// the exact value being used and whitelist it if needed.
console.log("🚨 EXACT REDIRECT URI TO WHITELIST (Passport/Web OAuth):", process.env.GOOGLE_CALLBACK_URL);
// ────────────────────────────────────────────────────────────────────────────

passport.use(
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_MAIN_CLIENT_ID || process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      callbackURL: process.env.GOOGLE_CALLBACK_URL,
      passReqToCallback: true, // 🔑 Essential for IP checks
      proxy: true // Trust Nginx Proxy
    },
    async (req, accessToken, refreshToken, profile, done) => {
      const startTime = Date.now();
      const ip = getClientIp(req);
      const userAgent = req.headers['user-agent'] || "Unknown";

      // --- [LAYER 1] DDoS & Brute Force Protection ---
      // Uses TokenBucket algorithm from utils/security.js
      if (!loginLimiter.check(ip)) {
        console.warn(`🔥 Blocked High Velocity IP: ${ip}`);
        return done(null, false, { message: "Server busy. Try again later." });
      }

      try {
        const emailObj = profile.emails?.[0];
        if (!emailObj) return done(null, false, { message: "Email access required." });

        // --- [LAYER 2] Identity Verification ---
        // 1. Check Google Verification
        if (!profile._json.email_verified) {
            AuditLog.create({ 
                action: 'LOGIN_BLOCK', 
                status: 'BLOCKED', 
                ip, 
                reason: 'Unverified Google Email',
                meta: { email: emailObj.value }
            }).catch(() => {});
            
            return done(null, false, { message: "Your Google email is not verified." });
        }

        // 2. Check Disposable Domains
        const emailSafety = await isSafeEmail(emailObj.value);
        if (!emailSafety) {
            AuditLog.create({ 
                action: 'LOGIN_BLOCK', 
                status: 'BLOCKED', 
                ip, 
                reason: 'Disposable Email',
                meta: { email: emailObj.value }
            }).catch(() => {});

            return done(null, false, { message: "Temporary emails restricted." });
        }

        // --- [LAYER 3] Atomic Database Operations ---
        
        let user = await User.findOne({ email: emailObj.value });

        // SCENARIO A: User Exists (Merge or Login)
        if (user) {
            if (user.isBanned) return done(null, false, { message: "Account Suspended." });

            // If account was 'local' only, upgrade to 'hybrid' safely
            if (!user.googleId) {
                user = await User.findOneAndUpdate(
                    { _id: user._id },
                    { 
                        $set: { 
                            googleId: profile.id, 
                            authSource: 'hybrid',
                            'profile.photoUrl': profile.photos?.[0]?.value // ✅ FIXED: Nested Schema Update
                        } 
                    },
                    { new: true }
                );
                
                // Log the merge event
                AuditLog.create({ 
                    userId: user._id, 
                    action: 'ACCOUNT_MERGE', 
                    status: 'SUCCESS', 
                    ip, 
                    device: userAgent 
                }).catch(() => {});
            }
        } 
        
        // SCENARIO B: New User (Create)
        else {
            try {
                // Generate high-entropy random password
                const randomPass = crypto.randomBytes(32).toString('hex');
                
                user = await User.create({
                    fullName: profile.displayName, // ✅ FIXED: Matches 'fullName' in User Schema
                    email: emailObj.value,
                    password: randomPass,
                    googleId: profile.id,
                    authSource: "google",
                    isVerified: true,
                    role: "student",
                    riskScore: 0,
                    profile: { // ✅ FIXED: Correct Nested Object Structure
                        photoUrl: profile.photos?.[0]?.value || "https://aipcportal.in/assets/default.png",
                        state: "",
                        targetExam: ""
                    }
                });

                await applyNewUserFollowsOfficialAccount(user._id);

                AuditLog.create({ 
                    userId: user._id, 
                    action: 'REGISTER', 
                    status: 'SUCCESS', 
                    ip, 
                    device: userAgent,
                    meta: { provider: 'google' }
                }).catch(() => {});

            } catch (err) {
                // 🔄 Retry Logic: Handle E11000 (Duplicate Key) race condition
                if (err.code === 11000) {
                    user = await User.findOne({ email: emailObj.value });
                } else {
                    throw err;
                }
            }
        }

        // --- [LAYER 4] Async Audit Trail (Non-blocking) ---
        // We update lastLogin separately to avoid blocking the auth response
        User.updateOne({ _id: user._id }, { $set: { lastLogin: new Date() } }).exec();
        
        // Fire-and-forget logging (Performance Boost)
        AuditLog.create({
            userId: user._id,
            action: 'LOGIN',
            status: 'SUCCESS',
            ip: ip,
            device: userAgent,
            meta: { latency: Date.now() - startTime, provider: 'google' }
        }).catch(err => console.error("Audit Error:", err.message));

        return done(null, user);

      } catch (error) {
        console.error("🔥 Critical Auth Error:", error?.message || error);
        const low = String(error?.message || "").toLowerCase();
        if (low.includes("restricted_client") || (low.includes("unverified") && low.includes("oauth"))) {
          console.error(
            "🔥 [TITAN-GOOGLE-PASSPORT] OAuth client may be unverified or restricted — " +
              "complete Google Cloud OAuth verification or add test users on the consent screen."
          );
        }
        return done(error, null);
      }
    }
  )
);

// Session Serialization
passport.serializeUser((user, done) => done(null, user.id));

passport.deserializeUser(async (id, done) => {
    try {
        // Lean query for speed, selecting minimal fields
        const user = await User.findById(id).select('fullName email role isBanned').lean();
        if (user?.isBanned) return done(null, false);
        done(null, user);
    } catch (err) {
        done(err, null);
    }
});

export default passport;
