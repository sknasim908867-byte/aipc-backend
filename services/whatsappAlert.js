/**
 * WhatsApp admin alerts for bug-style reports (UltraMsg, generic webhook, or Meta/Twilio-style URL).
 */
import axios from "axios";

const MAX_PROBLEM_LEN = 900;

/**
 * @param {{ name?: string, phone?: string }} user
 * @param {string} problem — already sanitized for PII/tokens
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function sendWhatsAppAdminAlert(user, problem) {
    const safeProblem = String(problem || "").trim().slice(0, MAX_PROBLEM_LEN);
    const name = String(user?.name || "Unknown").slice(0, 120);
    const phone = user?.phone != null ? String(user.phone).slice(0, 32) : "n/a";

    const text =
        `🚨 AIPC Bug Alert: User ${name} (${phone}) reported an issue: "${safeProblem}". Please check the system.`;

    const instance = process.env.WHATSAPP_ULTRAMSG_INSTANCE;
    const token = process.env.WHATSAPP_ULTRAMSG_TOKEN;
    const adminPhone = process.env.WHATSAPP_ADMIN_PHONE;

    if (instance && token && adminPhone) {
        try {
            await axios.post(
                `https://api.ultramsg.com/${instance}/messages/chat`,
                { token, to: adminPhone.replace(/^\+/, ""), body: text },
                { headers: { "Content-Type": "application/json" }, timeout: 20000 }
            );
            return { ok: true };
        } catch (e) {
            console.error("[whatsappAlert] UltraMsg failed:", e?.response?.data || e?.message || e);
            return { ok: false, reason: "ultramsg_error" };
        }
    }

    const webhookUrl = process.env.WHATSAPP_ALERT_WEBHOOK_URL;
    if (webhookUrl) {
        try {
            const headers = { "Content-Type": "application/json" };
            const whToken = process.env.WHATSAPP_ALERT_WEBHOOK_TOKEN;
            if (whToken) headers.Authorization = `Bearer ${whToken}`;

            await axios.post(
                webhookUrl,
                {
                    message: text,
                    to: adminPhone || process.env.WHATSAPP_ADMIN_PHONE,
                    user: { name, phone },
                    problem: safeProblem,
                },
                { headers, timeout: 20000 }
            );
            return { ok: true };
        } catch (e) {
            console.error("[whatsappAlert] Webhook failed:", e?.response?.data || e?.message || e);
            return { ok: false, reason: "webhook_error" };
        }
    }

    const customUrl = process.env.WHATSAPP_ALERT_API_URL;
    if (customUrl) {
        try {
            await axios.post(
                customUrl,
                { body: text, text, to: adminPhone, user: { name, phone } },
                {
                    headers: {
                        "Content-Type": "application/json",
                        ...(process.env.WHATSAPP_ALERT_API_KEY
                            ? { Authorization: `Bearer ${process.env.WHATSAPP_ALERT_API_KEY}` }
                            : {}),
                    },
                    timeout: 20000,
                }
            );
            return { ok: true };
        } catch (e) {
            console.error("[whatsappAlert] Custom API failed:", e?.response?.data || e?.message || e);
            return { ok: false, reason: "custom_api_error" };
        }
    }

    console.warn("[whatsappAlert] No WhatsApp provider configured (UltraMsg / webhook / custom URL).");
    return { ok: false, reason: "not_configured" };
}
