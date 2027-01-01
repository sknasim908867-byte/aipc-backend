/**
 * =============================================================================
 * 💎 CoinOffer Model — Gamified / FOMO-Driven Coin Pack Offers
 * =============================================================================
 * Supports limited-time flash sales (Monsoon Sale, Diwali Dhamaka, etc.),
 * animated GIF banners, real-time countdown timers, and theme variants that
 * map to distinct visual styles in the mobile app (scifi-neon, golden-glow, …).
 * =============================================================================
 */

import mongoose from 'mongoose';

const CoinOfferSchema = new mongoose.Schema(
  {
    // ── Core offer details ─────────────────────────────────────────────────────
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 300,
    },

    /** Google Play / IAP SKU, e.g. "aipc-gold-100". */
    sku: {
      type: String,
      required: true,
      trim: true,
    },

    /** Gold coins granted on purchase. */
    goldCoins: {
      type: Number,
      required: true,
      min: 1,
    },

    /** Display price (INR) shown on the card; actual charge goes through Play Billing. */
    priceInr: {
      type: Number,
      required: true,
      min: 0,
    },

    /** Strikethrough "original" price to show savings. */
    originalPriceInr: {
      type: Number,
      default: null,
    },

    /** Bonus Gold coins on top of goldCoins (e.g. "+10 bonus!"). */
    bonusCoins: {
      type: Number,
      default: 0,
      min: 0,
    },

    /** Bonus Silver coins gifted alongside this recharge offer. */
    bonusSilver: {
      type: Number,
      default: 0,
      min: 0,
    },

    /** Sort order for the app carousel (lower = shown first). */
    sortOrder: {
      type: Number,
      default: 0,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    // ── Gamification / FOMO Fields ─────────────────────────────────────────────

    /**
     * URL of the offer banner — ideally an animated GIF or WebP for that
     * "Sci-Fi shiny coin" dopamine hit. Stored in Cloudflare R2 / CDN.
     */
    offerBannerUrl: {
      type: String,
      default: null,
      trim: true,
    },

    /** Whether this is a limited-time sale (enables countdown timer in app). */
    isLimitedTime: {
      type: Boolean,
      default: false,
    },

    /**
     * When `isLimitedTime` is true, the offer auto-deactivates after this date.
     * The mobile app renders a live countdown from now → expiresAt.
     */
    expiresAt: {
      type: Date,
      default: null,
    },

    /**
     * Short urgency copy shown below the countdown.
     * e.g. "Only 2 hours left!", "Monsoon Dhamaka ends tonight!"
     */
    urgencyText: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },

    /**
     * Maps to a visual theme in the React Native card:
     *   'scifi-neon'    → cyan/purple neon glow + holographic shimmer
     *   'golden-glow'   → rich amber + sparkle particles (default)
     *   'monsoon-rain'  → teal/blue rain-drop animated background
     *   'crimson-fire'  → red-orange fire gradient (for Diwali / festive)
     *   'diamond-elite' → platinum + diamond shimmer (premium tier)
     */
    themeStyle: {
      type: String,
      enum: ['golden-glow', 'scifi-neon', 'monsoon-rain', 'crimson-fire', 'diamond-elite'],
      default: 'golden-glow',
    },

    /** Badge text overlaid on the card, e.g. "BEST VALUE", "HOT 🔥". */
    badgeLabel: {
      type: String,
      trim: true,
      maxlength: 30,
      default: null,
    },

    /** Admin who created/last-updated this offer. */
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
  }
);

// ── Virtual: is the offer currently live? ─────────────────────────────────────
CoinOfferSchema.virtual('isLive').get(function () {
  if (!this.isActive) return false;
  if (this.isLimitedTime && this.expiresAt && new Date() > this.expiresAt) return false;
  return true;
});

// ── Virtual: seconds remaining until expiry (null if not limited-time) ────────
CoinOfferSchema.virtual('secondsRemaining').get(function () {
  if (!this.isLimitedTime || !this.expiresAt) return null;
  const diff = Math.floor((new Date(this.expiresAt) - Date.now()) / 1000);
  return diff > 0 ? diff : 0;
});

// ── Indexes ───────────────────────────────────────────────────────────────────
CoinOfferSchema.index({ isActive: 1, sortOrder: 1 });
CoinOfferSchema.index({ isLimitedTime: 1, expiresAt: 1 });

const CoinOffer = mongoose.model('CoinOffer', CoinOfferSchema);
export default CoinOffer;
