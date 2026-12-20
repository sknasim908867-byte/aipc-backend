import jwt from 'jsonwebtoken';
import Creator from '../models/Creator.js';

/**
 * Protect middleware for Creator Web Portal (/api/v1/creators/*).
 * Validates JWT issued for the `creators` collection and attaches `req.creator`.
 */
export async function protectCreator(req, res, next) {
    try {
        const authHeader = req.headers.authorization || '';
        if (!authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ success: false, message: 'Creator authorization token required.' });
        }

        const token = authHeader.split(' ')[1]?.trim();
        if (!token) {
            return res.status(401).json({ success: false, message: 'Invalid authorization header.' });
        }

        if (!process.env.JWT_SECRET) {
            return res.status(500).json({ success: false, message: 'Server JWT configuration missing.' });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded?.id || decoded?.role !== 'creator') {
            return res.status(403).json({ success: false, message: 'Creator access only.' });
        }

        const creator = await Creator.findById(decoded.id).lean();
        if (!creator) {
            return res.status(401).json({ success: false, message: 'Creator account not found.' });
        }

        if (creator.isActive === false || creator.approvalStatus === 'blocked') {
            const reason = creator.statusReason ? `: ${creator.statusReason}` : '.';
            return res.status(403).json({
                success: false,
                message: `Creator Studio account is blocked${reason}`,
                approvalStatus: 'blocked',
            });
        }

        // Gentle activity timestamp (every ~5 minutes, non-blocking)
        const lastActive = creator.lastActiveAt ? new Date(creator.lastActiveAt).getTime() : 0;
        if (Date.now() - lastActive > 5 * 60 * 1000) {
            Creator.updateOne({ _id: creator._id }, { $set: { lastActiveAt: new Date() } }).catch(() => {});
        }

        req.creator = creator;
        return next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: 'Session expired. Please login again.' });
        }
        return res.status(401).json({ success: false, message: 'Not authorized as creator.' });
    }
}
