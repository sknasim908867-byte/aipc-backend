import mongoose from "mongoose";

/**
 * Manual KYC Verification Ledger for Teachers, Coaching Centers & Creators
 * who wish to earn payouts from AIPC Creator Hub.
 *
 * Security:
 *  • Raw 12-digit Aadhaar is NEVER stored in plaintext — only masked last-4 + SHA-256 hash.
 *  • Bank account number is AES-256-GCM encrypted + masked for display.
 *  • PAN & IFSC are strictly regex-validated.
 *  • Manual Admin review required before payout status becomes `verified`.
 */
const creatorKycSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: "Creator", default: null, index: true },
        creatorCode: { type: String, default: "", trim: true, uppercase: true, maxlength: 24 },
        fullName: { type: String, required: true, trim: true, maxlength: 100 },
        orgName: { type: String, default: "", trim: true, maxlength: 120 },
        orgType: {
            type: String,
            enum: ["teacher", "coaching", "youtuber", "school", "college"],
            default: "coaching",
        },
        phone: { type: String, required: true, trim: true, maxlength: 20 },

        // Masked + hashed Aadhaar (never plaintext)
        aadhaarMasked: { type: String, required: true, trim: true },
        aadhaarHash: { type: String, required: true, select: false },

        // PAN Card
        panMasked: { type: String, required: true, trim: true },
        panEnc: { type: String, required: true, select: false },

        // Bank Account (for manual NEFT/IMPS/UPI payout)
        bankHolderName: { type: String, required: true, trim: true, maxlength: 100 },
        bankAccountMasked: { type: String, required: true, trim: true },
        bankAccountEnc: { type: String, required: true, select: false },
        bankIfsc: { type: String, required: true, trim: true, uppercase: true },
        bankName: { type: String, required: true, trim: true, maxlength: 100 },
        upiId: { type: String, default: "", trim: true, maxlength: 80 },

        // Optional document URLs (uploaded separately by teacher)
        aadhaarDocUrl: { type: String, default: "", trim: true, maxlength: 400 },
        panDocUrl: { type: String, default: "", trim: true, maxlength: 400 },
        passbookDocUrl: { type: String, default: "", trim: true, maxlength: 400 },

        // Manual Admin Verification state
        status: {
            type: String,
            enum: ["pending", "verified", "rejected"],
            default: "pending",
            index: true,
        },
        adminNote: { type: String, default: "", trim: true, maxlength: 400 },
        reviewedBy: { type: String, default: "" },
        reviewedAt: { type: Date, default: null },
        submittedAt: { type: Date, default: Date.now },
    },
    { timestamps: true }
);

creatorKycSchema.index({ status: 1, submittedAt: -1 });
creatorKycSchema.index({ creatorId: 1, submittedAt: -1 });
creatorKycSchema.index({ userId: 1, submittedAt: -1 });

export default mongoose.models.CreatorKyc || mongoose.model("CreatorKyc", creatorKycSchema);
