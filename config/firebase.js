import dotenv from 'dotenv';
import admin from 'firebase-admin';

dotenv.config();

// ==================================================================
// 🛡️ TITAN FIREBASE INITIALIZER (HARDENED)
// ==================================================================

if (!admin.apps.length) {
    const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (!rawServiceAccount?.trim()) {
        console.warn("Firebase disabled");
        console.warn(
            "⚠️ [TITAN CORE] FIREBASE_SERVICE_ACCOUNT is missing — Firebase Admin not initialized. Push/FCM features that require it will be unavailable."
        );
    } else {
        try {
            console.log("🔥 [TITAN CORE] Initializing Firebase Admin...");

            // 🧹 STEP 1: CLEANUP THE STRING (Remove outer quotes if present from .env)
            const cleanedString = rawServiceAccount.trim().replace(/^['"]|['"]$/g, "");

            let serviceAccount;
            try {
                serviceAccount = JSON.parse(cleanedString);
            } catch (parseError) {
                console.error("❌ [JSON PARSE FAILED] The text in .env is not valid JSON.");
                throw parseError;
            }

            if (serviceAccount.private_key) {
                serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
            }

            if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
                throw new Error("❌ JSON Structure Invalid. Missing project_id, client_email, or private_key.");
            }

            admin.initializeApp({
                credential: admin.credential.cert(serviceAccount),
            });

            console.log(`✅ [TITAN CORE] Firebase Admin Live: ${serviceAccount.project_id}`);
        } catch (error) {
            console.warn("Firebase disabled");
            console.error("\n💥 [TITAN CORE] Firebase Admin init failed — continuing without Firebase.");
            console.error("🚫 Reason:", error.message);
            console.error("👉 Fix: Check your .env 'FIREBASE_SERVICE_ACCOUNT' formatting.\n");
        }
    }
}

export default admin;
