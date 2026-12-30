/**
 * =============================================================================
 * Razorpay Server-Authoritative Recharge Service (zero extra npm deps)
 * =============================================================================
 * • Uses Node 20 native `fetch` + `crypto.createHmac` + `crypto.timingSafeEqual`
 * • Prices and bonuses come strictly from Admin-managed `CoinOffer` DB rows
 * • Idempotent atomic state transition (`created` → `paid`) blocks double-credit
 * • Webhook failsafe credits users even if app closes right after UPI payment
 */

import crypto from 'crypto';
import CoinOffer from '../models/CoinOffer.js';
import RazorpayOrder from '../models/RazorpayOrder.js';
import User from '../models/userModel.js';
import WalletTransaction from '../models/transactionModel.js';
import { cacheWallet, logActivity, ACT } from './activityTracker.js';
import { CreatorOrder } from '../models/CreatorCommerce.js';
import { settlePaidCreatorOrder } from '../controllers/creatorCommerceController.js';

const DEFAULT_FALLBACK_OFFERS = Object.freeze([
  {
    _id: 'default_starter_19',
    title: 'Starter Boost',
    description: 'Perfect first pack to unlock extra battles & quizzes',
    sku: 'rzp_gold_20',
    goldCoins: 20,
    bonusCoins: 5,
    bonusSilver: 50,
    priceInr: 19,
    originalPriceInr: 39,
    badgeLabel: 'STARTER DEAL',
    urgencyText: 'Save 51% today!',
    themeStyle: 'scifi-neon',
    isLimitedTime: false,
    sortOrder: 1,
    isActive: true,
  },
  {
    _id: 'default_popular_49',
    title: 'Student Favourite',
    description: 'Most loved recharge pack with extra Gold & Silver',
    sku: 'rzp_gold_60',
    goldCoins: 60,
    bonusCoins: 20,
    bonusSilver: 150,
    priceInr: 49,
    originalPriceInr: 99,
    badgeLabel: 'POPULAR',
    urgencyText: '+20 Bonus Gold + 150 Silver!',
    themeStyle: 'golden-glow',
    isLimitedTime: false,
    sortOrder: 2,
    isActive: true,
  },
  {
    _id: 'default_best_99',
    title: 'Ranker Mega Pack',
    description: 'Best value for regular mocks, tournaments & rooms',
    sku: 'rzp_gold_140',
    goldCoins: 140,
    bonusCoins: 60,
    bonusSilver: 400,
    priceInr: 99,
    originalPriceInr: 229,
    badgeLabel: 'BEST VALUE',
    urgencyText: 'Biggest bonus per rupee!',
    themeStyle: 'diamond-elite',
    isLimitedTime: false,
    sortOrder: 3,
    isActive: true,
  },
  {
    _id: 'default_pro_199',
    title: 'Champion Bundle',
    description: 'Massive Gold & Silver vault for serious toppers',
    sku: 'rzp_gold_320',
    goldCoins: 320,
    bonusCoins: 180,
    bonusSilver: 1000,
    priceInr: 199,
    originalPriceInr: 499,
    badgeLabel: 'MEGA BONUS',
    urgencyText: '60% OFF + 1000 Silver!',
    themeStyle: 'crimson-fire',
    isLimitedTime: false,
    sortOrder: 4,
    isActive: true,
  },
]);

export function getRazorpayConfig() {
  const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
  const webhookSecret = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  return {
    keyId,
    keySecret,
    webhookSecret,
    configured: Boolean(keyId && keySecret),
  };
}

/** Pure constant-time HMAC-SHA256 verification for Razorpay Checkout callback */
export function verifyRazorpayPaymentSignature({ orderId, paymentId, signature, secret }) {
  if (!orderId || !paymentId || !signature || !secret) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Pure constant-time HMAC-SHA256 verification for Razorpay webhooks */
export function verifyRazorpayWebhookSignature({ rawBody, signature, webhookSecret }) {
  if (!rawBody || !signature || !webhookSecret) return false;
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expected = crypto.createHmac('sha256', webhookSecret).update(bodyBuf).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function serializeOffer(doc) {
  const now = Date.now();
  const expMs = doc.expiresAt ? new Date(doc.expiresAt).getTime() : null;
  const secondsRemaining = doc.isLimitedTime && expMs ? Math.max(0, Math.floor((expMs - now) / 1000)) : null;
  const price = Number(doc.priceInr || 0);
  const orig = Number(doc.originalPriceInr || 0);
  const discountPct = orig > price && price > 0 ? Math.round(((orig - price) / orig) * 100) : 0;
  return {
    _id: String(doc._id),
    title: doc.title,
    description: doc.description || '',
    sku: doc.sku,
    goldCoins: Number(doc.goldCoins || 0),
    bonusCoins: Number(doc.bonusCoins || 0),
    bonusSilver: Number(doc.bonusSilver || 0),
    totalGold: Number(doc.goldCoins || 0) + Number(doc.bonusCoins || 0),
    priceInr: price,
    originalPriceInr: orig > 0 ? orig : null,
    discountPct,
    badgeLabel: doc.badgeLabel || null,
    urgencyText: doc.urgencyText || null,
    themeStyle: doc.themeStyle || 'golden-glow',
    offerBannerUrl: doc.offerBannerUrl || null,
    isLimitedTime: Boolean(doc.isLimitedTime),
    expiresAt: doc.expiresAt || null,
    secondsRemaining,
    sortOrder: Number(doc.sortOrder || 0),
  };
}

export async function getActiveRechargeOffers() {
  const now = new Date();
  const docs = await CoinOffer.find({
    isActive: true,
    $or: [
      { isLimitedTime: { $ne: true } },
      { expiresAt: null },
      { expiresAt: { $gt: now } },
    ],
  })
    .sort({ sortOrder: 1, priceInr: 1 })
    .lean();

  const list = docs.length ? docs : DEFAULT_FALLBACK_OFFERS;
  const { configured, keyId } = getRazorpayConfig();
  return {
    configured,
    mode: keyId.startsWith('rzp_live_') ? 'live' : configured ? 'test' : 'unconfigured',
    offers: list.map(serializeOffer),
  };
}

async function resolveOfferById(offerId) {
  const id = String(offerId || '').trim();
  if (!id) return null;
  const fallback = DEFAULT_FALLBACK_OFFERS.find((o) => o._id === id || o.sku === id);
  if (fallback) {
    // Only use fallback when DB has no matching live offer
    const existingCount = await CoinOffer.countDocuments({ isActive: true });
    if (existingCount === 0) return serializeOffer(fallback);
  }
  const byId = /^[0-9a-fA-F]{24}$/.test(id)
    ? await CoinOffer.findOne({ _id: id, isActive: true }).lean()
    : await CoinOffer.findOne({ sku: id, isActive: true }).lean();
  if (!byId) return null;
  if (byId.isLimitedTime && byId.expiresAt && new Date(byId.expiresAt) <= new Date()) {
    return null;
  }
  return serializeOffer(byId);
}

export async function createRazorpayRechargeOrder({ userId, offerId }) {
  const cfg = getRazorpayConfig();
  if (!cfg.configured) {
    const err = new Error('Online recharge is being activated right now. Please try again shortly.');
    err.statusCode = 503;
    throw err;
  }

  const offer = await resolveOfferById(offerId);
  if (!offer) {
    const err = new Error('This offer is no longer available. Please refresh offers.');
    err.statusCode = 404;
    throw err;
  }
  const amountPaise = Math.round(Number(offer.priceInr) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100) {
    const err = new Error('Invalid offer amount.');
    err.statusCode = 400;
    throw err;
  }

  const receipt = `aipc_${String(userId).slice(-6)}_${Date.now()}`.slice(0, 40);
  const authHeader = 'Basic ' + Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64');

  const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt,
      notes: {
        userId: String(userId),
        offerId: offer._id,
        sku: offer.sku,
        goldTotal: String(offer.totalGold),
        silverBonus: String(offer.bonusSilver),
      },
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const data = await rzpRes.json().catch(() => ({}));
  if (!rzpRes.ok || !data?.id) {
    const err = new Error(data?.error?.description || 'Could not initiate payment order. Please retry.');
    err.statusCode = rzpRes.status >= 400 && rzpRes.status < 500 ? 400 : 502;
    throw err;
  }

  await RazorpayOrder.create({
    userId,
    offerId: offer._id,
    offerTitle: offer.title,
    orderId: data.id,
    amountPaise,
    priceInr: offer.priceInr,
    currency: 'INR',
    goldToCredit: offer.totalGold,
    silverToCredit: offer.bonusSilver,
    status: 'created',
  });

  const user = await User.findById(userId).select('name email phone').lean();

  return {
    keyId: cfg.keyId,
    orderId: data.id,
    amountPaise,
    currency: 'INR',
    offer,
    prefill: {
      name: user?.name || '',
      email: user?.email || '',
      contact: user?.phone || '',
    },
  };
}

/** Atomic idempotent credit helper shared by verify & webhook */
async function creditPaidOrder({ orderDoc, paymentId, source, ip = '' }) {
  const claimed = await RazorpayOrder.findOneAndUpdate(
    { _id: orderDoc._id, status: 'created' },
    { $set: { status: 'paid', paymentId: String(paymentId || ''), paidAt: new Date(), source } },
    { new: true }
  );

  if (!claimed) {
    // Already credited by webhook or duplicate client retry — return current wallet balance
    const existing = await User.findById(orderDoc.userId).select('goldBalance silverBalance').lean();
    return {
      alreadyCredited: true,
      goldCredited: 0,
      silverCredited: 0,
      gold: Number(existing?.goldBalance || 0),
      silver: Number(existing?.silverBalance || 0),
    };
  }

  const inc = { goldBalance: claimed.goldToCredit };
  if (claimed.silverToCredit > 0) inc.silverBalance = claimed.silverToCredit;

  // Paid recharge credits coins directly (Pro Pass is sold separately at 80%+ margin: 49 / 149 / 349 Gold)
  const bonusProDays = 0;
  const proExpiresAt = null;

  const updatedUser = await User.findByIdAndUpdate(
    claimed.userId,
    { $inc: inc },
    { new: true, select: 'goldBalance silverBalance isPremium subscriptionPlan subscriptionExp adsWatchedToday lastDailyCheckin' }
  );

  const gold = Number(updatedUser?.goldBalance || 0);
  const silver = Number(updatedUser?.silverBalance || 0);

  Promise.allSettled([
    cacheWallet(claimed.userId, updatedUser),
    WalletTransaction.create({
      userId: claimed.userId,
      type: 'RAZORPAY_GOLD',
      amount: claimed.goldToCredit,
      unit: 'Gold',
      description: `Recharge: ${claimed.offerTitle || 'Gold Pack'} (₹${claimed.priceInr})`,
      source: 'razorpay',
      meta: { orderId: claimed.orderId, paymentId: claimed.paymentId, bonusSilver: claimed.silverToCredit },
    }),
    claimed.silverToCredit > 0
      ? WalletTransaction.create({
          userId: claimed.userId,
          type: 'RAZORPAY_BONUS_SILVER',
          amount: claimed.silverToCredit,
          unit: 'Silver',
          description: `Bonus Silver from ${claimed.offerTitle || 'Recharge Offer'}`,
          source: 'razorpay_bonus',
          meta: { orderId: claimed.orderId, paymentId: claimed.paymentId },
        })
      : Promise.resolve(),
    logActivity(claimed.userId, ACT.COIN_PURCHASE || 'COIN_PURCHASE', {
      provider: 'razorpay',
      orderId: claimed.orderId,
      paymentId: claimed.paymentId,
      priceInr: claimed.priceInr,
      gold: claimed.goldToCredit,
      silver: claimed.silverToCredit,
      ip,
    }),
  ]).catch(() => {});

  return {
    alreadyCredited: false,
    goldCredited: claimed.goldToCredit,
    silverCredited: claimed.silverToCredit,
    bonusProDays,
    proExpiresAt,
    gold,
    silver,
  };
}

export async function verifyAndCreditRazorpayOrder({ userId, orderId, paymentId, signature, ip = '' }) {
  const cfg = getRazorpayConfig();
  if (!cfg.configured) {
    const err = new Error('Payment gateway not configured.');
    err.statusCode = 503;
    throw err;
  }
  const ok = verifyRazorpayPaymentSignature({ orderId, paymentId, signature, secret: cfg.keySecret });
  if (!ok) {
    const err = new Error('Payment signature verification failed.');
    err.statusCode = 400;
    throw err;
  }

  const orderDoc = await RazorpayOrder.findOne({ orderId: String(orderId).trim(), userId });
  if (!orderDoc) {
    const err = new Error('Order not found for this account.');
    err.statusCode = 404;
    throw err;
  }

  return creditPaidOrder({ orderDoc, paymentId, source: 'verify', ip });
}

export async function processRazorpayWebhook({ rawBody, signature }) {
  const cfg = getRazorpayConfig();
  if (!cfg.webhookSecret) {
    const err = new Error('Webhook secret not configured.');
    err.statusCode = 503;
    throw err;
  }
  if (!verifyRazorpayWebhookSignature({ rawBody, signature, webhookSecret: cfg.webhookSecret })) {
    const err = new Error('Invalid webhook signature.');
    err.statusCode = 400;
    throw err;
  }
  const payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
  const event = String(payload?.event || '');
  if (event !== 'payment.captured' && event !== 'order.paid') {
    return { ignored: true, event };
  }
  const entity = payload?.payload?.payment?.entity || payload?.payload?.order?.entity || {};
  const orderId = entity.order_id || (event === 'order.paid' ? entity.id : null);
  const paymentId = payload?.payload?.payment?.entity?.id || entity.id || '';
  if (!orderId) return { ignored: true, reason: 'missing_order_id' };

  const orderDoc = await RazorpayOrder.findOne({ orderId: String(orderId) });
  if (orderDoc) {
    const result = await creditPaidOrder({ orderDoc, paymentId, source: 'webhook' });
    return { ignored: false, event, kind: 'recharge', ...result };
  }

  // Fallback: Teacher Commerce order (Playlist / Special Class / PDF Note / Paid Exam)
  const creatorOrder = await CreatorOrder.findOne({ orderId: String(orderId) }).lean();
  if (creatorOrder) {
    const result = await settlePaidCreatorOrder({ orderId, paymentId, source: 'webhook' });
    return { ignored: false, event, kind: 'teacher_commerce', ...result };
  }

  return { ignored: true, reason: 'order_not_found' };
}
