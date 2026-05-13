import crypto from 'crypto';
import { verifyPlayStorePurchase, isPlayBillingConfigured } from './playBillingVerify.js';

/** PEM wrapper for the Base64-encoded RSA public key from Play Console (Monetization setup). */
function playLicensePublicKeyPem(base64Key) {
    const k = String(base64Key).replace(/\s/g, '');
    const lines = k.match(/.{1,64}/g) || [];
    return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

/**
 * Verifies INAPP_PURCHASE_DATA / JSON purchase string signed by Google (RSA-SHA1).
 * Defense-in-depth when the client sends `data` + `signature` alongside purchaseToken.
 */
export function verifyPlayPurchaseDataSignature(signedData, signatureBase64, publicKeyBase64) {
    if (!signedData || !signatureBase64 || !publicKeyBase64) return false;
    try {
        const pem = playLicensePublicKeyPem(publicKeyBase64);
        const verifier = crypto.createVerify('RSA-SHA1');
        const payload = typeof signedData === 'string' ? signedData : JSON.stringify(signedData);
        verifier.update(payload, 'utf8');
        return verifier.verify(pem, signatureBase64, 'base64');
    } catch {
        return false;
    }
}

/** @param {unknown} receiptData — object or JSON string from the client */
export function extractPlayReceiptSignaturePayload(receiptData) {
    if (receiptData == null) return null;
    let obj = receiptData;
    if (typeof receiptData === 'string') {
        try {
            obj = JSON.parse(receiptData);
        } catch {
            return null;
        }
    }
    if (!obj || typeof obj !== 'object') return null;
    const data =
        obj.data
        ?? obj.signedData
        ?? obj.purchaseData
        ?? obj.json;
    const signature = obj.signature ?? obj.dataSignature;
    if (!signature || data == null) return null;
    const dataStr = typeof data === 'string' ? data : JSON.stringify(data);
    return { data: dataStr, signature: String(signature) };
}

export function isGooglePlayPublicKeyConfigured() {
    return Boolean(process.env.GOOGLE_PLAY_PUBLIC_KEY?.trim());
}

/**
 * GET purchases.products — returns { purchaseState, consumptionState, orderId, ... }
 * purchaseState: 0 = purchased; consumptionState: 0 = not yet consumed (managed product).
 */
export async function getGooglePlayProductPurchase(packageName, productId, purchaseToken) {
    return verifyPlayStorePurchase(packageName, productId, purchaseToken);
}

export function isGooglePlayConfigured() {
    return isPlayBillingConfigured();
}

/** Effective Android applicationId (Play package name). */
export function getGooglePlayPackageName(explicit) {
    const fromEnv =
        process.env.PACKAGE_NAME?.trim()
        || process.env.GOOGLE_PLAY_PACKAGE_NAME?.trim();
    const raw = explicit?.trim?.() ?? explicit;
    return (typeof raw === 'string' && raw.trim() ? raw.trim() : null)
        || fromEnv
        || 'in.aipcportal.app';
}
