/**
 * Creator / Teacher Manual KYC Verification Controller
 * Validates Aadhaar (12 digits), PAN, Bank Account & IFSC.
 * Encrypts sensitive fields with AES-256-GCM; never returns plaintext Aadhaar/Bank A/C.
 */

import crypto from "crypto";
import CreatorKyc from "../models/CreatorKyc.js";
import Creator from "../models/Creator.js";
import { notifyTeacherActivity } from "../services/creatorMilestoneService.js";

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const AADHAAR_RE = /^\d{12}$/;
const ACCT_RE = /^\d{9,18}$/;

function kycKey() {
    const raw = String(process.env.KYC_ENC_KEY || process.env.JWT_SECRET || "aipc_kyc_fallback_dev_key");
    return crypto.createHash("sha256").update(raw).digest();
}

function encryptSecret(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", kycKey(), iv);
    const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function hashValue(val) {
    return crypto.createHash("sha256").update(`${String(val)}:${process.env.JWT_SECRET || "salt"}`).digest("hex");
}

function maskLast4(str, prefix = "XXXX-") {
    const s = String(str || "");
    return `${prefix}${s.slice(-4)}`;
}

export function validateKycPayload(body = {}) {
    const fullName = String(body.fullName || "").trim().slice(0, 100);
    const orgName = String(body.orgName || "").trim().slice(0, 120);
    const orgType = ["teacher", "coaching", "youtuber", "school", "college"].includes(body.orgType)
        ? body.orgType
        : "coaching";
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const aadhaar = String(body.aadhaarNumber || "").replace(/\D/g, "");
    const pan = String(body.panNumber || "").trim().toUpperCase();
    const bankHolderName = String(body.bankHolderName || fullName).trim().slice(0, 100);
    const bankAccount = String(body.bankAccountNumber || "").replace(/\D/g, "");
    const bankIfsc = String(body.bankIfsc || "").trim().toUpperCase();
    const bankName = String(body.bankName || "").trim().slice(0, 100);
    const upiId = String(body.upiId || "").trim().slice(0, 80);
    const creatorCode = String(body.creatorCode || "").trim().toUpperCase().slice(0, 24);

    if (fullName.length < 2) return { error: "Full legal name is required." };
    if (phone.length !== 10) return { error: "Enter a valid 10-digit mobile number." };
    if (!AADHAAR_RE.test(aadhaar)) return { error: "Aadhaar number must be exactly 12 digits." };
    if (!PAN_RE.test(pan)) return { error: "Invalid PAN format (example: ABCDE1234F)." };
    if (bankHolderName.length < 2) return { error: "Bank account holder name is required." };
    if (!ACCT_RE.test(bankAccount)) return { error: "Bank account number must be 9–18 digits." };
    if (!IFSC_RE.test(bankIfsc)) return { error: "Invalid IFSC code (example: SBIN0001234)." };
    if (bankName.length < 2) return { error: "Bank name is required." };

    return {
        clean: {
            fullName,
            orgName,
            orgType,
            phone,
            creatorCode,
            aadhaarMasked: `XXXX-XXXX-${aadhaar.slice(-4)}`,
            aadhaarHash: hashValue(aadhaar),
            panMasked: `${pan.slice(0, 2)}XXX${pan.slice(-4)}`,
            panEnc: encryptSecret(pan),
            bankHolderName,
            bankAccountMasked: maskLast4(bankAccount, "XXXXXX"),
            bankAccountEnc: encryptSecret(bankAccount),
            bankIfsc,
            bankName,
            upiId,
            aadhaarDocUrl: String(body.aadhaarDocUrl || "").trim().slice(0, 400),
            panDocUrl: String(body.panDocUrl || "").trim().slice(0, 400),
            passbookDocUrl: String(body.passbookDocUrl || "").trim().slice(0, 400),
        },
    };
}

/** GET /api/v1/creators/app/kyc — authenticated user checks their KYC status */
export async function getMyCreatorKyc(req, res) {
    try {
        const userId = req.user?.id ?? req.user?._id;
        const doc = await CreatorKyc.findOne({ userId }).lean();
        return res.status(200).json({
            success: true,
            kyc: doc || null,
            portalUrl: (process.env.CREATOR_PORTAL_URL || "https://aipc-creator.aipcportal.in").replace(/\/+$/, ""),
        });
    } catch (e) {
        console.error("[creatorKyc] get:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not load KYC status." });
    }
}

/** POST /api/v1/creators/app/kyc — submit/update teacher manual KYC */
export async function submitCreatorKyc(req, res) {
    try {
        const userId = req.user?.id ?? req.user?._id;
        const { error, clean } = validateKycPayload(req.body || {});
        if (error) {
            return res.status(400).json({ success: false, message: error });
        }

        const doc = await CreatorKyc.findOneAndUpdate(
            { userId },
            {
                $set: {
                    ...clean,
                    status: "pending",
                    adminNote: "",
                    reviewedAt: null,
                    submittedAt: new Date(),
                },
            },
            { new: true, upsert: true, runValidators: true }
        ).select("-aadhaarHash -panEnc -bankAccountEnc").lean();

        return res.status(200).json({
            success: true,
            message: "KYC submitted! Manual admin verification takes 24–48 hours.",
            kyc: doc,
        });
    } catch (e) {
        console.error("[creatorKyc] submit:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not submit KYC right now." });
    }
}

/** GET /api/v1/creators/kyc — authenticated Teacher Portal user checks KYC status */
export async function getCreatorPortalKyc(req, res) {
    try {
        const creatorId = req.creator?._id || req.creator?.id;
        const doc = await CreatorKyc.findOne({ creatorId })
            .select("-aadhaarHash -panEnc -bankAccountEnc")
            .lean();
        return res.status(200).json({
            success: true,
            kyc: doc || null,
            isVerified: Boolean(req.creator?.isVerified || doc?.status === "verified"),
            portalUrl: (process.env.CREATOR_PORTAL_URL || "https://aipc-creator.aipcportal.in").replace(/\/+$/, ""),
        });
    } catch (e) {
        console.error("[creatorKyc] portalGet:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not load verification status." });
    }
}

/** POST /api/v1/creators/kyc — Teacher Portal website submits/updates manual KYC */
export async function submitCreatorPortalKyc(req, res) {
    try {
        const creatorId = req.creator?._id || req.creator?.id;
        const body = {
            ...(req.body || {}),
            creatorCode: req.creator?.creatorCode || req.body?.creatorCode || "",
            orgName: req.body?.orgName || req.creator?.channelName || "",
            fullName: req.body?.fullName || req.creator?.name || "",
        };
        const { error, clean } = validateKycPayload(body);
        if (error) {
            return res.status(400).json({ success: false, message: error });
        }

        const doc = await CreatorKyc.findOneAndUpdate(
            { creatorId },
            {
                $set: {
                    ...clean,
                    creatorId,
                    creatorCode: req.creator?.creatorCode || clean.creatorCode,
                    status: "pending",
                    adminNote: "",
                    reviewedAt: null,
                    submittedAt: new Date(),
                },
            },
            { new: true, upsert: true, runValidators: true }
        )
            .select("-aadhaarHash -panEnc -bankAccountEnc")
            .lean();

        return res.status(200).json({
            success: true,
            message: "Teacher verification submitted! Manual review takes 24–48 hours.",
            kyc: doc,
        });
    } catch (e) {
        console.error("[creatorKyc] portalSubmit:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not submit verification right now." });
    }
}

/** GET /api/v1/admin/creators/kyc — admin list (masked fields only) */
export async function adminListCreatorKyc(req, res) {
    try {
        const status = ["pending", "verified", "rejected"].includes(req.query?.status)
            ? req.query.status
            : null;
        const filter = status ? { status } : {};
        const items = await CreatorKyc.find(filter)
            .select("-aadhaarHash -panEnc -bankAccountEnc")
            .sort({ submittedAt: -1 })
            .limit(100)
            .lean();
        return res.status(200).json({ success: true, items });
    } catch (e) {
        console.error("[creatorKyc] adminList:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not load KYC queue." });
    }
}

/** PATCH /api/v1/admin/creators/kyc/:id/review — manual approve / reject */
export async function adminReviewCreatorKyc(req, res) {
    try {
        const { status, adminNote = "" } = req.body || {};
        if (!["verified", "rejected", "pending"].includes(status)) {
            return res.status(400).json({ success: false, message: "Status must be verified, rejected, or pending." });
        }
        const doc = await CreatorKyc.findByIdAndUpdate(
            req.params.id,
            {
                $set: {
                    status,
                    adminNote: String(adminNote || "").trim().slice(0, 400),
                    reviewedBy: String(req.user?.email || req.user?.name || req.user?._id || "admin"),
                    reviewedAt: new Date(),
                },
            },
            { new: true }
        ).select("-aadhaarHash -panEnc -bankAccountEnc").lean();

        if (!doc) {
            return res.status(404).json({ success: false, message: "KYC record not found." });
        }

        // Sync Verified Teacher badge directly onto the Creator profile!
        const verifiedFlag = status === "verified";
        let targetCreatorId = doc.creatorId;
        if (doc.creatorId) {
            await Creator.findByIdAndUpdate(doc.creatorId, { $set: { isVerified: verifiedFlag } }).catch(() => {});
        } else if (doc.creatorCode) {
            const c = await Creator.findOneAndUpdate(
                { creatorCode: String(doc.creatorCode).toUpperCase() },
                { $set: { isVerified: verifiedFlag } },
                { new: true }
            ).select('_id').lean().catch(() => null);
            targetCreatorId = c?._id || null;
        }
        if (targetCreatorId) {
            void notifyTeacherActivity({
                creatorId: targetCreatorId,
                type: 'kyc',
                title: status === 'verified' ? 'Verified Teacher Badge Approved!' : status === 'rejected' ? 'KYC Needs Attention' : 'KYC Status Updated',
                message: status === 'verified'
                    ? 'Your KYC is approved! Your Verified Teacher badge and bank withdrawals are now active.'
                    : doc.adminNote || `KYC status changed to ${status}.`,
            });
        }

        return res.status(200).json({ success: true, kyc: doc });
    } catch (e) {
        console.error("[creatorKyc] review:", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not update KYC review." });
    }
}
