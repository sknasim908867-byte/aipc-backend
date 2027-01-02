import mongoose from 'mongoose';
import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorReview from '../models/CreatorReview.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import TeacherPlaylist from '../models/TeacherPlaylist.js';
import CreatorClass from '../models/CreatorClass.js';
import CreatorMaterial from '../models/CreatorMaterial.js';
import { CreatorEnrollment, CreatorOrder, CreatorActivityAlert } from '../models/CreatorCommerce.js';
import { bumpDiscoverCatalogVersion } from '../services/creatorMilestoneService.js';

const VALID_TARGET_TYPES = new Set(['creator', 'exam', 'playlist', 'class', 'material']);
const VALID_FLAG_REASONS = new Set([
    'fake_review',
    'wrong_rating',
    'abusive_language',
    'spam',
    'not_a_student',
    'off_topic',
    'mistake_edit_failed',
    'other',
]);

function emptyRatingStats() {
    return {
        average: 0,
        count: 0,
        distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    };
}

/**
 * Recomputes Google Play-style rating average, count, and 1★→5★ distribution atomically
 * and updates Creator.ratingStats + invalidates the discover catalog cache.
 * Hidden reviews are excluded; visible and pending-flag reviews remain counted until Admin rules.
 */
export async function recalculateCreatorRatingStats(creatorId) {
    const oid = new mongoose.Types.ObjectId(creatorId);
    const agg = await CreatorReview.aggregate([
        {
            $match: {
                creatorId: oid,
                status: { $in: ['visible', 'flagged'] },
            },
        },
        {
            $group: {
                _id: '$rating',
                count: { $sum: 1 },
            },
        },
    ]);

    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let totalCount = 0;
    let totalScore = 0;
    for (const row of agg) {
        const star = Number(row._id);
        const cnt = Number(row.count || 0);
        if (star >= 1 && star <= 5) {
            distribution[star] = cnt;
            totalCount += cnt;
            totalScore += star * cnt;
        }
    }
    const average = totalCount > 0 ? Math.round((totalScore / totalCount) * 10) / 10 : 0;
    const stats = {
        average,
        count: totalCount,
        distribution,
        updatedAt: new Date(),
    };

    await Creator.updateOne({ _id: oid }, { $set: { ratingStats: stats } });
    bumpDiscoverCatalogVersion();
    return stats;
}

async function resolveAndVerifyTarget(targetType, targetId, creator) {
    if (targetType === 'creator') {
        return { ok: true, title: creator?.channelName || creator?.name || '' };
    }
    if (!targetId || !mongoose.isValidObjectId(targetId)) {
        return { ok: false, message: 'A valid targetId belonging to this teacher is required.' };
    }
    const creatorId = creator?._id;
    let doc = null;
    if (targetType === 'exam') {
        doc = await CreatorExam.findOne({ _id: targetId, creatorId }).select('title').lean();
    } else if (targetType === 'playlist') {
        doc = await TeacherPlaylist.findOne({ _id: targetId, creatorId }).select('title').lean();
    } else if (targetType === 'class') {
        doc = await CreatorClass.findOne({ _id: targetId, creatorId }).select('title').lean();
    } else if (targetType === 'material') {
        doc = await CreatorMaterial.findOne({ _id: targetId, creatorId }).select('title').lean();
    }
    if (!doc) {
        return { ok: false, message: `Selected ${targetType} was not found under this teacher.` };
    }
    return { ok: true, title: doc.title || '' };
}

function sanitizeReviewForStudent(doc, userId) {
    if (!doc) return null;
    const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    const flags = Array.isArray(obj.flagRequests) ? obj.flagRequests : [];
    const isMine = Boolean(userId && String(obj.userId) === String(userId));
    return {
        _id: obj._id,
        creatorId: obj.creatorId,
        creatorCode: obj.creatorCode,
        reviewerName: obj.reviewerName,
        reviewerPhoto: obj.reviewerPhoto,
        targetType: obj.targetType,
        targetId: obj.targetId,
        targetTitle: obj.targetTitle,
        rating: obj.rating,
        comment: obj.comment,
        isVerifiedMember: Boolean(obj.isVerifiedMember),
        isVerifiedBuyer: Boolean(obj.isVerifiedBuyer),
        editCount: Number(obj.editCount || 0),
        editedAt: obj.editedAt || null,
        teacherReply: obj.teacherReply || null,
        status: obj.status,
        createdAt: obj.createdAt,
        updatedAt: obj.updatedAt,
        isMine,
        flagCount: flags.length,
        myFlagSubmitted: Boolean(
            userId && flags.some((f) => f.reporterRole === 'student' && String(f.reporterId) === String(userId))
        ),
    };
}

function sanitizeReviewForTeacher(doc, creatorId) {
    if (!doc) return null;
    const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    const flags = Array.isArray(obj.flagRequests) ? obj.flagRequests : [];
    return {
        _id: obj._id,
        creatorId: obj.creatorId,
        creatorCode: obj.creatorCode,
        reviewerName: obj.reviewerName,
        reviewerPhoto: obj.reviewerPhoto,
        targetType: obj.targetType,
        targetId: obj.targetId,
        targetTitle: obj.targetTitle,
        rating: obj.rating,
        comment: obj.comment,
        isVerifiedMember: Boolean(obj.isVerifiedMember),
        isVerifiedBuyer: Boolean(obj.isVerifiedBuyer),
        editCount: Number(obj.editCount || 0),
        editedAt: obj.editedAt || null,
        teacherReply: obj.teacherReply || null,
        status: obj.status,
        adminNote: obj.adminNote || '',
        moderatedAt: obj.moderatedAt || null,
        createdAt: obj.createdAt,
        updatedAt: obj.updatedAt,
        flagCount: flags.length,
        myFlagSubmitted: Boolean(
            creatorId && flags.some((f) => f.reporterRole === 'teacher' && String(f.reporterId) === String(creatorId))
        ),
    };
}

function formatReviewerInfo(user) {
    const name = String(user?.name || user?.fullName || 'Student').trim().slice(0, 120);
    const photo = String(user?.photoUrl || user?.profilePic || user?.profile?.photoUrl || '').trim();
    return { name, photo };
}

// ======================================================================================
// 📱 STUDENT APP REVIEW APIs (`protect`)
// ======================================================================================

export async function appUpsertReview(req, res) {
    try {
        const userId = String(req.user?._id || req.user?.id || '');
        if (!userId) return res.status(401).json({ success: false, message: 'Login required.' });

        const rawCode = String(req.body?.creatorCode || '')
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .trim();
        const rawTargetType = String(req.body?.targetType || 'creator').trim().toLowerCase();
        const targetType = VALID_TARGET_TYPES.has(rawTargetType) ? rawTargetType : 'creator';
        const rawTargetId = req.body?.targetId ? String(req.body.targetId).trim() : '';
        if (targetType !== 'creator' && (!rawTargetId || !mongoose.isValidObjectId(rawTargetId))) {
            return res.status(400).json({ success: false, message: `Valid targetId is required for ${targetType} reviews.` });
        }
        const targetId = targetType !== 'creator' ? new mongoose.Types.ObjectId(rawTargetId) : null;

        const rating = Number(req.body?.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5 stars.' });
        }
        const comment = String(req.body?.comment || '').trim().slice(0, 1200);

        const creator = rawCode
            ? await Creator.findOne({ creatorCode: rawCode, isActive: true }).select('_id creatorCode name channelName').lean()
            : req.body?.creatorId && mongoose.isValidObjectId(req.body.creatorId)
              ? await Creator.findById(req.body.creatorId).select('_id creatorCode name channelName').lean()
              : null;

        if (!creator) {
            return res.status(404).json({ success: false, message: 'Teacher or coaching center not found.' });
        }

        // Verify eligibility: joined member OR attempted exam OR enrolled/purchased item
        const [isMember, hasAttempt, hasEnrollment, hasPaidOrder] = await Promise.all([
            CreatorMembership.exists({ creatorId: creator._id, studentId: userId }),
            CreatorExamResult.exists({ creatorId: creator._id, studentId: userId }),
            CreatorEnrollment.exists({ creatorId: creator._id, userId }),
            CreatorOrder.exists({ creatorId: creator._id, userId, status: 'paid' }),
        ]);

        if (!isMember && !hasAttempt && !hasEnrollment && !hasPaidOrder) {
            return res.status(403).json({
                success: false,
                message: 'Join this coaching center or enroll/attempt a mock test first to leave a verified review.',
            });
        }

        const isVerifiedMember = Boolean(isMember || hasAttempt);
        const isVerifiedBuyer = Boolean(hasPaidOrder);
        const { name: reviewerName, photo: reviewerPhoto } = formatReviewerInfo(req.user);
        const targetCheck = await resolveAndVerifyTarget(targetType, targetId, creator);
        if (!targetCheck.ok) {
            return res.status(404).json({ success: false, message: targetCheck.message });
        }
        const targetTitle = targetCheck.title;

        const filter = { userId, creatorId: creator._id, targetType, targetId };
        const existing = await CreatorReview.findOne(filter);
        let review;
        let isEdit = false;

        if (existing) {
            isEdit = true;
            existing.rating = rating;
            existing.comment = comment;
            existing.reviewerName = reviewerName;
            existing.reviewerPhoto = reviewerPhoto || existing.reviewerPhoto;
            existing.targetTitle = targetTitle || existing.targetTitle;
            existing.isVerifiedMember = existing.isVerifiedMember || isVerifiedMember;
            existing.isVerifiedBuyer = existing.isVerifiedBuyer || isVerifiedBuyer;
            existing.editCount = Number(existing.editCount || 0) + 1;
            existing.editedAt = new Date();
            // Do not allow self-unhiding an admin-hidden review
            if (existing.status === 'hidden') {
                return res.status(403).json({
                    success: false,
                    message: 'This review was hidden by Admin moderation. You can contact support to appeal.',
                });
            }
            review = await existing.save();
        } else {
            review = await CreatorReview.create({
                creatorId: creator._id,
                creatorCode: creator.creatorCode,
                userId,
                reviewerName,
                reviewerPhoto,
                targetType,
                targetId,
                targetTitle,
                rating,
                comment,
                isVerifiedMember,
                isVerifiedBuyer,
                status: 'visible',
            });
        }

        const ratingStats = await recalculateCreatorRatingStats(creator._id);

        return res.status(isEdit ? 200 : 201).json({
            success: true,
            isEdit,
            message: isEdit
                ? 'Your review has been updated!'
                : 'Thank you for rating! Your verified review is now live.',
            review: sanitizeReviewForStudent(review, userId),
            ratingStats,
        });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).json({ success: false, message: 'Duplicate review detected. Please retry.' });
        }
        console.error('❌ [APP UPSERT REVIEW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to submit review.' });
    }
}

export async function appGetCreatorReviews(req, res) {
    try {
        const userId = String(req.user?._id || req.user?.id || '');
        const code = String(req.params.creatorCode || '')
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .trim();

        const creator = await Creator.findOne({ creatorCode: code, isActive: true })
            .select('_id creatorCode name channelName ratingStats')
            .lean();
        if (!creator) {
            return res.status(404).json({ success: false, message: 'Teacher or coaching center not found.' });
        }

        const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
        const limit = Math.min(50, Math.max(1, Math.floor(Number(req.query.limit) || 20)));
        const ratingFilter = Number(req.query.rating);
        const targetType = String(req.query.targetType || '').trim().toLowerCase();
        const sortParam = String(req.query.sort || 'recent').trim().toLowerCase();

        const query = {
            creatorId: creator._id,
            status: { $in: ['visible', 'flagged'] },
        };
        if (ratingFilter >= 1 && ratingFilter <= 5) query.rating = ratingFilter;
        if (VALID_TARGET_TYPES.has(targetType)) query.targetType = targetType;

        const sortMap = {
            recent: { createdAt: -1 },
            highest: { rating: -1, createdAt: -1 },
            lowest: { rating: 1, createdAt: -1 },
        };
        const sortObj = sortMap[sortParam] || sortMap.recent;

        const [reviews, total, myReview, canMember, canAttempt, canEnroll, canBuy] = await Promise.all([
            CreatorReview.find(query)
                .sort(sortObj)
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            CreatorReview.countDocuments(query),
            userId
                ? CreatorReview.findOne({
                      creatorId: creator._id,
                      userId,
                      targetType: 'creator',
                      targetId: null,
                  }).lean()
                : null,
            userId ? CreatorMembership.exists({ creatorId: creator._id, studentId: userId }) : false,
            userId ? CreatorExamResult.exists({ creatorId: creator._id, studentId: userId }) : false,
            userId ? CreatorEnrollment.exists({ creatorId: creator._id, userId }) : false,
            userId ? CreatorOrder.exists({ creatorId: creator._id, userId, status: 'paid' }) : false,
        ]);

        const sanitized = reviews.map((r) => sanitizeReviewForStudent(r, userId));

        const summary = creator.ratingStats && creator.ratingStats.count >= 0
            ? {
                  average: Number(creator.ratingStats.average || 0),
                  count: Number(creator.ratingStats.count || 0),
                  distribution: {
                      1: Number(creator.ratingStats.distribution?.[1] || 0),
                      2: Number(creator.ratingStats.distribution?.[2] || 0),
                      3: Number(creator.ratingStats.distribution?.[3] || 0),
                      4: Number(creator.ratingStats.distribution?.[4] || 0),
                      5: Number(creator.ratingStats.distribution?.[5] || 0),
                  },
              }
            : emptyRatingStats();

        return res.json({
            success: true,
            summary,
            reviews: sanitized,
            myReview: sanitizeReviewForStudent(myReview, userId),
            canReview: Boolean(canMember || canAttempt || canEnroll || canBuy),
            pagination: {
                page,
                limit,
                total,
                pages: Math.max(1, Math.ceil(total / limit)),
            },
        });
    } catch (err) {
        console.error('❌ [APP GET REVIEWS] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load reviews.' });
    }
}

export async function appFlagReview(req, res) {
    try {
        const userId = String(req.user?._id || req.user?.id || '');
        const reviewId = req.params.reviewId;
        if (!mongoose.isValidObjectId(reviewId)) {
            return res.status(400).json({ success: false, message: 'Invalid review ID.' });
        }

        const existing = await CreatorReview.findById(reviewId).select('_id creatorId status userId').lean();
        if (!existing || existing.status === 'hidden') {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }

        // Require relationship with the coaching center OR being the review author to prevent flag raids
        const isAuthor = String(existing.userId) === userId;
        if (!isAuthor) {
            const [isMember, hasAttempt, hasEnroll] = await Promise.all([
                CreatorMembership.exists({ creatorId: existing.creatorId, studentId: userId }),
                CreatorExamResult.exists({ creatorId: existing.creatorId, studentId: userId }),
                CreatorEnrollment.exists({ creatorId: existing.creatorId, userId }),
            ]);
            if (!isMember && !hasAttempt && !hasEnroll) {
                return res.status(403).json({
                    success: false,
                    message: 'Only enrolled students or the review author can flag a review for Admin verification.',
                });
            }
        }

        const rawReason = String(req.body?.reason || 'wrong_rating').trim();
        const reason = VALID_FLAG_REASONS.has(rawReason) ? rawReason : 'other';
        const details = String(req.body?.details || '').trim().slice(0, 600);
        const { name } = formatReviewerInfo(req.user);

        // Atomic push prevents duplicate flags on concurrent submits
        const updated = await CreatorReview.findOneAndUpdate(
            {
                _id: reviewId,
                status: { $ne: 'hidden' },
                flagRequests: { $not: { $elemMatch: { reporterRole: 'student', reporterId: userId } } },
            },
            {
                $push: {
                    flagRequests: {
                        reporterRole: 'student',
                        reporterId: userId,
                        reporterName: name,
                        reason,
                        details,
                        createdAt: new Date(),
                    },
                },
                $set: { status: 'flagged' },
            },
            { new: true }
        ).select('status').lean();

        if (!updated) {
            return res.status(409).json({
                success: false,
                message: 'You have already applied to Admin to review this rating.',
            });
        }

        return res.json({
            success: true,
            message: 'Request submitted to AIPC Admin. Our moderation team will verify and take action.',
            status: updated.status,
        });
    } catch (err) {
        console.error('❌ [APP FLAG REVIEW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to submit removal request.' });
    }
}

// ======================================================================================
// 🧑‍🏫 TEACHER PORTAL REVIEW APIs (`protectCreator`)
// ======================================================================================

export async function teacherGetReviews(req, res) {
    try {
        const creatorId = req.creator._id;
        const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
        const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 25)));
        const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
        const ratingFilter = Number(req.query.rating);

        const query = { creatorId };
        if (['visible', 'flagged', 'hidden'].includes(statusFilter)) {
            query.status = statusFilter;
        }
        if (ratingFilter >= 1 && ratingFilter <= 5) {
            query.rating = ratingFilter;
        }

        const [creatorDoc, reviews, total, flaggedCount, hiddenCount] = await Promise.all([
            Creator.findById(creatorId).select('ratingStats').lean(),
            CreatorReview.find(query)
                .sort({ status: 1, createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            CreatorReview.countDocuments(query),
            CreatorReview.countDocuments({ creatorId, status: 'flagged' }),
            CreatorReview.countDocuments({ creatorId, status: 'hidden' }),
        ]);

        const summary = creatorDoc?.ratingStats
            ? {
                  average: Number(creatorDoc.ratingStats.average || 0),
                  count: Number(creatorDoc.ratingStats.count || 0),
                  distribution: {
                      1: Number(creatorDoc.ratingStats.distribution?.[1] || 0),
                      2: Number(creatorDoc.ratingStats.distribution?.[2] || 0),
                      3: Number(creatorDoc.ratingStats.distribution?.[3] || 0),
                      4: Number(creatorDoc.ratingStats.distribution?.[4] || 0),
                      5: Number(creatorDoc.ratingStats.distribution?.[5] || 0),
                  },
              }
            : emptyRatingStats();

        return res.json({
            success: true,
            summary: { ...summary, flaggedCount, hiddenCount },
            reviews: reviews.map((r) => sanitizeReviewForTeacher(r, creatorId)),
            pagination: {
                page,
                limit,
                total,
                pages: Math.max(1, Math.ceil(total / limit)),
            },
        });
    } catch (err) {
        console.error('❌ [TEACHER GET REVIEWS] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load student reviews.' });
    }
}

export async function teacherReplyReview(req, res) {
    try {
        const reviewId = req.params.reviewId;
        if (!mongoose.isValidObjectId(reviewId)) {
            return res.status(400).json({ success: false, message: 'Invalid review ID.' });
        }
        const text = String(req.body?.text || '').trim().slice(0, 800);
        if (!text) {
            return res.status(400).json({ success: false, message: 'Reply message cannot be empty.' });
        }

        const review = await CreatorReview.findOneAndUpdate(
            { _id: reviewId, creatorId: req.creator._id },
            {
                $set: {
                    teacherReply: {
                        text,
                        repliedAt: new Date(),
                        repliedBy: req.creator.channelName || req.creator.name || 'Teacher',
                    },
                },
            },
            { new: true }
        ).lean();

        if (!review) {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }
        return res.json({ success: true, message: 'Reply published!', review: sanitizeReviewForTeacher(review, req.creator._id) });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to post reply.' });
    }
}

export async function teacherFlagReview(req, res) {
    try {
        const reviewId = req.params.reviewId;
        if (!mongoose.isValidObjectId(reviewId)) {
            return res.status(400).json({ success: false, message: 'Invalid review ID.' });
        }
        const existing = await CreatorReview.findOne({ _id: reviewId, creatorId: req.creator._id }).select('status').lean();
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }
        if (existing.status === 'hidden') {
            return res.status(400).json({ success: false, message: 'This review is already hidden by Admin.' });
        }

        const rawReason = String(req.body?.reason || 'fake_review').trim();
        const reason = VALID_FLAG_REASONS.has(rawReason) ? rawReason : 'other';
        const details = String(req.body?.details || '').trim().slice(0, 600);
        if (details.length < 5) {
            return res.status(400).json({
                success: false,
                message: 'Please provide a brief reason (at least 5 characters) for Admin review.',
            });
        }

        const reporterId = String(req.creator._id);
        const updated = await CreatorReview.findOneAndUpdate(
            {
                _id: reviewId,
                creatorId: req.creator._id,
                status: { $ne: 'hidden' },
                flagRequests: { $not: { $elemMatch: { reporterRole: 'teacher', reporterId } } },
            },
            {
                $push: {
                    flagRequests: {
                        reporterRole: 'teacher',
                        reporterId,
                        reporterName: req.creator.channelName || req.creator.name || 'Teacher',
                        reason,
                        details,
                        createdAt: new Date(),
                    },
                },
                $set: { status: 'flagged' },
            },
            { new: true }
        ).lean();

        if (!updated) {
            return res.status(409).json({
                success: false,
                message: 'Removal request for this review is already pending with Admin.',
            });
        }

        return res.json({
            success: true,
            message: 'Dispute submitted to AIPC Admin for removal verification.',
            review: sanitizeReviewForTeacher(updated, req.creator._id),
        });
    } catch (err) {
        console.error('❌ [TEACHER FLAG REVIEW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to submit dispute.' });
    }
}

// ======================================================================================
// 🛡️ ADMIN REVIEW & DISPUTE MODERATION APIs (`protectAdmin` + `moderation`)
// ======================================================================================

export async function adminListCreatorReviews(req, res) {
    try {
        const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
        const search = String(req.query.search || '').trim();
        const creatorId = req.query.creatorId;
        const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
        const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 40)));

        const query = {};
        if (['flagged', 'visible', 'hidden'].includes(statusFilter)) {
            query.status = statusFilter;
        }
        if (creatorId && mongoose.isValidObjectId(creatorId)) {
            query.creatorId = new mongoose.Types.ObjectId(creatorId);
        }
        if (search) {
            const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query.$or = [
                { creatorCode: new RegExp(safe, 'i') },
                { reviewerName: new RegExp(safe, 'i') },
                { comment: new RegExp(safe, 'i') },
                { targetTitle: new RegExp(safe, 'i') },
            ];
        }

        const [reviews, total, flaggedCount, hiddenCount, visibleCount] = await Promise.all([
            CreatorReview.find(query)
                .populate('creatorId', 'name channelName creatorCode orgType ratingStats isVerified')
                .sort({ status: 1, updatedAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            CreatorReview.countDocuments(query),
            CreatorReview.countDocuments({ status: 'flagged' }),
            CreatorReview.countDocuments({ status: 'hidden' }),
            CreatorReview.countDocuments({ status: 'visible' }),
        ]);

        return res.json({
            success: true,
            counts: {
                flagged: flaggedCount,
                hidden: hiddenCount,
                visible: visibleCount,
                total: flaggedCount + hiddenCount + visibleCount,
            },
            reviews,
            pagination: {
                page,
                limit,
                total,
                pages: Math.max(1, Math.ceil(total / limit)),
            },
        });
    } catch (err) {
        console.error('❌ [ADMIN LIST REVIEWS] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load creator reviews.' });
    }
}

export async function adminModerateCreatorReview(req, res) {
    try {
        const reviewId = req.params.reviewId;
        if (!mongoose.isValidObjectId(reviewId)) {
            return res.status(400).json({ success: false, message: 'Invalid review ID.' });
        }

        const action = String(req.body?.action || '').trim().toLowerCase();
        if (!['keep', 'hide', 'restore', 'delete'].includes(action)) {
            return res.status(400).json({
                success: false,
                message: 'Action must be one of: keep, hide, restore, delete.',
            });
        }
        const adminNote = String(req.body?.adminNote || '').trim().slice(0, 600);
        const moderatedBy = req.admin?.email || req.user?.email || 'Admin';

        const review = await CreatorReview.findById(reviewId);
        if (!review) {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }

        const creatorId = review.creatorId;
        let updatedReview = null;

        if (action === 'delete') {
            await CreatorReview.deleteOne({ _id: review._id });
        } else {
            if (action === 'keep' || action === 'restore') {
                review.status = 'visible';
            } else if (action === 'hide') {
                review.status = 'hidden';
            }
            review.adminNote = adminNote;
            review.moderatedBy = moderatedBy;
            review.moderatedAt = new Date();
            updatedReview = await review.save();
        }

        const ratingStats = await recalculateCreatorRatingStats(creatorId);

        const titleMap = {
            keep: 'Review Flag Dismissed (Kept)',
            hide: 'Flagged Review Removed by Admin',
            restore: 'Review Restored by Admin',
            delete: 'Flagged Review Permanently Deleted',
        };
        void CreatorActivityAlert.create({
            creatorId,
            type: 'review_moderation',
            title: titleMap[action] || 'Review Moderated',
            message: adminNote || `Admin completed moderation (${action}) on a ${review.rating}★ review by ${review.reviewerName}.`,
            meta: { reviewId: String(review._id), action },
        }).catch(() => {});

        return res.json({
            success: true,
            message: `${titleMap[action]}. Rating recalculated (${ratingStats.average}★ from ${ratingStats.count} reviews).`,
            review: updatedReview,
            ratingStats,
        });
    } catch (err) {
        console.error('❌ [ADMIN MODERATE REVIEW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to moderate review.' });
    }
}
