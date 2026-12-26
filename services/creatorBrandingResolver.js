import mongoose from 'mongoose';
import Creator from '../models/Creator.js';
import User from '../models/userModel.js';

export const CREATOR_BRANDING_SELECT =
    'name channelName creatorCode avatarUrl orgType tagline defaultExamInstructions brandColor isVerified';

export function normalizeCreatorBranding(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const channelName = String(raw.channelName || '').trim();
    const creatorName = String(raw.creatorName || raw.name || '').trim();
    const creatorCode = String(raw.creatorCode || '').trim().toUpperCase();
    const avatarUrl = String(raw.avatarUrl || raw.logoUrl || '').trim();
    const orgType = ['coaching', 'school', 'college', 'youtuber', 'educator'].includes(raw.orgType)
        ? raw.orgType
        : 'educator';
    const tagline = String(raw.tagline || '').trim();
    const defaultExamInstructions = String(raw.defaultExamInstructions || raw.examInstructions || '')
        .trim()
        .slice(0, 3000);
    const brandColor = /^#[0-9a-fA-F]{6}$/.test(String(raw.brandColor || ''))
        ? String(raw.brandColor)
        : '#0F62FE';
    const isVerified = Boolean(raw.isVerified);
    const rawId = raw.creatorId || raw._id || null;
    const creatorId = rawId && mongoose.isValidObjectId(rawId) ? rawId : null;

    if (!channelName && !creatorName && !creatorCode) {
        return null;
    }

    return {
        creatorId,
        creatorCode,
        channelName: channelName || creatorName || creatorCode,
        creatorName: creatorName || channelName,
        avatarUrl,
        orgType,
        tagline,
        defaultExamInstructions,
        brandColor,
        isVerified,
    };
}

export async function resolveCreatorBrandingForBankOrExam({
    bankDoc = null,
    examDoc = null,
    creatorId = null,
    creatorCode = '',
    explicitBranding = null,
} = {}) {
    try {
        // 1. Direct Creator reference (check populated object before extracting ObjectId)
        const populatedCreatorObj = [
            creatorId,
            examDoc?.creatorId,
            bankDoc?.creatorId,
            explicitBranding,
        ].find((v) => v && typeof v === 'object' && (v.channelName || v.name));

        if (populatedCreatorObj) {
            const direct = normalizeCreatorBranding(populatedCreatorObj);
            if (direct) return direct;
        }

        const directCreatorId =
            creatorId?._id ||
            creatorId ||
            examDoc?.creatorId?._id ||
            examDoc?.creatorId ||
            bankDoc?.creatorId?._id ||
            bankDoc?.creatorId ||
            null;

        if (directCreatorId && mongoose.isValidObjectId(directCreatorId) && mongoose.connection?.readyState === 1) {
            const creator = await Creator.findOne({
                _id: directCreatorId,
                isActive: true,
                approvalStatus: { $ne: 'blocked' },
            })
                .select(CREATOR_BRANDING_SELECT)
                .lean();
            const normalized = normalizeCreatorBranding(creator);
            if (normalized) return normalized;
        }

        // 2. Creator code reference
        const rawCode = String(
            creatorCode ||
            examDoc?.creatorCode ||
            bankDoc?.creatorCode ||
            explicitBranding?.creatorCode ||
            ''
        )
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .trim();

        if (rawCode && mongoose.connection?.readyState === 1) {
            const creator = await Creator.findOne({
                creatorCode: rawCode,
                isActive: true,
                approvalStatus: { $ne: 'blocked' },
            })
                .select(CREATOR_BRANDING_SELECT)
                .lean();
            const normalized = normalizeCreatorBranding(creator);
            if (normalized) return normalized;
        }

        // 3. Embedded/pre-attached branding snapshot
        const preAttached = normalizeCreatorBranding(
            explicitBranding ||
            examDoc?.creatorBranding ||
            examDoc?.creator ||
            bankDoc?.creatorBranding ||
            bankDoc?.creator ||
            (rawCode ? { creatorCode: rawCode } : null)
        );
        if (preAttached) return preAttached;

        // 4. Match bank/exam owner's User account email to an active Creator account
        const ownerUserId =
            bankDoc?.createdBy?._id ||
            bankDoc?.createdBy ||
            bankDoc?.user?._id ||
            bankDoc?.user ||
            examDoc?.createdBy?._id ||
            examDoc?.createdBy ||
            null;

        if (ownerUserId && mongoose.isValidObjectId(ownerUserId) && mongoose.connection?.readyState === 1) {
            let ownerEmail = bankDoc?.createdBy?.email || examDoc?.createdBy?.email || '';
            if (!ownerEmail) {
                const ownerUser = await User.findById(ownerUserId)
                    .select('email')
                    .lean();
                ownerEmail = ownerUser?.email || '';
            }
            if (ownerEmail) {
                const creator = await Creator.findOne({
                    email: String(ownerEmail).trim().toLowerCase(),
                    isActive: true,
                    approvalStatus: { $ne: 'blocked' },
                })
                    .select(CREATOR_BRANDING_SELECT)
                    .lean();
                const normalized = normalizeCreatorBranding(creator);
                if (normalized) return normalized;
            }
        }

        return null;
    } catch {
        return normalizeCreatorBranding(explicitBranding);
    }
}
