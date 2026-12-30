import mongoose from 'mongoose';

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/**
 * Compact Razorpay order ledger for strict idempotent payment verification.
 * Auto-expires after 1 year via TTL index (keeps DB lean).
 */
const razorpayOrderSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    offerId: { type: String, required: true, trim: true },
    offerTitle: { type: String, default: '', trim: true, maxlength: 100 },
    orderId: { type: String, required: true, unique: true, trim: true },
    paymentId: { type: String, default: null, trim: true },
    amountPaise: { type: Number, required: true, min: 100 },
    priceInr: { type: Number, required: true, min: 1 },
    currency: { type: String, default: 'INR' },
    goldToCredit: { type: Number, required: true, min: 1 },
    silverToCredit: { type: Number, default: 0, min: 0 },
    status: {
      type: String,
      enum: ['created', 'paid', 'failed'],
      default: 'created',
      index: true,
    },
    paidAt: { type: Date, default: null },
    source: { type: String, enum: ['verify', 'webhook'], default: null },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + ONE_YEAR_SECONDS * 1000),
    },
  },
  { timestamps: true }
);

razorpayOrderSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
razorpayOrderSchema.index({ paymentId: 1 }, { sparse: true });

export default mongoose.models.RazorpayOrder || mongoose.model('RazorpayOrder', razorpayOrderSchema);
