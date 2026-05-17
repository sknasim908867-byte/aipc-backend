/** Customer-facing channel + ticket SLA shown in APIs and pushes. */

export const SUPPORT_CUSTOMER_VISIBLE_EMAIL = "avideostatus@gmail.com";

/** Goal: resolve/open tickets within N calendar days (customer messaging). */
export const SUPPORT_TICKET_SLA_DAYS = 5;

export function computeSlaResolveBy(fromDate = new Date()) {
    return new Date(
        new Date(fromDate).getTime() + SUPPORT_TICKET_SLA_DAYS * 24 * 60 * 60 * 1000
    );
}

/**
 * @param {object} opts
 * @param {unknown} opts.userId
 * @param {string} opts.userMessage
 * @param {string} opts.source
 * @returns {object}
 */
export function initialSupportTicketPayload({ userId, userMessage, source }) {
    const body = String(userMessage || "").trim().slice(0, 8000);
    const now = new Date();
    return {
        userId,
        userMessage: body,
        status: "Open",
        source,
        slaResolveBy: computeSlaResolveBy(now),
        replyThread:
            body.length > 0
                ? [{ role: "user", body, createdAt: now }]
                : [],
    };
}
