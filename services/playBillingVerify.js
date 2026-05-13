/**
 * Google Play Billing — server-side product purchase verification (googleapis v3).
 * Uses a service account with Android Publisher API access.
 *
 * Auth resolution order:
 *   1. GOOGLE_APPLICATION_CREDENTIALS — path to service account JSON (standard GCP)
 *   2. GOOGLE_PLAY_SERVICE_ACCOUNT_KEY_PATH / GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH
 *   3. GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL + GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY
 */

import { google } from 'googleapis';
import { GoogleAuth, JWT } from 'google-auth-library';

const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

async function getAndroidPublisherClient() {
    const gac = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    if (gac) {
        const auth = new GoogleAuth({
            keyFile: gac,
            scopes: [ANDROID_PUBLISHER_SCOPE],
        });
        const client = await auth.getClient();
        return google.androidpublisher({ version: 'v3', auth: client });
    }

    const keyFile =
        process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY_PATH?.trim()
        || process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH?.trim();

    if (keyFile) {
        const auth = new GoogleAuth({
            keyFile,
            scopes: [ANDROID_PUBLISHER_SCOPE],
        });
        const client = await auth.getClient();
        return google.androidpublisher({ version: 'v3', auth: client });
    }

    const email = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL?.trim();
    const key = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n');
    if (email && key) {
        const auth = new JWT({
            email,
            key,
            scopes: [ANDROID_PUBLISHER_SCOPE],
        });
        return google.androidpublisher({ version: 'v3', auth });
    }

    return null;
}

/**
 * True when Google reports a completed in-app product purchase.
 * purchaseState: 0 = purchased, 1 = canceled, 2 = pending (Android Publisher API).
 * purchaseType 0 = test (license tester / static response) — still uses purchaseState 0 when granted.
 * Coerces numeric strings so strict !== 0 checks do not reject valid "0" payloads.
 */
export function isGooglePlayProductPurchased(productPurchase) {
    if (!productPurchase || typeof productPurchase !== 'object') return false;
    const ps = productPurchase.purchaseState;
    if (ps == null) return false;
    const n = Number(ps);
    return Number.isFinite(n) && n === 0;
}

function trimParam(s) {
    return typeof s === 'string' ? s.trim() : s;
}

/**
 * @param {string} packageName — Android applicationId in Play
 * @param {string} productId — in-app product SKU
 * @param {string} purchaseToken — token from the purchase object
 * @returns {Promise<import('googleapis').androidpublisher_v3.Schema$ProductPurchase>}
 */
export async function verifyPlayStorePurchase(packageName, productId, purchaseToken) {
    const androidpublisher = await getAndroidPublisherClient();
    if (!androidpublisher) {
        throw new Error('GOOGLE_PLAY_NOT_CONFIGURED');
    }
    const pkg = trimParam(packageName);
    const sku = trimParam(productId);
    const token = trimParam(purchaseToken);
    const { data: googleResponse } = await androidpublisher.purchases.products.get({
        packageName: pkg,
        productId: sku,
        token,
    });
    console.log('[GOOGLE-PLAY-RAW-RESPONSE]', JSON.stringify(googleResponse));
    return googleResponse;
}

/**
 * Acknowledges then consumes a one-time in-app product purchase (consumables).
 * Acknowledge failures never block consume (both are best-effort; consume is what
 * clears the client-side "already own" state for consumables).
 * Idempotent: ignores "already acknowledged" / "already consumed" style errors.
 *
 * @see https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products
 */
export async function acknowledgeAndConsumePlayProduct(packageName, productId, token) {
    const androidpublisher = await getAndroidPublisherClient();
    if (!androidpublisher) {
        throw new Error('GOOGLE_PLAY_NOT_CONFIGURED');
    }
    const pkg = trimParam(packageName);
    const sku = trimParam(productId);
    const t = trimParam(token);
    try {
        await androidpublisher.purchases.products.acknowledge({
            packageName: pkg,
            productId: sku,
            token: t,
            requestBody: {},
        });
    } catch (e) {
        const code = e.code ?? e.response?.status;
        const msg = String(e.message ?? e);
        if (code !== 400 && code !== 409 && !/already|acknowledged|duplicate/i.test(msg)) {
            console.warn('[Play Billing] acknowledge non-fatal', { productId, code, msg });
        }
    }
    try {
        await androidpublisher.purchases.products.consume({
            packageName: pkg,
            productId: sku,
            token: t,
        });
    } catch (e) {
        const code = e.code ?? e.response?.status;
        const msg = String(e.message ?? e);
        if (code === 400 || /already|consumed|not found/i.test(msg)) {
            return;
        }
        throw e;
    }
}

export function isPlayBillingConfigured() {
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) return true;
    if (
        process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY_PATH?.trim()
        || process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH?.trim()
    ) {
        return true;
    }
    return Boolean(
        process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL?.trim()
        && process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY,
    );
}
