import mongoose from 'mongoose';
import KbcLadderWinner from '../models/kbcLadderWinnerModel.js';
import { logAdminAction } from '../services/adminAuditLog.js';

/**
 * GET /admin/kbc-winners?status=pending|verified|rejected|all&page=&limit=
 */
export const listKbcWinners = async (req, res) => {
    try {
        const qStatus = typeof req.query.status === 'string' ? req.query.status : 'all';
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
        const filter = {};
        if (['pending', 'verified', 'rejected'].includes(qStatus)) {
            filter.verificationStatus = qStatus;
        }
        const skip = (page - 1) * limit;
        const [items, total] = await Promise.all([
            KbcLadderWinner.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate('userId', 'name photoUrl userId email')
                .populate('verifiedBy', 'name email')
                .lean(),
            KbcLadderWinner.countDocuments(filter),
        ]);
        return res.json({ success: true, items, total, page, limit });
    } catch (err) {
        console.error('[admin/kbc-winners]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

/**
 * PATCH /admin/kbc-winners/:id
 * Body: { verificationStatus: 'pending'|'verified'|'rejected', adminNote?: string }
 */
export const patchKbcWinner = async (req, res) => {
    try {
        const { id } = req.params;
        const { verificationStatus, adminNote } = req.body || {};
        if (!['verified', 'rejected', 'pending'].includes(verificationStatus)) {
            return res.status(400).json({ success: false, message: 'Invalid verificationStatus.' });
        }
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid id.' });
        }
        const adminOid = req.user._id || req.user.id;
        const note =
            typeof adminNote === 'string' ? adminNote.trim().slice(0, 500) : undefined;

        const $set = {
            verificationStatus,
            ...(note !== undefined ? { adminNote: note || '' } : {}),
        };
        if (verificationStatus === 'verified') {
            $set.verifiedAt = new Date();
            $set.verifiedBy = adminOid;
        } else if (verificationStatus === 'rejected') {
            $set.verifiedAt = null;
            $set.verifiedBy = adminOid;
        } else {
            $set.verifiedAt = null;
            $set.verifiedBy = null;
        }

        const doc = await KbcLadderWinner.findByIdAndUpdate(id, { $set }, { new: true })
            .populate('userId', 'name photoUrl userId email')
            .populate('verifiedBy', 'name email')
            .lean();

        if (!doc) {
            return res.status(404).json({ success: false, message: 'Not found.' });
        }

        logAdminAction(req, 'KBC_WINNER_REVIEW', {
            winnerId: id,
            status: verificationStatus,
        });

        return res.json({ success: true, item: doc });
    } catch (err) {
        console.error('[admin/kbc-winners PATCH]', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};
