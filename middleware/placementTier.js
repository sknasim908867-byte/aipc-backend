/**
 * middleware/placementTier.js
 * ──────────────────────────────────────────────────────────────────────────
 * Placement tier enforcement middleware.
 *
 * Tiers (maps to existing user subscription plan):
 *   Free    → plan: "free" / "basic"
 *     - 5 job matches/day
 *     - Basic AI content (template only, no advanced LLM)
 *     - Basic readiness score
 *     - No counselor assignment
 *
 *   Plus    → plan: "pro"
 *     - 10 job matches/day
 *     - Advanced AI resume builder
 *     - Interview missions
 *     - Priority email support
 *
 *   Premium → premiumPlacement: true OR plan: "elite"
 *     - All Plus features
 *     - Dedicated counselor
 *     - Priority outreach
 *     - Recruiter shortlisting
 *     - 1:1 support
 *     - Unlimited AI content generation
 *
 * Usage:
 *   import { requirePlacementPlus, requirePlacementPremium } from "../middleware/placementTier.js";
 *   router.post("/ai-advanced", protect, requirePlacementPlus, handler);
 *   router.post("/recruiter-boost", protect, requirePlacementPremium, handler);
 */

import PlacementProfile from "../models/PlacementProfile.js";

const PLUS_PLANS    = new Set(["pro", "elite"]);
const PREMIUM_PLANS = new Set(["elite"]);

/**
 * Attach placement tier info to req.placementTier.
 * Non-blocking — always calls next(). Use this for feature-gating via conditions.
 */
export const attachPlacementTier = async (req, res, next) => {
  try {
    const userId   = req.user?._id || req.user?.id;
    const userPlan = req.user?.subscriptionPlan || "free";

    let premiumPlacement = false;
    if (userId) {
      const profile = await PlacementProfile.findOne({ userId })
        .select("premiumPlacement")
        .lean();
      premiumPlacement = profile?.premiumPlacement ?? false;
    }

    const isPremium = premiumPlacement || PREMIUM_PLANS.has(userPlan);
    const isPlus    = isPremium || PLUS_PLANS.has(userPlan);

    req.placementTier = {
      plan:             userPlan,
      premiumPlacement,
      isPlus,
      isPremium,
      jobFeedLimit:     isPremium ? 10 : isPlus ? 10 : 5,
      aiContentLimit:   isPremium ? 99 : isPlus ? 5  : 1,  // per day
    };
  } catch {
    req.placementTier = { plan: "free", isPlus: false, isPremium: false, jobFeedLimit: 5, aiContentLimit: 1 };
  }
  next();
};

/**
 * Requires Plus or Premium tier. Returns 403 otherwise.
 */
export const requirePlacementPlus = async (req, res, next) => {
  await attachPlacementTier(req, res, () => {});
  if (!req.placementTier?.isPlus) {
    return res.status(403).json({
      success: false,
      message: "This feature requires a Plus or Premium placement plan.",
      upgradeHint: "Upgrade to Pro or Elite to unlock advanced placement tools.",
      code: "PLACEMENT_PLUS_REQUIRED",
    });
  }
  next();
};

/**
 * Requires Premium placement. Returns 403 otherwise.
 */
export const requirePlacementPremium = async (req, res, next) => {
  await attachPlacementTier(req, res, () => {});
  if (!req.placementTier?.isPremium) {
    return res.status(403).json({
      success: false,
      message: "This feature is exclusive to Premium placement members.",
      upgradeHint: "Activate Premium Placement for dedicated counselor, priority outreach, and recruiter shortlisting.",
      code: "PLACEMENT_PREMIUM_REQUIRED",
    });
  }
  next();
};
