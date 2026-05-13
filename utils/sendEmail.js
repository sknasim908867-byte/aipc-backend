/**
 * ======================================================================================
 * 📧 AIPC EMAIL SYSTEM (Titan Edition v2.2 - Brevo SMTP)
 * ======================================================================================
 * 🛡️ UPGRADES:
 * 1. Connection Pooling: Reuses connections (Prevents SMTP blocking).
 * 2. Auto-Retry: Retries 3 times if sending fails.
 * 3. HTML Support: Sends branded emails with fallback text.
 * 4. STRICT MODE: Throws on failure so callers know the email was NOT sent.
 * 5. SMTP Verify: Logs connection health on first transporter creation.
 * ======================================================================================
 * 🔑 REQUIRED ENV VARS (add to .env):
 *    SMTP_HOST  — e.g. smtp-relay.brevo.com
 *    SMTP_PORT  — 587
 *    SMTP_USER  — your Brevo login email
 *    SMTP_PASS  — your Brevo SMTP key (NOT your login password)
 *    FROM_NAME  — display name, e.g. "AIPC Exams"
 *    FROM_EMAIL — reply-to / from address (defaults to SMTP_USER)
 * ======================================================================================
 */

import nodemailer from "nodemailer";

// 🌐 Global Transporter Cache (Singleton Pattern)
let cachedTransporter = null;

const createTransporter = () => {
    if (cachedTransporter) return cachedTransporter;

    // Programmatically trim spaces AND strip surrounding quotes from SMTP_PASS
    // (guards against common .env copy-paste mistakes like SMTP_PASS=" key " or SMTP_PASS="key")
    const rawPass = process.env.SMTP_PASS || "";
    const smtpPass = rawPass.trim().replace(/^["']|["']$/g, "");

    if (rawPass !== smtpPass) {
        console.warn("⚠️ [SMTP-GUARD] SMTP_PASS had leading/trailing whitespace or quotes — trimmed automatically.");
    }
    console.log(`🔑 [SMTP-DEBUG] SMTP_HOST: ${process.env.SMTP_HOST}`);
    console.log(`🔑 [SMTP-DEBUG] SMTP_PORT: ${process.env.SMTP_PORT}`);
    console.log(`🔑 [SMTP-DEBUG] SMTP_USER: ${process.env.SMTP_USER}`);
    console.log(`🔑 [SMTP-DEBUG] SMTP_PASS length: ${smtpPass.length} chars (first 4: ${smtpPass.substring(0, 4)}...)`);

    cachedTransporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT),
        secure: false, // true for 465, false for other ports like 587
        pool: true,
        maxConnections: 5,
        maxMessages: 100,
        rateLimit: 10,
        auth: {
            user: process.env.SMTP_USER,
            pass: smtpPass,            // ← uses the trimmed & unquoted version
        },
        connectionTimeout: 10000,
        debug: true,                   // ← prints raw SMTP conversation to terminal
        logger: true,                  // ← enables the built-in nodemailer logger
    });

    // 🔍 SMTP Verify — logs whether the connection is healthy on first use.
    // Runs in background; does NOT block the request.
    cachedTransporter.verify((err, success) => {
        if (err) {
            console.error("❌ [SMTP-VERIFY] SMTP connection FAILED:", err.message);
            console.error("   → Check SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS in .env");
            // Bust the cache so the next request retries a fresh transporter
            cachedTransporter = null;
        } else {
            console.log("✅ [SMTP-VERIFY] SMTP connection healthy. Ready to send emails.");
        }
    });

    return cachedTransporter;
};

// 🎨 Basic HTML Template Wrapper
const getHtmlTemplate = (message, title = "Notification") => {
    return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #ddd; border-radius: 10px;">
        <div style="text-align: center; padding-bottom: 20px; border-bottom: 1px solid #eee;">
            <h2 style="color: #2c3e50;">${process.env.FROM_NAME || "AIPC Exams"}</h2>
        </div>
        <div style="padding: 20px 0; color: #555; line-height: 1.6;">
            <p>Hello Student,</p>
            <p>${message.replace(/\n/g, "<br>")}</p>
        </div>
        <div style="text-align: center; font-size: 12px; color: #999; margin-top: 20px;">
            <p>&copy; ${new Date().getFullYear()} AIPC Exam Portal. All rights reserved.</p>
        </div>
    </div>
    `;
};

// 🚀 MAIN FUNCTION
const sendEmail = async (options) => {
    // 1. Guard: SMTP credentials must be present — throw so callers know the email was NOT sent.
    const isSMTPConfigured = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;

    if (!isSMTPConfigured) {
        console.error("\n=======================================================");
        console.error("❌ [SMTP-GUARD] SMTP credentials are missing in .env!");
        console.error("   Add SMTP_HOST, SMTP_USER, SMTP_PASS to your .env file.");
        console.error(`📨 Attempted TO      : ${options.email}`);
        console.error(`🏷️ Attempted SUBJECT : ${options.subject}`);
        console.error("=======================================================\n");
        // Throw — do NOT silently return. This surfaces the real problem to the caller.
        throw new Error("SMTP_NOT_CONFIGURED: Email credentials are missing. Email was NOT sent.");
    }

    // 2. Get Transporter (Pooled)
    const transporter = createTransporter();

    // 3. Prepare Email
    const message = {
        from: `"${process.env.FROM_NAME || "AIPC Team"}" <${process.env.FROM_EMAIL || process.env.SMTP_USER}>`,
        to: options.email,
        subject: options.subject,
        text: options.message,
        html: options.html || getHtmlTemplate(options.message, options.subject),
    };

    // 4. Send with Retry Logic (3 Attempts)
    console.log("📧 [SMTP] Attempting to send email to:", options.email);

    let lastError;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const info = await transporter.sendMail(message);
            console.log(`✅ [SMTP] Email delivered to ${options.email} (Attempt ${attempt}, ID: ${info.messageId})`);
            console.log("✅ [SMTP SUCCESS] Email sent! Message ID:", info.messageId);
            return info; // Success — return immediately
        } catch (error) {
            lastError = error;
            console.warn(`⚠️ [SMTP] Attempt ${attempt}/${maxAttempts} failed: ${error.message}`);
            if (attempt < maxAttempts) {
                await new Promise(res => setTimeout(res, 1000 * attempt)); // Back-off: 1s, 2s
            }
        }
    }

    // All retries exhausted — throw so the caller can handle it properly.
    console.error(`❌ [SMTP] All ${maxAttempts} delivery attempts failed for ${options.email}`);
    console.error("❌ [SMTP FATAL ERROR] Failed to send email:", lastError);
    throw lastError;
};

export default sendEmail;
