/**
 * =============================================================================
 * Teacher Playlists (Secret No-Copy YouTube), Special Classes, Gzip R2 Notes,
 * Paid Mock Exams, Growth Milestone Targets (₹500 → ₹5,00,000), 30-Day Settlement,
 * 5% Withdrawal Fee, 16-20 Business Day Payouts, Unlimited Free Playlists & Engagement Analytics
 * =============================================================================
 */

import Creator from '../models/Creator.js';
import CreatorClass from '../models/CreatorClass.js';
import CreatorClassDoubt from '../models/CreatorClassDoubt.js';
import CreatorMaterial from '../models/CreatorMaterial.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorKyc from '../models/CreatorKyc.js';
import CreatorPlatformConfig from '../models/CreatorPlatformConfig.js';
import TeacherPlaylist from '../models/TeacherPlaylist.js';
import {
    CreatorActivityAlert,
    CreatorContentView,
    CreatorEarningLedger,
    CreatorEnrollment,
    CreatorOrder,
    CreatorPayoutRequest,
} from '../models/CreatorCommerce.js';
import {
    getRazorpayConfig,
    verifyRazorpayPaymentSignature,
} from '../services/razorpayService.js';
import {
    addBusinessDays,
    bumpDiscoverCatalogVersion,
    calculateSaleSplit,
    calculateTargetProfitability,
    calculateWithdrawalSplit,
    evaluateAllDueSettlements,
    evaluateAndReleaseSettledEarnings,
    extractYouTubePlaylistId,
    extractYouTubeVideoId,
    fetchYouTubePlaylistEntries,
    getMonetizationConfig,
    getTeacherMilestoneSnapshot,
    invalidateMonetizationConfigCache,
    invalidateSettlementCheckCooldown,
    normalizeMonetizationConfig,
    notifyTeacherActivity,
} from '../services/creatorMilestoneService.js';
import { invalidate as invalidateSuperCache } from '../middleware/superCache.js';
import {
    deleteMaterialFromR2,
    fetchDecompressedMaterialFromR2,
    uploadCompressedMaterialToR2,
} from '../services/creatorMaterialR2Service.js';

function isValidObjectId(id) {
    return typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);
}

function getCreatorId(req) {
    return req.creator?._id || req.creator?.id;
}

function getStudentId(req) {
    return String(req.user?.id || req.user?._id || '');
}

function getAdminActor(req) {
    return String(req.user?.email || req.user?.name || req.user?.id || req.user?._id || 'admin');
}

function getStudentDisplay(req) {
    const name = String(req.user?.name || req.user?.fullName || 'Student').trim().slice(0, 60);
    const email = String(req.user?.email || '').trim();
    const maskedEmail = email ? email.replace(/^(.{2}).+(@.+)$/, '$1***$2') : '';
    return { name, email, maskedEmail };
}

function sanitizeTags(raw) {
    if (Array.isArray(raw)) {
        return raw.map((t) => String(t).trim()).filter(Boolean).slice(0, 12);
    }
    return String(raw || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 12);
}

function parseLessonInput(raw = {}, idx = 0) {
    const title = String(raw.title || `Lesson ${idx + 1}`).trim().slice(0, 180);
    const youtubeUrl = String(raw.youtubeUrl || raw.url || '').trim();
    const videoId = extractYouTubeVideoId(youtubeUrl);
    if (!videoId) {
        return { error: `Lesson ${idx + 1}: enter a valid YouTube unlisted/shared video link.` };
    }
    if (title.length < 2) {
        return { error: `Lesson ${idx + 1}: title must be at least 2 characters.` };
    }
    return {
        lesson: {
            title,
            description: String(raw.description || '').trim().slice(0, 1500),
            youtubeUrl,
            youtubeVideoId: videoId,
            thumbnailUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
            durationLabel: String(raw.durationLabel || '').trim().slice(0, 40),
            isPreviewFree: Boolean(raw.isPreviewFree),
            sortOrder: Number.isFinite(Number(raw.sortOrder)) ? Number(raw.sortOrder) : idx,
        },
    };
}

function redactSecretThumbnail(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    // Redact raw YouTube thumbnail URLs in student payloads so unlisted video IDs never leak
    if (/^https?:\/\/(img\.youtube\.com|i\.ytimg\.com)\/vi\//i.test(s)) {
        return '';
    }
    return s;
}

function sanitizePlaylistForStudent(p, enrolledSet) {
    const rawLessons = Array.isArray(p.lessons) ? p.lessons : [];
    const hasAccess = Boolean(p.isFree) || enrolledSet.has(`playlist:${String(p._id)}`);
    return {
        _id: p._id,
        creatorId: p.creatorId,
        creatorCode: p.creatorCode,
        title: p.title,
        description: p.description,
        thumbnailUrl: redactSecretThumbnail(p.thumbnailUrl),
        examTag: p.examTag,
        subject: p.subject,
        language: p.language,
        targetBatch: p.targetBatch,
        isFree: p.isFree,
        priceInr: p.priceInr,
        allowDoubts: p.allowDoubts,
        noCopyProtected: p.noCopyProtected !== false,
        lessonsCount: p.lessonsCount || rawLessons.length,
        enrolledCount: p.enrolledCount || 0,
        viewsCount: p.viewsCount || 0,
        doubtCount: p.doubtCount || 0,
        createdAt: p.createdAt,
        hasAccess,
        // NEVER include youtubeUrl or youtubeVideoId in student list payloads
        lessons: rawLessons.map((l, idx) => ({
            _id: l._id,
            title: l.title,
            description: l.description,
            thumbnailUrl: redactSecretThumbnail(l.thumbnailUrl),
            durationLabel: l.durationLabel,
            isPreviewFree: Boolean(l.isPreviewFree),
            sortOrder: l.sortOrder ?? idx,
            canWatch: hasAccess || Boolean(l.isPreviewFree),
        })),
    };
}

// =============================================================================
// 0. TEACHER PORTAL — SECRET PLAYLISTS (FREE / PAID, NO-COPY YOUTUBE)
// =============================================================================

export async function teacherListPlaylists(req, res) {
    try {
        const items = await TeacherPlaylist.find({ creatorId: getCreatorId(req) })
            .select('+lessons.youtubeUrl +lessons.youtubeVideoId')
            .sort({ createdAt: -1 })
            .lean();
        return res.json({ success: true, items });
    } catch (err) {
        console.error('[creatorCommerce] teacherListPlaylists:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load playlists.' });
    }
}

export async function teacherImportYouTubePlaylistLinks(req, res) {
    try {
        const rawUrl = String(req.body?.playlistUrl || '').trim();
        const listId = extractYouTubePlaylistId(rawUrl);
        if (!listId) {
            return res.status(400).json({
                success: false,
                message: 'Paste a valid YouTube playlist URL (with ?list=...) or paste individual video links below.',
            });
        }
        const entries = await fetchYouTubePlaylistEntries(listId, 50);
        if (entries.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'No accessible videos found on that playlist URL (private playlists cannot be read externally — paste individual unlisted video links instead).',
            });
        }
        return res.json({ success: true, entries });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Could not import YouTube playlist.' });
    }
}

export async function teacherCreatePlaylist(req, res) {
    try {
        const creatorId = getCreatorId(req);
        const body = req.body || {};
        const title = String(body.title || '').trim();
        if (title.length < 3) {
            return res.status(400).json({ success: false, message: 'Playlist title must be at least 3 characters.' });
        }

        const isFree = Boolean(body.isFree !== false && !(Number(body.priceInr) > 0));
        const priceInr = isFree ? 0 : Math.min(50000, Math.max(10, Math.round(Number(body.priceInr) || 0)));

        const rawLessons = Array.isArray(body.lessons) ? body.lessons : [];
        const lessons = [];
        for (let i = 0; i < rawLessons.length; i++) {
            const parsed = parseLessonInput(rawLessons[i], i);
            if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
            lessons.push(parsed.lesson);
        }

        const [cfg, creator] = await Promise.all([
            getMonetizationConfig(),
            Creator.findById(creatorId).select('wallet').lean(),
        ]);
        const milestone = getTeacherMilestoneSnapshot(
            creator?.wallet?.totalGrossSalesPaise || 0,
            cfg,
            creator?.wallet?.settledGrossSalesPaise || 0,
            creator?.wallet?.claimedTargetIds || []
        );
        const effectiveFreePlaylistLimit = cfg.freePlaylistLimit + (milestone.bonusFreeSlots || 0);

        if (isFree && cfg.freePlaylistLimit > 0) {
            const freeCount = await TeacherPlaylist.countDocuments({ creatorId, isFree: true, status: { $ne: 'archived' } });
            if (freeCount >= effectiveFreePlaylistLimit) {
                return res.status(403).json({
                    success: false,
                    code: 'FREE_LIMIT_REACHED',
                    message: `Free playlist limit (${effectiveFreePlaylistLimit}) reached. Make this playlist Paid or reach the next Target to unlock extra free slots!`,
                });
            }
        }
        if (isFree && cfg.freeVideosPerPlaylistLimit > 0 && lessons.length > cfg.freeVideosPerPlaylistLimit) {
            return res.status(403).json({
                success: false,
                code: 'FREE_VIDEO_LIMIT_REACHED',
                message: `Free playlists can have up to ${cfg.freeVideosPerPlaylistLimit} videos. Make this playlist Paid for unlimited lessons!`,
            });
        }

        const doc = await TeacherPlaylist.create({
            creatorId,
            creatorCode: req.creator.creatorCode,
            title: title.slice(0, 180),
            description: String(body.description || '').trim().slice(0, 2500),
            thumbnailUrl: String(body.thumbnailUrl || '').trim() || lessons[0]?.thumbnailUrl || '',
            examTag: String(body.examTag || 'General').trim().slice(0, 80),
            subject: String(body.subject || 'General').trim().slice(0, 80),
            language: String(body.language || 'Bengali').trim().slice(0, 40),
            targetBatch: String(body.targetBatch || '').trim().slice(0, 100),
            isFree,
            priceInr,
            allowDoubts: body.allowDoubts !== false,
            noCopyProtected: true,
            lessons,
            status: ['draft', 'published', 'archived'].includes(body.status) ? body.status : 'published',
        });

        await Creator.updateOne({ _id: creatorId }, { $inc: { 'stats.totalPlaylists': 1 } }).catch(() => {});
        bumpDiscoverCatalogVersion();
        return res.status(201).json({ success: true, item: doc });
    } catch (err) {
        console.error('[creatorCommerce] teacherCreatePlaylist:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not create playlist.' });
    }
}

export async function teacherUpdatePlaylist(req, res) {
    try {
        const creatorId = getCreatorId(req);
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const existing = await TeacherPlaylist.findOne({ _id: req.params.id, creatorId }).select('+lessons.youtubeUrl +lessons.youtubeVideoId');
        if (!existing) return res.status(404).json({ success: false, message: 'Playlist not found.' });

        const body = req.body || {};
        if (typeof body.title === 'string' && body.title.trim().length >= 3) existing.title = body.title.trim().slice(0, 180);
        if (typeof body.description === 'string') existing.description = body.description.trim().slice(0, 2500);
        if (typeof body.examTag === 'string') existing.examTag = body.examTag.trim().slice(0, 80);
        if (typeof body.subject === 'string') existing.subject = body.subject.trim().slice(0, 80);
        if (typeof body.language === 'string') existing.language = body.language.trim().slice(0, 40);
        if (typeof body.targetBatch === 'string') existing.targetBatch = body.targetBatch.trim().slice(0, 100);
        if (typeof body.allowDoubts === 'boolean') existing.allowDoubts = body.allowDoubts;
        if (['draft', 'published', 'archived'].includes(body.status)) existing.status = body.status;

        if (Array.isArray(body.lessons)) {
            const nextLessons = [];
            for (let i = 0; i < body.lessons.length; i++) {
                const parsed = parseLessonInput(body.lessons[i], i);
                if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
                nextLessons.push(parsed.lesson);
            }
            existing.lessons = nextLessons;
        }

        const wasFree = existing.isFree;
        if (typeof body.isFree === 'boolean' || body.priceInr !== undefined) {
            const p = Number(body.priceInr || 0);
            existing.isFree = body.isFree === true || p <= 0;
            existing.priceInr = existing.isFree ? 0 : Math.min(50000, Math.max(10, Math.round(p)));
        }

        const cfg = await getMonetizationConfig();
        if (existing.isFree) {
            if (wasFree === false && cfg.freePlaylistLimit > 0) {
                const freeCount = await TeacherPlaylist.countDocuments({
                    creatorId,
                    isFree: true,
                    status: { $ne: 'archived' },
                    _id: { $ne: existing._id },
                });
                if (freeCount >= cfg.freePlaylistLimit) {
                    return res.status(403).json({
                        success: false,
                        code: 'FREE_LIMIT_REACHED',
                        message: `Free playlist limit (${cfg.freePlaylistLimit}) reached.`,
                    });
                }
            }
            if (cfg.freeVideosPerPlaylistLimit > 0 && existing.lessons.length > cfg.freeVideosPerPlaylistLimit) {
                return res.status(403).json({
                    success: false,
                    code: 'FREE_VIDEO_LIMIT_REACHED',
                    message: `Free playlists allow up to ${cfg.freeVideosPerPlaylistLimit} videos. Set a price to add unlimited lessons!`,
                });
            }
        }

        await existing.save();
        return res.json({ success: true, item: existing });
    } catch (err) {
        console.error('[creatorCommerce] teacherUpdatePlaylist:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not update playlist.' });
    }
}

export async function teacherAddPlaylistLesson(req, res) {
    try {
        const creatorId = getCreatorId(req);
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const playlist = await TeacherPlaylist.findOne({ _id: req.params.id, creatorId }).select('+lessons.youtubeUrl +lessons.youtubeVideoId');
        if (!playlist) return res.status(404).json({ success: false, message: 'Playlist not found.' });

        const rawItems = Array.isArray(req.body?.lessons) ? req.body.lessons : [req.body || {}];
        const parsedLessons = [];
        for (let i = 0; i < rawItems.length; i++) {
            const parsed = parseLessonInput(rawItems[i], playlist.lessons.length + i);
            if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
            parsedLessons.push(parsed.lesson);
        }

        const cfg = await getMonetizationConfig();
        if (playlist.isFree && cfg.freeVideosPerPlaylistLimit > 0) {
            if (playlist.lessons.length + parsedLessons.length > cfg.freeVideosPerPlaylistLimit) {
                return res.status(403).json({
                    success: false,
                    code: 'FREE_VIDEO_LIMIT_REACHED',
                    message: `Free playlist limit is ${cfg.freeVideosPerPlaylistLimit} videos. Set a price on this playlist to add more!`,
                });
            }
        }

        playlist.lessons.push(...parsedLessons);
        await playlist.save();
        return res.status(201).json({ success: true, item: playlist });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Could not add lesson to playlist.' });
    }
}

export async function teacherDeletePlaylistLesson(req, res) {
    try {
        const creatorId = getCreatorId(req);
        if (!isValidObjectId(req.params.id) || !isValidObjectId(req.params.lessonId)) {
            return res.status(400).json({ success: false, message: 'Invalid ID.' });
        }
        const playlist = await TeacherPlaylist.findOne({ _id: req.params.id, creatorId }).select('+lessons.youtubeUrl +lessons.youtubeVideoId');
        if (!playlist) return res.status(404).json({ success: false, message: 'Playlist not found.' });

        playlist.lessons = playlist.lessons.filter((l) => String(l._id) !== String(req.params.lessonId));
        await playlist.save();
        return res.json({ success: true, item: playlist });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not remove lesson.' });
    }
}

export async function teacherDeletePlaylist(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const deleted = await TeacherPlaylist.findOneAndDelete({ _id: req.params.id, creatorId: getCreatorId(req) });
        if (!deleted) return res.status(404).json({ success: false, message: 'Playlist not found.' });
        return res.json({ success: true, message: 'Playlist removed.' });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not delete playlist.' });
    }
}

export async function teacherListPlaylistDoubts(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const pl = await TeacherPlaylist.findOne({ _id: req.params.id, creatorId: getCreatorId(req) }).select('_id title').lean();
        if (!pl) return res.status(404).json({ success: false, message: 'Playlist not found.' });
        const doubts = await CreatorClassDoubt.find({ playlistId: pl._id }).sort({ isPinned: -1, createdAt: -1 }).limit(200).lean();
        return res.json({ success: true, playlistTitle: pl.title, doubts });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load playlist doubts.' });
    }
}

export async function teacherReplyPlaylistDoubt(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const pl = await TeacherPlaylist.findOne({ _id: req.params.id, creatorId: getCreatorId(req) }).select('_id').lean();
        if (!pl) return res.status(404).json({ success: false, message: 'Playlist not found.' });
        const message = String(req.body?.message || '').trim();
        if (message.length < 2) return res.status(400).json({ success: false, message: 'Reply is too short.' });

        const doubt = await CreatorClassDoubt.create({
            playlistId: pl._id,
            lessonId: isValidObjectId(req.body?.lessonId) ? req.body.lessonId : null,
            creatorId: getCreatorId(req),
            authorName: req.creator.channelName || req.creator.name || 'Teacher',
            authorRole: 'teacher',
            message: message.slice(0, 1000),
            parentId: isValidObjectId(req.body?.parentId) ? req.body.parentId : null,
        });
        if (isValidObjectId(req.body?.parentId)) {
            await CreatorClassDoubt.updateOne({ _id: req.body.parentId, playlistId: pl._id }, { $set: { isResolved: true } }).catch(() => {});
        }
        await TeacherPlaylist.updateOne({ _id: pl._id }, { $inc: { doubtCount: 1 } }).catch(() => {});
        return res.status(201).json({ success: true, doubt });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not post reply.' });
    }
}

export async function teacherPreviewFeeSplit(req, res) {
    try {
        const priceInr = Math.max(0, Number(req.query?.priceInr ?? req.body?.priceInr ?? 0));
        const grossAmountPaise = Math.round(priceInr * 100);
        const [cfg, creator] = await Promise.all([
            getMonetizationConfig(),
            Creator.findById(getCreatorId(req)).select('wallet').lean(),
        ]);
        const saleSplit = calculateSaleSplit({
            grossAmountPaise,
            cumulativeGrossPaise: creator?.wallet?.totalGrossSalesPaise || 0,
            monetizationConfig: cfg,
        });
        const withdrawSplit = calculateWithdrawalSplit({
            amountPaise: saleSplit.teacherEarningPaise,
            monetizationConfig: cfg,
        });
        return res.json({
            success: true,
            priceInr,
            saleSplit,
            withdrawSplit,
            config: {
                platformFeePct: saleSplit.platformFeePct,
                razorpayGatewayFeePct: cfg.razorpayGatewayFeePct,
                razorpayGatewayGstPct: cfg.razorpayGatewayGstPct,
                gstOnPlatformFeePct: cfg.gstOnPlatformFeePct,
                withdrawalFeePct: cfg.withdrawalFeePct,
                settlementDays: cfg.settlementDays,
                minPayoutInr: cfg.minPayoutInr,
                payoutMinBusinessDays: cfg.payoutMinBusinessDays,
                payoutMaxBusinessDays: cfg.payoutMaxBusinessDays,
            },
        });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not preview fee split.' });
    }
}

// =============================================================================
// 1. TEACHER PORTAL — SPECIAL CLASSES CRUD & DOUBT REPLIES
// =============================================================================

export async function teacherListClasses(req, res) {
    try {
        const items = await CreatorClass.find({ creatorId: getCreatorId(req) })
            .select('+youtubeUrl +youtubeVideoId')
            .sort({ createdAt: -1 })
            .lean();
        return res.json({ success: true, items });
    } catch (err) {
        console.error('[creatorCommerce] teacherListClasses:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load classes.' });
    }
}

export async function teacherCreateClass(req, res) {
    try {
        const creatorId = getCreatorId(req);
        const body = req.body || {};
        const title = String(body.title || '').trim();
        const youtubeUrl = String(body.youtubeUrl || '').trim();
        const videoId = extractYouTubeVideoId(youtubeUrl);
        if (title.length < 3) {
            return res.status(400).json({ success: false, message: 'Class title must be at least 3 characters.' });
        }
        if (!videoId) {
            return res.status(400).json({ success: false, message: 'Enter a valid YouTube video, live, or unlisted link.' });
        }

        const isFree = Boolean(body.isFree !== false && !(Number(body.priceInr) > 0));
        const priceInr = isFree ? 0 : Math.min(50000, Math.max(10, Math.round(Number(body.priceInr) || 0)));

        const cfg = await getMonetizationConfig();
        if (isFree && cfg.freeClassLimit > 0) {
            const freeCount = await CreatorClass.countDocuments({ creatorId, isFree: true, status: { $ne: 'archived' } });
            if (freeCount >= cfg.freeClassLimit) {
                return res.status(403).json({
                    success: false,
                    code: 'FREE_LIMIT_REACHED',
                    message: `Free special class limit (${cfg.freeClassLimit}) reached. Set a price or contact AIPC Admin to raise your free quota.`,
                });
            }
        }

        const doc = await CreatorClass.create({
            creatorId,
            creatorCode: req.creator.creatorCode,
            title: title.slice(0, 180),
            description: String(body.description || '').trim().slice(0, 2000),
            youtubeUrl,
            youtubeVideoId: videoId,
            thumbnailUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
            examTag: String(body.examTag || 'General').trim().slice(0, 80),
            subject: String(body.subject || 'General').trim().slice(0, 80),
            topic: String(body.topic || '').trim().slice(0, 120),
            language: String(body.language || 'Bengali').trim().slice(0, 40),
            targetBatch: String(body.targetBatch || '').trim().slice(0, 100),
            durationLabel: String(body.durationLabel || '').trim().slice(0, 40),
            isLiveClass: Boolean(body.isLiveClass),
            scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
            allowDoubts: body.allowDoubts !== false,
            isFree,
            priceInr,
            status: ['draft', 'published', 'archived'].includes(body.status) ? body.status : 'published',
        });

        await Creator.updateOne({ _id: creatorId }, { $inc: { 'stats.totalClasses': 1 } }).catch(() => {});
        return res.status(201).json({ success: true, item: doc });
    } catch (err) {
        console.error('[creatorCommerce] teacherCreateClass:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not create special class.' });
    }
}

export async function teacherUpdateClass(req, res) {
    try {
        const creatorId = getCreatorId(req);
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid class ID.' });
        const existing = await CreatorClass.findOne({ _id: req.params.id, creatorId }).lean();
        if (!existing) return res.status(404).json({ success: false, message: 'Class not found.' });

        const body = req.body || {};
        const patch = {};
        if (typeof body.title === 'string' && body.title.trim().length >= 3) patch.title = body.title.trim().slice(0, 180);
        if (typeof body.description === 'string') patch.description = body.description.trim().slice(0, 2000);
        if (typeof body.examTag === 'string') patch.examTag = body.examTag.trim().slice(0, 80);
        if (typeof body.subject === 'string') patch.subject = body.subject.trim().slice(0, 80);
        if (typeof body.topic === 'string') patch.topic = body.topic.trim().slice(0, 120);
        if (typeof body.language === 'string') patch.language = body.language.trim().slice(0, 40);
        if (typeof body.targetBatch === 'string') patch.targetBatch = body.targetBatch.trim().slice(0, 100);
        if (typeof body.durationLabel === 'string') patch.durationLabel = body.durationLabel.trim().slice(0, 40);
        if (typeof body.isLiveClass === 'boolean') patch.isLiveClass = body.isLiveClass;
        if (typeof body.allowDoubts === 'boolean') patch.allowDoubts = body.allowDoubts;
        if (['draft', 'published', 'archived'].includes(body.status)) patch.status = body.status;
        if (typeof body.isFree === 'boolean' || body.priceInr !== undefined) {
            const p = Number(body.priceInr || 0);
            patch.isFree = body.isFree === true || p <= 0;
            patch.priceInr = patch.isFree ? 0 : Math.min(50000, Math.max(10, Math.round(p)));

            if (patch.isFree && existing.isFree === false) {
                const cfg = await getMonetizationConfig();
                if (cfg.freeClassLimit > 0) {
                    const freeCount = await CreatorClass.countDocuments({
                        creatorId,
                        isFree: true,
                        status: { $ne: 'archived' },
                        _id: { $ne: existing._id },
                    });
                    if (freeCount >= cfg.freeClassLimit) {
                        return res.status(403).json({
                            success: false,
                            code: 'FREE_LIMIT_REACHED',
                            message: `Free special class limit (${cfg.freeClassLimit}) reached.`,
                        });
                    }
                }
            }
        }
        if (body.youtubeUrl) {
            const vid = extractYouTubeVideoId(String(body.youtubeUrl));
            if (!vid) return res.status(400).json({ success: false, message: 'Invalid YouTube link.' });
            patch.youtubeUrl = String(body.youtubeUrl).trim();
            patch.youtubeVideoId = vid;
            patch.thumbnailUrl = `https://img.youtube.com/vi/${vid}/hqdefault.jpg`;
        }

        const item = await CreatorClass.findOneAndUpdate(
            { _id: req.params.id, creatorId },
            { $set: patch },
            { new: true }
        ).lean();
        return res.json({ success: true, item });
    } catch (err) {
        console.error('[creatorCommerce] teacherUpdateClass:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not update class.' });
    }
}

export async function teacherDeleteClass(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid class ID.' });
        const deleted = await CreatorClass.findOneAndDelete({ _id: req.params.id, creatorId: getCreatorId(req) });
        if (!deleted) return res.status(404).json({ success: false, message: 'Class not found.' });
        return res.json({ success: true, message: 'Special class removed.' });
    } catch (err) {
        console.error('[creatorCommerce] teacherDeleteClass:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not delete class.' });
    }
}

export async function teacherListClassDoubts(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid class ID.' });
        const cls = await CreatorClass.findOne({ _id: req.params.id, creatorId: getCreatorId(req) }).select('_id title').lean();
        if (!cls) return res.status(404).json({ success: false, message: 'Class not found.' });
        const doubts = await CreatorClassDoubt.find({ classId: cls._id }).sort({ isPinned: -1, createdAt: -1 }).limit(200).lean();
        return res.json({ success: true, classTitle: cls.title, doubts });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load doubts.' });
    }
}

export async function teacherReplyDoubt(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid class ID.' });
        const cls = await CreatorClass.findOne({ _id: req.params.id, creatorId: getCreatorId(req) }).select('_id').lean();
        if (!cls) return res.status(404).json({ success: false, message: 'Class not found.' });
        const message = String(req.body?.message || '').trim();
        if (message.length < 2) return res.status(400).json({ success: false, message: 'Reply is too short.' });
        const doubt = await CreatorClassDoubt.create({
            classId: cls._id,
            creatorId: getCreatorId(req),
            authorName: req.creator.channelName || req.creator.name || 'Teacher',
            authorRole: 'teacher',
            message: message.slice(0, 1000),
            parentId: isValidObjectId(req.body?.parentId) ? req.body.parentId : null,
        });
        if (isValidObjectId(req.body?.parentId)) {
            await CreatorClassDoubt.updateOne({ _id: req.body.parentId, classId: cls._id }, { $set: { isResolved: true } }).catch(() => {});
        }
        await CreatorClass.updateOne({ _id: cls._id }, { $inc: { doubtCount: 1 } }).catch(() => {});
        return res.status(201).json({ success: true, doubt });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not post reply.' });
    }
}

export async function teacherModerateDoubt(req, res) {
    try {
        if (!isValidObjectId(req.params.doubtId)) return res.status(400).json({ success: false, message: 'Invalid doubt ID.' });
        const patch = {};
        if (typeof req.body?.isPinned === 'boolean') patch.isPinned = req.body.isPinned;
        if (typeof req.body?.isResolved === 'boolean') patch.isResolved = req.body.isResolved;
        if (typeof req.body?.isHidden === 'boolean') patch.isHidden = req.body.isHidden;
        const doubt = await CreatorClassDoubt.findOneAndUpdate(
            { _id: req.params.doubtId, creatorId: getCreatorId(req) },
            { $set: patch },
            { new: true }
        ).lean();
        if (!doubt) return res.status(404).json({ success: false, message: 'Doubt not found.' });
        return res.json({ success: true, doubt });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not update doubt.' });
    }
}

// =============================================================================
// 2. TEACHER PORTAL — GZIP R2 STUDY MATERIALS / NOTES
// =============================================================================

export async function teacherListMaterials(req, res) {
    try {
        const items = await CreatorMaterial.find({ creatorId: getCreatorId(req) })
            .sort({ createdAt: -1 })
            .lean();
        return res.json({ success: true, items });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load study materials.' });
    }
}

export async function teacherUploadMaterial(req, res) {
    try {
        const creatorId = getCreatorId(req);
        const body = req.body || {};
        const file = req.file;
        const title = String(body.title || '').trim();
        if (title.length < 3) {
            return res.status(400).json({ success: false, message: 'Material title must be at least 3 characters.' });
        }
        if (!file || !file.buffer?.length) {
            return res.status(400).json({ success: false, message: 'Please attach a PDF study note file (max 15 MB).' });
        }

        const isFree = body.isFree === 'true' || body.isFree === true || !(Number(body.priceInr) > 0);
        const priceInr = isFree ? 0 : Math.min(50000, Math.max(10, Math.round(Number(body.priceInr) || 0)));

        const cfg = await getMonetizationConfig();
        if (isFree && cfg.freeMaterialLimit > 0) {
            const freeCount = await CreatorMaterial.countDocuments({ creatorId, isFree: true, status: { $ne: 'archived' } });
            if (freeCount >= cfg.freeMaterialLimit) {
                return res.status(403).json({
                    success: false,
                    code: 'FREE_LIMIT_REACHED',
                    message: `Free notes limit (${cfg.freeMaterialLimit}) reached. Set a price or contact AIPC Admin to raise your limit.`,
                });
            }
        }

        const uploaded = await uploadCompressedMaterialToR2({
            creatorCode: req.creator.creatorCode,
            fileBuffer: file.buffer,
            mimeType: file.mimetype || 'application/pdf',
        });

        const materialType = ['notes', 'pdf', 'pyq', 'formula_sheet', 'mind_map', 'practice_set'].includes(body.materialType)
            ? body.materialType
            : 'notes';

        const doc = await CreatorMaterial.create({
            creatorId,
            creatorCode: req.creator.creatorCode,
            title: title.slice(0, 180),
            description: String(body.description || '').trim().slice(0, 2000),
            previewSummary: String(body.previewSummary || '').trim().slice(0, 800),
            examTag: String(body.examTag || 'General').trim().slice(0, 80),
            subject: String(body.subject || 'General').trim().slice(0, 80),
            topic: String(body.topic || '').trim().slice(0, 120),
            chapter: String(body.chapter || '').trim().slice(0, 120),
            language: String(body.language || 'Bengali').trim().slice(0, 40),
            targetBatch: String(body.targetBatch || '').trim().slice(0, 100),
            materialType,
            tags: sanitizeTags(body.tags),
            pageCount: Math.max(0, Math.round(Number(body.pageCount) || 0)),
            r2Key: uploaded.r2Key,
            originalFileName: String(file.originalname || 'notes.pdf').slice(0, 180),
            mimeType: file.mimetype || 'application/pdf',
            originalBytes: uploaded.originalBytes,
            compressedBytes: uploaded.compressedBytes,
            compressionRatioPct: uploaded.compressionRatioPct,
            isFree,
            priceInr,
            status: 'published',
        });

        await Creator.updateOne({ _id: creatorId }, { $inc: { 'stats.totalMaterials': 1 } }).catch(() => {});
        const safeObj = doc.toObject();
        delete safeObj.r2Key;
        return res.status(201).json({
            success: true,
            message: `Uploaded securely (${uploaded.compressionRatioPct}% smaller with gzip compression)!`,
            item: safeObj,
        });
    } catch (err) {
        const status = err?.statusCode || 500;
        console.error('[creatorCommerce] teacherUploadMaterial:', err?.message);
        return res.status(status).json({
            success: false,
            message: status < 500 ? err.message : 'Could not upload study material.',
        });
    }
}

export async function teacherDeleteMaterial(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid material ID.' });
        const doc = await CreatorMaterial.findOneAndDelete({
            _id: req.params.id,
            creatorId: getCreatorId(req),
        }).select('+r2Key');
        if (!doc) return res.status(404).json({ success: false, message: 'Material not found.' });
        await deleteMaterialFromR2(doc.r2Key);
        return res.json({ success: true, message: 'Study material deleted.' });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not delete material.' });
    }
}

export async function teacherStreamMaterial(req, res) {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid material ID.' });
        const doc = await CreatorMaterial.findOne({ _id: req.params.id, creatorId: getCreatorId(req) })
            .select('+r2Key title mimeType originalFileName')
            .lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Material not found.' });
        const { buffer, contentType } = await fetchDecompressedMaterialFromR2(doc.r2Key);
        res.setHeader('Content-Type', doc.mimeType || contentType || 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="protected-note.pdf"');
        res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(buffer);
    } catch {
        return res.status(500).json({ success: false, message: 'Could not open PDF preview.' });
    }
}

// =============================================================================
// 3. TEACHER PORTAL — GROWTH MILESTONES, 30-DAY SETTLEMENT, WALLET & PAYOUTS
// =============================================================================

function recordContentView({ creatorId, itemType, itemId, itemTitle, userId, viewerName, isFree }) {
    if (!creatorId || !itemType || !itemId || !userId) return;
    const now = new Date();
    CreatorContentView.updateOne(
        { itemType, itemId, userId: String(userId) },
        {
            $set: {
                creatorId,
                itemTitle: String(itemTitle || '').slice(0, 180),
                viewerName: String(viewerName || 'Student').slice(0, 60),
                isFree: Boolean(isFree),
                lastViewedAt: now,
            },
            $inc: { viewCount: 1 },
            $setOnInsert: { firstViewedAt: now },
        },
        { upsert: true }
    ).catch(() => {});
}

export async function teacherGetEngagementAnalytics(req, res) {
    try {
        const creatorId = getCreatorId(req);
        const since14d = new Date(Date.now() - 13 * 86_400_000);
        since14d.setHours(0, 0, 0, 0);

        const [
            viewSummaryAgg,
            dailyAgg,
            topPlaylists,
            topClasses,
            topMaterials,
            recentViewers,
            totalStudents,
            paidEnrollments,
        ] = await Promise.all([
            CreatorContentView.aggregate([
                { $match: { creatorId } },
                {
                    $group: {
                        _id: null,
                        totalViews: { $sum: '$viewCount' },
                        uniqueViewerIds: { $addToSet: '$userId' },
                        repeatViewsCount: { $sum: { $cond: [{ $gt: ['$viewCount', 1] }, 1, 0] } },
                        freeViews: { $sum: { $cond: ['$isFree', '$viewCount', 0] } },
                        paidViews: { $sum: { $cond: ['$isFree', 0, '$viewCount'] } },
                        contentPairs: { $sum: 1 },
                    },
                },
            ]),
            CreatorContentView.aggregate([
                { $match: { creatorId, lastViewedAt: { $gte: since14d } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$lastViewedAt' } },
                        views: { $sum: '$viewCount' },
                        learners: { $addToSet: '$userId' },
                    },
                },
                { $sort: { _id: 1 } },
            ]),
            TeacherPlaylist.find({ creatorId, status: { $ne: 'archived' } })
                .select('title subject isFree priceInr viewsCount enrolledCount doubtCount lessonsCount')
                .sort({ viewsCount: -1, enrolledCount: -1 })
                .limit(8)
                .lean(),
            CreatorClass.find({ creatorId, status: { $ne: 'archived' } })
                .select('title subject isFree priceInr viewsCount enrolledCount doubtCount')
                .sort({ viewsCount: -1, enrolledCount: -1 })
                .limit(6)
                .lean(),
            CreatorMaterial.find({ creatorId, status: 'published' })
                .select('title subject isFree priceInr viewCount enrolledCount')
                .sort({ viewCount: -1, enrolledCount: -1 })
                .limit(6)
                .lean(),
            CreatorContentView.find({ creatorId })
                .select('itemType itemTitle viewerName isFree viewCount lastViewedAt')
                .sort({ lastViewedAt: -1 })
                .limit(20)
                .lean(),
            Creator.findById(creatorId).select('stats').lean(),
            CreatorEnrollment.countDocuments({ creatorId }),
        ]);

        const vs = viewSummaryAgg[0] || {
            totalViews: 0,
            uniqueViewerIds: [],
            repeatViewsCount: 0,
            freeViews: 0,
            paidViews: 0,
            contentPairs: 0,
        };
        const uniqueViewers = Array.isArray(vs.uniqueViewerIds) ? vs.uniqueViewerIds.length : 0;
        const catalogViewsSum =
            topPlaylists.reduce((a, p) => a + (p.viewsCount || 0), 0) +
            topClasses.reduce((a, c) => a + (c.viewsCount || 0), 0) +
            topMaterials.reduce((a, m) => a + (m.viewCount || 0), 0);
        const totalViews = Math.max(vs.totalViews || 0, catalogViewsSum);
        const totalDoubts =
            topPlaylists.reduce((a, p) => a + (p.doubtCount || 0), 0) +
            topClasses.reduce((a, c) => a + (c.doubtCount || 0), 0);
        const avgViewsPerViewer = uniqueViewers > 0 ? Math.round((totalViews / uniqueViewers) * 10) / 10 : 0;
        const studentBase = Math.max(totalStudents?.stats?.totalStudents || 0, uniqueViewers, 1);
        const repeatPct = vs.contentPairs > 0 ? Math.round((vs.repeatViewsCount / vs.contentPairs) * 100) : 0;
        const conversionRatePct = Math.round((paidEnrollments / studentBase) * 1000) / 10;

        // Motivation score (0–100) combining reach, repeat engagement, doubts & conversions
        const engagementScore = Math.min(
            100,
            Math.round(
                Math.min(35, uniqueViewers * 3) +
                Math.min(25, avgViewsPerViewer * 8) +
                Math.min(20, totalDoubts * 2) +
                Math.min(20, conversionRatePct * 2)
            )
        );

        const dailyMap = new Map(
            dailyAgg.map((d) => [d._id, { date: d._id, views: d.views || 0, uniqueViewers: d.learners?.length || 0 }])
        );
        const dailyTrend = [];
        for (let i = 13; i >= 0; i--) {
            const dt = new Date(Date.now() - i * 86_400_000);
            const key = dt.toISOString().slice(0, 10);
            const label = dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
            const hit = dailyMap.get(key);
            dailyTrend.push({
                date: label,
                views: hit?.views || 0,
                uniqueViewers: hit?.uniqueViewers || 0,
            });
        }

        return res.json({
            success: true,
            totals: {
                totalViews,
                uniqueViewers,
                repeatLearners: vs.repeatViewsCount || 0,
                repeatPct,
                avgViewsPerViewer,
                freeViews: vs.freeViews || 0,
                paidViews: vs.paidViews || 0,
                totalDoubts,
                totalEnrollments: paidEnrollments,
                conversionRatePct,
                engagementScore,
            },
            topPlaylists,
            topClasses,
            topMaterials,
            dailyTrend,
            recentViewers: recentViewers.map((v) => ({
                itemType: v.itemType,
                itemTitle: v.itemTitle,
                viewerName: v.viewerName ? `${String(v.viewerName).slice(0, 2)}***` : 'Student',
                isFree: Boolean(v.isFree),
                viewCount: v.viewCount || 1,
                lastViewedAt: v.lastViewedAt,
            })),
        });
    } catch (err) {
        console.error('[creatorCommerce] teacherGetEngagementAnalytics:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load engagement analytics.' });
    }
}

export async function teacherGetMonetizationOverview(req, res) {
    try {
        const creatorId = getCreatorId(req);
        // Settle any matured 30-day verified earnings before building snapshot
        await evaluateAndReleaseSettledEarnings({ creatorId }).catch(() => {});

        const [creator, cfg, kyc, freeCounts, ledger, payouts, alerts] = await Promise.all([
            Creator.findById(creatorId).select('wallet stats isVerified channelName creatorCode bonusPaused bonusPausedReason').lean(),
            getMonetizationConfig(),
            CreatorKyc.findOne({ creatorId }).select('status aadhaarMasked panMasked bankAccountMasked bankIfsc bankName upiId').lean(),
            Promise.all([
                TeacherPlaylist.countDocuments({ creatorId, isFree: true, status: { $ne: 'archived' } }),
                CreatorClass.countDocuments({ creatorId, isFree: true, status: { $ne: 'archived' } }),
                CreatorMaterial.countDocuments({ creatorId, isFree: true, status: { $ne: 'archived' } }),
                CreatorExam.countDocuments({ creatorId, isPaid: { $ne: true } }),
            ]),
            CreatorEarningLedger.find({ creatorId }).sort({ createdAt: -1 }).limit(80).lean(),
            CreatorPayoutRequest.find({ creatorId }).sort({ createdAt: -1 }).limit(30).lean(),
            CreatorActivityAlert.find({ creatorId }).sort({ createdAt: -1 }).limit(30).lean(),
        ]);

        const wallet = {
            availablePaise: creator?.wallet?.availablePaise || 0,
            pendingVerificationPaise: creator?.wallet?.pendingVerificationPaise || 0,
            pendingSettlementPaise: creator?.wallet?.pendingSettlementPaise || 0,
            pendingPayoutPaise: creator?.wallet?.pendingPayoutPaise || 0,
            totalEarnedPaise: creator?.wallet?.totalEarnedPaise || 0,
            totalRewardEarnedPaise: creator?.wallet?.totalRewardEarnedPaise || 0,
            totalPaidOutPaise: creator?.wallet?.totalPaidOutPaise || 0,
            totalWithdrawalFeesPaidPaise: creator?.wallet?.totalWithdrawalFeesPaidPaise || 0,
            totalGrossSalesPaise: creator?.wallet?.totalGrossSalesPaise || 0,
            settledGrossSalesPaise: creator?.wallet?.settledGrossSalesPaise || 0,
            claimedTargetIds: creator?.wallet?.claimedTargetIds || [],
            payoutSchedule: creator?.wallet?.payoutSchedule || 'monthly',
        };
        const milestone = getTeacherMilestoneSnapshot(
            wallet.totalGrossSalesPaise,
            cfg,
            wallet.settledGrossSalesPaise,
            wallet.claimedTargetIds
        );

        return res.json({
            success: true,
            wallet,
            milestone,
            bonusStatus: {
                globalEnabled: cfg.bonusesEnabled !== false,
                globalPausedNotice: cfg.bonusPausedNotice || '',
                teacherPaused: Boolean(creator?.bonusPaused),
                teacherPausedReason: creator?.bonusPausedReason || '',
            },
            config: {
                defaultPlatformFeePct: cfg.defaultPlatformFeePct,
                razorpayGatewayFeePct: cfg.razorpayGatewayFeePct,
                razorpayGatewayGstPct: cfg.razorpayGatewayGstPct,
                gstOnPlatformFeePct: cfg.gstOnPlatformFeePct,
                gstOnSalePct: cfg.gstOnSalePct,
                withdrawalFeePct: cfg.withdrawalFeePct,
                gstOnWithdrawalFeePct: cfg.gstOnWithdrawalFeePct,
                settlementDays: cfg.settlementDays,
                minPayoutInr: cfg.minPayoutInr,
                payoutMinBusinessDays: cfg.payoutMinBusinessDays,
                payoutMaxBusinessDays: cfg.payoutMaxBusinessDays,
                bonusesEnabled: cfg.bonusesEnabled !== false,
                bonusPausedNotice: cfg.bonusPausedNotice || '',
                freePlaylistLimit: cfg.freePlaylistLimit + (milestone.bonusFreeSlots || 0),
                freeVideosPerPlaylistLimit: cfg.freeVideosPerPlaylistLimit,
                freeClassLimit: cfg.freeClassLimit,
                freeMaterialLimit: cfg.freeMaterialLimit,
                freeExamLimit: cfg.freeExamLimit,
            },
            freeUsage: {
                playlists: freeCounts[0],
                classes: freeCounts[1],
                materials: freeCounts[2],
                exams: freeCounts[3],
            },
            kycStatus: kyc?.status || 'none',
            kycMasked: kyc || null,
            ledger,
            payouts,
            alerts,
            unreadAlerts: alerts.filter((a) => !a.isRead).length,
        });
    } catch (err) {
        console.error('[creatorCommerce] teacherGetMonetizationOverview:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load earnings dashboard.' });
    }
}

export async function teacherMarkAlertsRead(req, res) {
    try {
        await CreatorActivityAlert.updateMany({ creatorId: getCreatorId(req), isRead: false }, { $set: { isRead: true } });
        return res.json({ success: true });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not update alerts.' });
    }
}

export async function teacherUpdatePayoutSchedule(req, res) {
    try {
        const schedule = req.body?.payoutSchedule === 'weekly' ? 'weekly' : 'monthly';
        await Creator.updateOne({ _id: getCreatorId(req) }, { $set: { 'wallet.payoutSchedule': schedule } });
        return res.json({ success: true, payoutSchedule: schedule });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not save schedule.' });
    }
}

export async function teacherRequestPayout(req, res) {
    try {
        const creatorId = getCreatorId(req);
        // Settle any due 30-day verified entries first
        await evaluateAndReleaseSettledEarnings({ creatorId }).catch(() => {});

        const cfg = await getMonetizationConfig();
        const kyc = await CreatorKyc.findOne({ creatorId }).lean();
        if (!kyc || kyc.status !== 'verified') {
            return res.status(403).json({
                success: false,
                code: 'KYC_REQUIRED',
                message: 'Complete & get your KYC verified under "Verify & Payouts" before requesting a bank withdrawal.',
            });
        }

        const amountInr = Math.floor(Number(req.body?.amountInr) || 0);
        if (amountInr < cfg.minPayoutInr) {
            return res.status(400).json({
                success: false,
                code: 'BELOW_MIN_PAYOUT',
                message: `Minimum withdrawal amount is ₹${cfg.minPayoutInr}.`,
            });
        }
        const amountPaise = amountInr * 100;
        const schedule = req.body?.schedule === 'weekly' ? 'weekly' : 'monthly';

        const wSplit = calculateWithdrawalSplit({ amountPaise, monetizationConfig: cfg });
        const now = new Date();
        const expectedPayoutMinAt = addBusinessDays(now, cfg.payoutMinBusinessDays);
        const expectedPayoutMaxAt = addBusinessDays(now, cfg.payoutMaxBusinessDays);

        // Atomic guard prevents double-withdrawal / negative wallet balance
        const updated = await Creator.findOneAndUpdate(
            { _id: creatorId, 'wallet.availablePaise': { $gte: amountPaise } },
            {
                $inc: {
                    'wallet.availablePaise': -amountPaise,
                    'wallet.pendingPayoutPaise': amountPaise,
                },
                $set: { 'wallet.payoutSchedule': schedule, 'wallet.updatedAt': now },
            },
            { new: true }
        ).select('wallet creatorCode').lean();

        if (!updated) {
            return res.status(400).json({
                success: false,
                code: 'INSUFFICIENT_BALANCE',
                message: 'Insufficient settled & verified available balance for this withdrawal.',
            });
        }

        const payout = await CreatorPayoutRequest.create({
            creatorId,
            creatorCode: updated.creatorCode,
            amountPaise,
            withdrawalFeePct: wSplit.withdrawalFeePct,
            withdrawalFeePaise: wSplit.withdrawalFeePaise,
            gstOnWithdrawalFeePaise: wSplit.gstOnWithdrawalFeePaise,
            netPayoutPaise: wSplit.netPayoutPaise,
            expectedPayoutMinAt,
            expectedPayoutMaxAt,
            schedule,
            status: 'requested',
            kycSnapshotMasked: {
                fullName: kyc.fullName,
                aadhaarMasked: kyc.aadhaarMasked,
                panMasked: kyc.panMasked,
                bankAccountMasked: kyc.bankAccountMasked,
                bankIfsc: kyc.bankIfsc,
                bankName: kyc.bankName,
                upiId: kyc.upiId || '',
            },
        });

        void notifyTeacherActivity({
            creatorId,
            type: 'payout',
            title: `Withdrawal Request ₹${amountInr} Submitted`,
            message: `5% withdrawal fee: ₹${(wSplit.withdrawalFeePaise / 100).toFixed(2)}. Net bank transfer ₹${(wSplit.netPayoutPaise / 100).toFixed(2)} arrives in ${cfg.payoutMinBusinessDays}-${cfg.payoutMaxBusinessDays} business days after Admin verification.`,
            meta: { payoutId: String(payout._id), amountInr, netPayoutInr: wSplit.netPayoutPaise / 100 },
        });

        return res.status(201).json({
            success: true,
            message: `Withdrawal request of ₹${amountInr} submitted! Net ₹${(wSplit.netPayoutPaise / 100).toFixed(2)} (after ${wSplit.withdrawalFeePct}% fee) expected in ${cfg.payoutMinBusinessDays}-${cfg.payoutMaxBusinessDays} business days.`,
            payout,
            wallet: updated.wallet,
        });
    } catch (err) {
        console.error('[creatorCommerce] teacherRequestPayout:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not submit payout request.' });
    }
}

// =============================================================================
// 4. MOBILE APP — PLAYLISTS, CLASSES, PROTECTED PDF NOTES & DOUBTS
// =============================================================================

export async function appGetCreatorContent(req, res) {
    try {
        const code = String(req.params.creatorCode || '').trim().toUpperCase();
        const creator = await Creator.findOne({ creatorCode: code, isActive: true })
            .select('_id creatorCode channelName isVerified')
            .lean();
        if (!creator) return res.status(404).json({ success: false, message: 'Teacher not found.' });

        const userId = getStudentId(req);
        const [playlists, classes, materials, enrollments] = await Promise.all([
            TeacherPlaylist.find({ creatorId: creator._id, status: 'published' })
                .select('-lessons.youtubeUrl -lessons.youtubeVideoId')
                .sort({ createdAt: -1 })
                .lean(),
            CreatorClass.find({ creatorId: creator._id, status: 'published' })
                .select('-youtubeUrl -youtubeVideoId')
                .sort({ isLiveClass: -1, createdAt: -1 })
                .lean(),
            CreatorMaterial.find({ creatorId: creator._id, status: 'published' })
                .sort({ createdAt: -1 })
                .lean(),
            CreatorEnrollment.find({ userId, creatorId: creator._id })
                .select('itemType itemId')
                .lean(),
        ]);

        const enrolledSet = new Set(enrollments.map((e) => `${e.itemType}:${String(e.itemId)}`));

        return res.json({
            success: true,
            playlists: playlists
                .map((p) => sanitizePlaylistForStudent(p, enrolledSet))
                .sort((a, b) => Number(!a.isFree) === Number(!b.isFree) ? (b.enrolledCount || 0) - (a.enrolledCount || 0) : Number(!b.isFree) - Number(!a.isFree)),
            classes: classes
                .map((c) => ({
                    ...c,
                    thumbnailUrl: redactSecretThumbnail(c.thumbnailUrl),
                    hasAccess: c.isFree || enrolledSet.has(`class:${String(c._id)}`),
                }))
                .sort((a, b) => Number(!a.isFree) === Number(!b.isFree) ? (b.enrolledCount || 0) - (a.enrolledCount || 0) : Number(!b.isFree) - Number(!a.isFree)),
            materials: materials
                .map((m) => ({
                    ...m,
                    hasAccess: m.isFree || enrolledSet.has(`material:${String(m._id)}`),
                }))
                .sort((a, b) => Number(!b.isFree) - Number(!a.isFree)),
            enrolledExamIds: enrollments.filter((e) => e.itemType === 'exam').map((e) => String(e.itemId)),
        });
    } catch (err) {
        console.error('[creatorCommerce] appGetCreatorContent:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load teacher content.' });
    }
}

export async function appGetPlaylistDetail(req, res) {
    try {
        if (!isValidObjectId(req.params.playlistId)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const playlist = await TeacherPlaylist.findById(req.params.playlistId)
            .populate('creatorId', 'channelName name creatorCode isVerified brandColor')
            .lean();
        if (!playlist || playlist.status !== 'published') {
            return res.status(404).json({ success: false, message: 'Playlist not found.' });
        }

        const userId = getStudentId(req);
        const enrolledSet = new Set();
        if (!playlist.isFree) {
            const enr = await CreatorEnrollment.exists({ userId, itemType: 'playlist', itemId: playlist._id });
            if (enr) enrolledSet.add(`playlist:${String(playlist._id)}`);
        }

        const doubts = await CreatorClassDoubt.find({ playlistId: playlist._id, isHidden: false })
            .sort({ isPinned: -1, createdAt: -1 })
            .limit(120)
            .lean();
        const student = getStudentDisplay(req);

        return res.json({
            success: true,
            playlist: sanitizePlaylistForStudent(playlist, enrolledSet),
            teacher: playlist.creatorId,
            watermark: `${student.name}${student.maskedEmail ? ` · ${student.maskedEmail}` : ''} · #${userId.slice(-5)}`,
            doubts,
        });
    } catch (err) {
        console.error('[creatorCommerce] appGetPlaylistDetail:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load playlist.' });
    }
}

export async function appGetPlaylistLessonAccess(req, res) {
    try {
        if (!isValidObjectId(req.params.playlistId) || !isValidObjectId(req.params.lessonId)) {
            return res.status(400).json({ success: false, message: 'Invalid ID.' });
        }
        const playlist = await TeacherPlaylist.findById(req.params.playlistId)
            .select('+lessons.youtubeVideoId')
            .populate('creatorId', 'channelName name creatorCode isVerified brandColor')
            .lean();
        if (!playlist || playlist.status !== 'published') {
            return res.status(404).json({ success: false, message: 'Playlist not found.' });
        }

        const lesson = (playlist.lessons || []).find((l) => String(l._id) === String(req.params.lessonId));
        if (!lesson) return res.status(404).json({ success: false, message: 'Lesson not found.' });

        const userId = getStudentId(req);
        let hasAccess = Boolean(playlist.isFree) || Boolean(lesson.isPreviewFree);
        if (!hasAccess) {
            const enr = await CreatorEnrollment.exists({ userId, itemType: 'playlist', itemId: playlist._id });
            hasAccess = Boolean(enr);
        }

        if (!hasAccess) {
            return res.status(402).json({
                success: false,
                code: 'PURCHASE_REQUIRED',
                message: `Unlock full playlist for ₹${playlist.priceInr} to watch "${lesson.title}".`,
                playlistMeta: {
                    _id: playlist._id,
                    title: playlist.title,
                    priceInr: playlist.priceInr,
                    thumbnailUrl: redactSecretThumbnail(playlist.thumbnailUrl),
                },
            });
        }

        await TeacherPlaylist.updateOne(
            { _id: playlist._id, 'lessons._id': lesson._id },
            { $inc: { viewsCount: 1, 'lessons.$.viewsCount': 1 } }
        ).catch(() => {});

        const student = getStudentDisplay(req);
        recordContentView({
            creatorId: playlist.creatorId?._id || playlist.creatorId,
            itemType: 'playlist',
            itemId: playlist._id,
            itemTitle: playlist.title,
            userId,
            viewerName: student.name,
            isFree: Boolean(playlist.isFree),
        });
        res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
        return res.json({
            success: true,
            noCopyProtected: true,
            lesson: {
                _id: lesson._id,
                title: lesson.title,
                description: lesson.description,
                durationLabel: lesson.durationLabel,
                youtubeVideoId: lesson.youtubeVideoId, // Used strictly by in-app player; URL never returned
            },
            watermark: `${student.name}${student.maskedEmail ? ` · ${student.maskedEmail}` : ''} · #${userId.slice(-5)}`,
        });
    } catch (err) {
        console.error('[creatorCommerce] appGetPlaylistLessonAccess:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not unlock lesson playback.' });
    }
}

export async function appPostPlaylistDoubt(req, res) {
    try {
        if (!isValidObjectId(req.params.playlistId)) return res.status(400).json({ success: false, message: 'Invalid playlist ID.' });
        const playlist = await TeacherPlaylist.findById(req.params.playlistId).select('_id creatorId title isFree allowDoubts').lean();
        if (!playlist) return res.status(404).json({ success: false, message: 'Playlist not found.' });
        if (!playlist.allowDoubts) return res.status(403).json({ success: false, message: 'Doubts are turned off for this playlist.' });

        const userId = getStudentId(req);
        if (!playlist.isFree) {
            const enr = await CreatorEnrollment.exists({ userId, itemType: 'playlist', itemId: playlist._id });
            if (!enr) return res.status(403).json({ success: false, message: 'Enroll first to post doubts.' });
        }

        const message = String(req.body?.message || '').trim();
        if (message.length < 2) return res.status(400).json({ success: false, message: 'Please write your question clearly.' });
        const student = getStudentDisplay(req);

        const doubt = await CreatorClassDoubt.create({
            playlistId: playlist._id,
            lessonId: isValidObjectId(req.body?.lessonId) ? req.body.lessonId : null,
            creatorId: playlist.creatorId,
            userId,
            authorName: student.name,
            authorRole: 'student',
            message: message.slice(0, 1000),
            parentId: isValidObjectId(req.body?.parentId) ? req.body.parentId : null,
        });
        await TeacherPlaylist.updateOne({ _id: playlist._id }, { $inc: { doubtCount: 1 } }).catch(() => {});
        void notifyTeacherActivity({
            creatorId: playlist.creatorId,
            type: 'doubt',
            title: `New Doubt in "${playlist.title.slice(0, 40)}"`,
            message: `${student.name}: ${message.slice(0, 140)}`,
            meta: { playlistId: String(playlist._id), doubtId: String(doubt._id) },
        });
        return res.status(201).json({ success: true, doubt });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not post your doubt.' });
    }
}

export async function appGetClassAccess(req, res) {
    try {
        if (!isValidObjectId(req.params.classId)) return res.status(400).json({ success: false, message: 'Invalid class ID.' });
        const cls = await CreatorClass.findById(req.params.classId)
            .select('+youtubeVideoId')
            .populate('creatorId', 'channelName name creatorCode isVerified brandColor')
            .lean();
        if (!cls || cls.status !== 'published') {
            return res.status(404).json({ success: false, message: 'Special class not found.' });
        }

        const userId = getStudentId(req);
        let hasAccess = Boolean(cls.isFree);
        if (!hasAccess) {
            const enr = await CreatorEnrollment.exists({ userId, itemType: 'class', itemId: cls._id });
            hasAccess = Boolean(enr);
        }

        if (!hasAccess) {
            return res.status(402).json({
                success: false,
                code: 'PURCHASE_REQUIRED',
                message: `Enroll for ₹${cls.priceInr} to watch this special class inside the app.`,
                classMeta: {
                    _id: cls._id,
                    title: cls.title,
                    priceInr: cls.priceInr,
                    thumbnailUrl: redactSecretThumbnail(cls.thumbnailUrl),
                },
            });
        }

        await CreatorClass.updateOne({ _id: cls._id }, { $inc: { viewsCount: 1 } }).catch(() => {});
        const doubts = await CreatorClassDoubt.find({ classId: cls._id, isHidden: false })
            .sort({ isPinned: -1, createdAt: -1 })
            .limit(120)
            .lean();

        const student = getStudentDisplay(req);
        recordContentView({
            creatorId: cls.creatorId?._id || cls.creatorId,
            itemType: 'class',
            itemId: cls._id,
            itemTitle: cls.title,
            userId,
            viewerName: student.name,
            isFree: Boolean(cls.isFree),
        });
        res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
        return res.json({
            success: true,
            classInfo: {
                _id: cls._id,
                title: cls.title,
                description: cls.description,
                examTag: cls.examTag,
                subject: cls.subject,
                topic: cls.topic,
                language: cls.language,
                targetBatch: cls.targetBatch,
                durationLabel: cls.durationLabel,
                isLiveClass: cls.isLiveClass,
                allowDoubts: cls.allowDoubts,
                isFree: cls.isFree,
                priceInr: cls.priceInr,
                teacher: cls.creatorId,
                youtubeVideoId: cls.youtubeVideoId,
                noCopyProtected: true,
            },
            watermark: `${student.name}${student.maskedEmail ? ` · ${student.maskedEmail}` : ''} · #${userId.slice(-5)}`,
            doubts,
        });
    } catch (err) {
        console.error('[creatorCommerce] appGetClassAccess:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not open special class.' });
    }
}

export async function appPostClassDoubt(req, res) {
    try {
        if (!isValidObjectId(req.params.classId)) return res.status(400).json({ success: false, message: 'Invalid class ID.' });
        const cls = await CreatorClass.findById(req.params.classId).select('_id creatorId title isFree allowDoubts').lean();
        if (!cls) return res.status(404).json({ success: false, message: 'Class not found.' });
        if (!cls.allowDoubts) return res.status(403).json({ success: false, message: 'Doubts are turned off for this class.' });

        const userId = getStudentId(req);
        if (!cls.isFree) {
            const enr = await CreatorEnrollment.exists({ userId, itemType: 'class', itemId: cls._id });
            if (!enr) return res.status(403).json({ success: false, message: 'Enroll first to post doubts.' });
        }

        const message = String(req.body?.message || '').trim();
        if (message.length < 2) return res.status(400).json({ success: false, message: 'Please write your question clearly.' });
        const student = getStudentDisplay(req);

        const doubt = await CreatorClassDoubt.create({
            classId: cls._id,
            creatorId: cls.creatorId,
            userId,
            authorName: student.name,
            authorRole: 'student',
            message: message.slice(0, 1000),
            parentId: isValidObjectId(req.body?.parentId) ? req.body.parentId : null,
        });
        await CreatorClass.updateOne({ _id: cls._id }, { $inc: { doubtCount: 1 } }).catch(() => {});
        void notifyTeacherActivity({
            creatorId: cls.creatorId,
            type: 'doubt',
            title: `New Doubt in "${cls.title.slice(0, 40)}"`,
            message: `${student.name}: ${message.slice(0, 140)}`,
            meta: { classId: String(cls._id), doubtId: String(doubt._id) },
        });
        return res.status(201).json({ success: true, doubt });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not post your doubt.' });
    }
}

export async function appGetMaterialMeta(req, res) {
    try {
        if (!isValidObjectId(req.params.materialId)) return res.status(400).json({ success: false, message: 'Invalid material ID.' });
        const mat = await CreatorMaterial.findById(req.params.materialId)
            .populate('creatorId', 'channelName name creatorCode isVerified')
            .lean();
        if (!mat || mat.status !== 'published') return res.status(404).json({ success: false, message: 'Note not found.' });

        const userId = getStudentId(req);
        const hasAccess = mat.isFree || Boolean(await CreatorEnrollment.exists({ userId, itemType: 'material', itemId: mat._id }));
        const student = getStudentDisplay(req);
        return res.json({
            success: true,
            material: { ...mat, hasAccess },
            watermark: `${student.name}${student.maskedEmail ? ` · ${student.maskedEmail}` : ''} · #${userId.slice(-5)}`,
        });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load note details.' });
    }
}

export async function appStreamMaterialPdf(req, res) {
    try {
        if (!isValidObjectId(req.params.materialId)) return res.status(400).json({ success: false, message: 'Invalid material ID.' });
        const mat = await CreatorMaterial.findById(req.params.materialId)
            .select('+r2Key creatorId title isFree priceInr status mimeType')
            .lean();
        if (!mat || mat.status !== 'published') return res.status(404).json({ success: false, message: 'Note not found.' });

        const userId = getStudentId(req);
        if (!mat.isFree) {
            const enr = await CreatorEnrollment.exists({ userId, itemType: 'material', itemId: mat._id });
            if (!enr) return res.status(402).json({ success: false, code: 'PURCHASE_REQUIRED', message: `Unlock this note for ₹${mat.priceInr}.` });
        }

        const { buffer, contentType } = await fetchDecompressedMaterialFromR2(mat.r2Key);
        await CreatorMaterial.updateOne({ _id: mat._id }, { $inc: { viewCount: 1 } }).catch(() => {});
        const student = getStudentDisplay(req);
        recordContentView({
            creatorId: mat.creatorId,
            itemType: 'material',
            itemId: mat._id,
            itemTitle: mat.title,
            userId,
            viewerName: student.name,
            isFree: Boolean(mat.isFree),
        });

        res.setHeader('Content-Type', mat.mimeType || contentType || 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="aipc-protected-note.pdf"');
        res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-AIPC-Protected', '1');
        return res.send(buffer);
    } catch (err) {
        console.error('[creatorCommerce] appStreamMaterialPdf:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not stream protected PDF.' });
    }
}

// =============================================================================
// 5. SECURE RAZORPAY CHECKOUT FOR PLAYLISTS, CLASSES, NOTES & PAID EXAMS
// =============================================================================

async function resolvePurchasableItem(itemType, itemId) {
    if (!isValidObjectId(itemId)) return null;
    if (itemType === 'playlist') {
        const p = await TeacherPlaylist.findById(itemId).select('title creatorId creatorCode isFree priceInr status').lean();
        if (!p || p.status !== 'published' || p.isFree || !(p.priceInr > 0)) return null;
        return { creatorId: p.creatorId, creatorCode: p.creatorCode, title: p.title, priceInr: p.priceInr };
    }
    if (itemType === 'class') {
        const c = await CreatorClass.findById(itemId).select('title creatorId creatorCode isFree priceInr status').lean();
        if (!c || c.status !== 'published' || c.isFree || !(c.priceInr > 0)) return null;
        return { creatorId: c.creatorId, creatorCode: c.creatorCode, title: c.title, priceInr: c.priceInr };
    }
    if (itemType === 'material') {
        const m = await CreatorMaterial.findById(itemId).select('title creatorId creatorCode isFree priceInr status').lean();
        if (!m || m.status !== 'published' || m.isFree || !(m.priceInr > 0)) return null;
        return { creatorId: m.creatorId, creatorCode: m.creatorCode, title: m.title, priceInr: m.priceInr };
    }
    if (itemType === 'exam') {
        const e = await CreatorExam.findById(itemId).select('title creatorId creatorCode isPaid priceInr status').lean();
        if (!e || e.status !== 'LIVE' || !e.isPaid || !(e.priceInr > 0)) return null;
        return { creatorId: e.creatorId, creatorCode: e.creatorCode, title: e.title, priceInr: e.priceInr };
    }
    return null;
}

export async function appCreateCommerceOrder(req, res) {
    try {
        const cfg = getRazorpayConfig();
        if (!cfg.configured) {
            return res.status(503).json({ success: false, message: 'Payment gateway is temporarily unavailable.' });
        }

        const itemType = String(req.body?.itemType || '');
        const itemId = String(req.body?.itemId || '');
        if (!['playlist', 'class', 'material', 'exam'].includes(itemType)) {
            return res.status(400).json({ success: false, message: 'Invalid item type.' });
        }

        const item = await resolvePurchasableItem(itemType, itemId);
        if (!item) {
            return res.status(404).json({ success: false, message: 'Paid item not found or already free.' });
        }

        const userId = getStudentId(req);
        const already = await CreatorEnrollment.exists({ userId, itemType, itemId });
        if (already) {
            return res.status(409).json({ success: false, code: 'ALREADY_ENROLLED', message: 'You already own this item!' });
        }

        const grossAmountPaise = Math.round(item.priceInr * 100);
        const receipt = `tch_${String(itemId).slice(-6)}_${Date.now()}`.slice(0, 40);

        const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: {
                Authorization: `Basic ${Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64')}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                amount: grossAmountPaise,
                currency: 'INR',
                receipt,
                notes: {
                    kind: 'teacher_commerce',
                    itemType,
                    itemId,
                    creatorCode: item.creatorCode,
                    userId,
                },
            }),
            signal: AbortSignal.timeout(15_000),
        });
        const rzpData = await rzpRes.json().catch(() => null);
        if (!rzpRes.ok || !rzpData?.id) {
            return res.status(502).json({ success: false, message: rzpData?.error?.description || 'Could not initialize payment.' });
        }

        const student = getStudentDisplay(req);
        await CreatorOrder.create({
            orderId: rzpData.id,
            userId,
            studentName: student.name,
            studentEmail: student.email,
            creatorId: item.creatorId,
            creatorCode: item.creatorCode,
            itemType,
            itemId,
            itemTitle: item.title,
            grossAmountPaise,
            currency: 'INR',
            status: 'created',
        });

        return res.status(200).json({
            success: true,
            keyId: cfg.keyId,
            orderId: rzpData.id,
            amountPaise: grossAmountPaise,
            currency: 'INR',
            item: { itemType, itemId, title: item.title, priceInr: item.priceInr },
            prefill: { name: student.name, email: student.email },
        });
    } catch (err) {
        console.error('[creatorCommerce] appCreateCommerceOrder:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not start secure checkout.' });
    }
}

/**
 * Atomic, idempotent settlement used by both client `/verify` AND Razorpay webhook!
 */
export async function settlePaidCreatorOrder({ orderId, paymentId, source = 'verify' }) {
    const claimed = await CreatorOrder.findOneAndUpdate(
        { orderId: String(orderId), status: 'created' },
        {
            $set: {
                status: 'paid',
                razorpayPaymentId: paymentId ? String(paymentId) : null,
                paidAt: new Date(),
                source,
            },
        },
        { new: true }
    );
    if (!claimed) {
        const existing = await CreatorOrder.findOne({ orderId: String(orderId) }).lean();
        return existing ? { alreadySettled: true, itemType: existing.itemType, itemId: String(existing.itemId) } : null;
    }

    const [creator, monoCfg] = await Promise.all([
        Creator.findById(claimed.creatorId).select('wallet stats channelName').lean(),
        getMonetizationConfig(),
    ]);
    const prevGrossPaise = creator?.wallet?.totalGrossSalesPaise || 0;
    const split = calculateSaleSplit({
        grossAmountPaise: claimed.grossAmountPaise,
        cumulativeGrossPaise: prevGrossPaise,
        monetizationConfig: monoCfg,
    });

    const now = new Date();
    const settlementDays = Number(monoCfg.settlementDays ?? 30);
    const settlementReleaseAt = new Date(now.getTime() + settlementDays * 86_400_000);
    const autoVerify = Boolean(monoCfg.autoVerifyPayments);
    const immediateSettle = autoVerify && settlementDays === 0;

    // 1. Grant student enrollment idempotently
    await CreatorEnrollment.updateOne(
        { userId: claimed.userId, itemType: claimed.itemType, itemId: claimed.itemId },
        {
            $setOnInsert: {
                userId: claimed.userId,
                creatorId: claimed.creatorId,
                creatorCode: claimed.creatorCode,
                itemType: claimed.itemType,
                itemId: claimed.itemId,
                itemTitle: claimed.itemTitle,
                orderId: claimed.orderId,
                paymentId: paymentId || '',
                amountPaidPaise: claimed.grossAmountPaise,
                grantedAt: now,
            },
        },
        { upsert: true }
    );

    // 2. Write immutable audit ledger entry with 30-day settlement lock
    await CreatorEarningLedger.updateOne(
        { orderId: claimed.orderId },
        {
            $setOnInsert: {
                orderId: claimed.orderId,
                razorpayPaymentId: paymentId || '',
                studentId: claimed.userId,
                studentName: claimed.studentName,
                creatorId: claimed.creatorId,
                creatorCode: claimed.creatorCode,
                itemType: claimed.itemType,
                itemId: claimed.itemId,
                itemTitle: claimed.itemTitle,
                ...split,
                settlementReleaseAt,
                settledAt: immediateSettle ? now : null,
                adminVerifyStatus: autoVerify ? 'verified' : 'pending',
                dispatchedStatus: immediateSettle ? 'available' : autoVerify ? 'settling' : 'locked',
                verifiedAt: autoVerify ? now : null,
            },
        },
        { upsert: true }
    );

    // 3. Atomically credit teacher wallet (pending Admin verification -> 30-day settlement -> available)
    const walletInc = {
        'wallet.totalGrossSalesPaise': split.grossAmountPaise,
        'wallet.totalEarnedPaise': split.teacherEarningPaise,
        ...(immediateSettle
            ? {
                  'wallet.availablePaise': split.teacherEarningPaise,
                  'wallet.settledGrossSalesPaise': split.grossAmountPaise,
              }
            : autoVerify
            ? { 'wallet.pendingSettlementPaise': split.teacherEarningPaise }
            : { 'wallet.pendingVerificationPaise': split.teacherEarningPaise }),
    };
    await Creator.updateOne(
        { _id: claimed.creatorId },
        { $inc: walletInc, $set: { 'wallet.updatedAt': now } }
    );

    // 4. Increment item enrolled count
    if (claimed.itemType === 'playlist') {
        await TeacherPlaylist.updateOne({ _id: claimed.itemId }, { $inc: { enrolledCount: 1 } }).catch(() => {});
    } else if (claimed.itemType === 'class') {
        await CreatorClass.updateOne({ _id: claimed.itemId }, { $inc: { enrolledCount: 1 } }).catch(() => {});
    } else if (claimed.itemType === 'material') {
        await CreatorMaterial.updateOne({ _id: claimed.itemId }, { $inc: { enrolledCount: 1 } }).catch(() => {});
    } else if (claimed.itemType === 'exam') {
        await CreatorExam.updateOne({ _id: claimed.itemId }, { $inc: { enrolledCount: 1 } }).catch(() => {});
    }

    // 5. Notify teacher + milestone reach alert
    const prevTier = getTeacherMilestoneSnapshot(prevGrossPaise, monoCfg).currentTier;
    const newTier = getTeacherMilestoneSnapshot(prevGrossPaise + split.grossAmountPaise, monoCfg).currentTier;
    void notifyTeacherActivity({
        creatorId: claimed.creatorId,
        type: 'sale',
        title: `New Sale ₹${(split.grossAmountPaise / 100).toFixed(0)} · ${claimed.itemTitle.slice(0, 32)}`,
        message: `${claimed.studentName || 'A student'} enrolled! Net credit: ₹${(split.teacherEarningPaise / 100).toFixed(2)} (after ${split.platformFeePct}% AIPC fee, Razorpay & GST). ${settlementDays}-day settlement hold active.`,
        meta: { orderId: claimed.orderId, itemType: claimed.itemType, itemId: String(claimed.itemId) },
    });
    if (newTier && newTier.id !== prevTier?.id && newTier.minGrossInr > 0) {
        void notifyTeacherActivity({
            creatorId: claimed.creatorId,
            type: 'milestone',
            title: `Target Reached: ₹${newTier.minGrossInr.toLocaleString('en-IN')} (${newTier.name})!`,
            message: `Once sales finish Admin verification & ${settlementDays}-day settlement, your ₹${newTier.rewardInr || 0} extra cash reward unlocks automatically!`,
            meta: { tierId: newTier.id, rewardInr: newTier.rewardInr || 0 },
        });
    }

    invalidateSettlementCheckCooldown(claimed.creatorId);
    bumpDiscoverCatalogVersion();
    if (claimed.userId) {
        void invalidateSuperCache(`:uid:${String(claimed.userId)}`);
    }

    if (immediateSettle) {
        await evaluateAndReleaseSettledEarnings({ creatorId: claimed.creatorId, skipCooldown: true }).catch(() => {});
    }

    return {
        alreadySettled: false,
        itemType: claimed.itemType,
        itemId: String(claimed.itemId),
        teacherEarningInr: split.teacherEarningPaise / 100,
    };
}

export async function appVerifyCommercePayment(req, res) {
    try {
        const cfg = getRazorpayConfig();
        const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body || {};
        if (!orderId || !paymentId || !signature) {
            return res.status(400).json({ success: false, message: 'Incomplete payment verification data.' });
        }
        const ok = verifyRazorpayPaymentSignature({
            orderId,
            paymentId,
            signature,
            secret: cfg.keySecret,
        });
        if (!ok) {
            return res.status(400).json({ success: false, message: 'Payment signature verification failed.' });
        }

        const order = await CreatorOrder.findOne({ orderId: String(orderId), userId: getStudentId(req) }).lean();
        if (!order) return res.status(404).json({ success: false, message: 'Order not found for your account.' });

        const result = await settlePaidCreatorOrder({ orderId, paymentId, source: 'verify' });
        return res.json({ success: true, message: 'Payment verified & unlocked!', ...result });
    } catch (err) {
        console.error('[creatorCommerce] appVerifyCommercePayment:', err?.message);
        return res.status(500).json({ success: false, message: 'Verification error. Please contact support if money was deducted.' });
    }
}

// =============================================================================
// 6. ADMIN PANEL — COLLECTION VERIFICATION, 30-DAY SETTLEMENT, PAYOUTS & PROFITABILITY
// =============================================================================

export async function adminCommerceOverview(req, res) {
    try {
        const [agg, payoutAgg, rewardAgg, byTeacher, pendingPayoutsCount, cfg] = await Promise.all([
            CreatorEarningLedger.aggregate([
                {
                    $group: {
                        _id: null,
                        salesCount: { $sum: 1 },
                        grossPaise: { $sum: '$grossAmountPaise' },
                        gatewayFeePaise: { $sum: '$razorpayFeePaise' },
                        gstOnGatewayPaise: { $sum: '$gstOnGatewayPaise' },
                        gstOnSalePaise: { $sum: { $ifNull: ['$gstOnSalePaise', 0] } },
                        platformFeePaise: { $sum: '$platformFeePaise' },
                        gstOnPlatformFeePaise: { $sum: '$gstOnPlatformFeePaise' },
                        teacherEarningPaise: { $sum: '$teacherEarningPaise' },
                        pendingVerifyCount: {
                            $sum: { $cond: [{ $eq: ['$adminVerifyStatus', 'pending'] }, 1, 0] },
                        },
                        settlingCount: {
                            $sum: { $cond: [{ $eq: ['$dispatchedStatus', 'settling'] }, 1, 0] },
                        },
                    },
                },
            ]),
            CreatorPayoutRequest.aggregate([
                { $match: { status: 'paid' } },
                {
                    $group: {
                        _id: null,
                        paidRequestsCount: { $sum: 1 },
                        grossPaidPaise: { $sum: '$amountPaise' },
                        withdrawalFeePaise: { $sum: { $ifNull: ['$withdrawalFeePaise', 0] } },
                        netPaidOutPaise: { $sum: { $ifNull: ['$netPayoutPaise', '$amountPaise'] } },
                    },
                },
            ]),
            Creator.aggregate([
                {
                    $group: {
                        _id: null,
                        totalRewardsPaise: { $sum: { $ifNull: ['$wallet.totalRewardEarnedPaise', 0] } },
                    },
                },
            ]),
            CreatorEarningLedger.aggregate([
                {
                    $group: {
                        _id: '$creatorId',
                        creatorCode: { $first: '$creatorCode' },
                        salesCount: { $sum: 1 },
                        grossPaise: { $sum: '$grossAmountPaise' },
                        platformFeePaise: { $sum: '$platformFeePaise' },
                        teacherEarningPaise: { $sum: '$teacherEarningPaise' },
                    },
                },
                { $sort: { grossPaise: -1 } },
                { $limit: 50 },
            ]),
            CreatorPayoutRequest.countDocuments({ status: { $in: ['requested', 'processing'] } }),
            getMonetizationConfig(),
        ]);

        const s = agg[0] || {
            salesCount: 0,
            grossPaise: 0,
            gatewayFeePaise: 0,
            gstOnGatewayPaise: 0,
            gstOnSalePaise: 0,
            platformFeePaise: 0,
            gstOnPlatformFeePaise: 0,
            teacherEarningPaise: 0,
            pendingVerifyCount: 0,
            settlingCount: 0,
        };
        const p = payoutAgg[0] || {
            paidRequestsCount: 0,
            grossPaidPaise: 0,
            withdrawalFeePaise: 0,
            netPaidOutPaise: 0,
        };
        const rewardsPaidPaise = rewardAgg[0]?.totalRewardsPaise || 0;
        const estimatedNetCompanyProfitPaise =
            (s.platformFeePaise || 0) + (p.withdrawalFeePaise || 0) - rewardsPaidPaise;

        return res.json({
            success: true,
            summary: {
                ...s,
                withdrawalFeePaise: p.withdrawalFeePaise || 0,
                netPaidOutPaise: p.netPaidOutPaise || 0,
                rewardsPaidPaise,
                estimatedNetCompanyProfitPaise,
            },
            byTeacher,
            pendingPayoutsCount,
            config: cfg,
            profitabilityAudit: calculateTargetProfitability(cfg),
        });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load commerce overview.' });
    }
}

export async function adminListLedger(req, res) {
    try {
        const filter = {};
        if (['pending', 'verified', 'held'].includes(req.query?.status)) filter.adminVerifyStatus = req.query.status;
        if (['locked', 'settling', 'available', 'paid'].includes(req.query?.dispatchedStatus)) {
            filter.dispatchedStatus = req.query.dispatchedStatus;
        }
        if (req.query?.creatorCode) filter.creatorCode = String(req.query.creatorCode).toUpperCase().trim();
        if (req.query?.q) {
            const rx = new RegExp(String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            filter.$or = [{ studentName: rx }, { itemTitle: rx }, { creatorCode: rx }, { orderId: rx }];
        }
        const items = await CreatorEarningLedger.find(filter).sort({ createdAt: -1 }).limit(150).lean();
        return res.json({ success: true, items });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load transaction ledger.' });
    }
}

export async function adminVerifyLedgerEntry(req, res) {
    try {
        const { status, adminNote = '', forceSettleNow = false } = req.body || {};
        if (!['verified', 'held'].includes(status)) {
            return res.status(400).json({ success: false, message: 'Status must be verified or held.' });
        }
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid ledger ID.' });

        const reviewer = getAdminActor(req);
        const prev = await CreatorEarningLedger.findById(req.params.id).lean();
        if (!prev) return res.status(404).json({ success: false, message: 'Ledger entry not found.' });

        const updated = await CreatorEarningLedger.findByIdAndUpdate(
            prev._id,
            {
                $set: {
                    adminVerifyStatus: status,
                    adminNote: String(adminNote || '').trim().slice(0, 400),
                    verifiedBy: reviewer,
                    verifiedAt: new Date(),
                },
            },
            { new: true }
        ).lean();

        if (status === 'verified') {
            await evaluateAndReleaseSettledEarnings({
                creatorId: prev.creatorId,
                forceLedgerIds: forceSettleNow ? [prev._id] : [],
                skipCooldown: true,
            });
            const after = await CreatorEarningLedger.findById(prev._id).lean();
            if (after?.dispatchedStatus === 'settling') {
                void notifyTeacherActivity({
                    creatorId: prev.creatorId,
                    type: 'sale',
                    title: `Sale Verified · 30-Day Settlement Active`,
                    message: `Admin verified "${prev.itemTitle}". ₹${(prev.teacherEarningPaise / 100).toFixed(2)} releases on ${new Date(after.settlementReleaseAt).toLocaleDateString('en-IN')}.`,
                });
            }
            return res.json({ success: true, item: after || updated });
        }

        return res.json({ success: true, item: updated });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not update ledger verification.' });
    }
}

export async function adminRunSettlementSweep(req, res) {
    try {
        const result = await evaluateAllDueSettlements();
        return res.json({ success: true, ...result });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not run settlement sweep.' });
    }
}

export async function adminListPayouts(req, res) {
    try {
        const filter = ['requested', 'processing', 'paid', 'rejected'].includes(req.query?.status)
            ? { status: req.query.status }
            : {};
        const items = await CreatorPayoutRequest.find(filter).sort({ createdAt: -1 }).limit(120).lean();
        return res.json({ success: true, items });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load payouts queue.' });
    }
}

export async function adminProcessPayout(req, res) {
    try {
        const { status, utrReference = '', adminNote = '' } = req.body || {};
        if (!['processing', 'paid', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: 'Status must be processing, paid, or rejected.' });
        }
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid payout ID.' });

        const prev = await CreatorPayoutRequest.findById(req.params.id).lean();
        if (!prev) return res.status(404).json({ success: false, message: 'Payout request not found.' });
        if (prev.status === 'paid' || prev.status === 'rejected') {
            return res.status(409).json({ success: false, message: `Payout already finalized as ${prev.status}.` });
        }

        const claimed = await CreatorPayoutRequest.findOneAndUpdate(
            { _id: prev._id, status: prev.status },
            {
                $set: {
                    status,
                    utrReference: String(utrReference || '').trim().slice(0, 80),
                    adminNote: String(adminNote || '').trim().slice(0, 400),
                    processedBy: getAdminActor(req),
                    processedAt: new Date(),
                },
            },
            { new: true }
        ).lean();
        if (!claimed) return res.status(409).json({ success: false, message: 'Concurrent payout update detected.' });

        if (status === 'paid') {
            const feePaise = Number(claimed.withdrawalFeePaise || 0);
            const netPaise = Number(claimed.netPayoutPaise || claimed.amountPaise);
            await Creator.updateOne(
                { _id: claimed.creatorId },
                {
                    $inc: {
                        'wallet.pendingPayoutPaise': -claimed.amountPaise,
                        'wallet.totalPaidOutPaise': netPaise,
                        'wallet.totalWithdrawalFeesPaidPaise': feePaise,
                    },
                    $set: { 'wallet.updatedAt': new Date() },
                }
            );
            void notifyTeacherActivity({
                creatorId: claimed.creatorId,
                type: 'payout',
                title: `Payout ₹${(netPaise / 100).toFixed(2)} Sent to Bank!`,
                message: `Bank transfer completed${claimed.utrReference ? ` (UTR: ${claimed.utrReference})` : ''}. Gross wallet debit: ₹${(claimed.amountPaise / 100).toFixed(0)} (5% withdrawal fee: ₹${(feePaise / 100).toFixed(2)}).`,
            });
        } else if (status === 'rejected') {
            await Creator.updateOne(
                { _id: claimed.creatorId },
                {
                    $inc: {
                        'wallet.pendingPayoutPaise': -claimed.amountPaise,
                        'wallet.availablePaise': claimed.amountPaise,
                    },
                    $set: { 'wallet.updatedAt': new Date() },
                }
            );
            void notifyTeacherActivity({
                creatorId: claimed.creatorId,
                type: 'payout',
                title: `Withdrawal ₹${(claimed.amountPaise / 100).toFixed(0)} Returned to Wallet`,
                message: claimed.adminNote || 'Request rejected — funds refunded to your available wallet.',
            });
        }

        return res.json({ success: true, item: claimed });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not process payout.' });
    }
}

export async function adminGetMonetizationConfig(req, res) {
    try {
        const cfg = await getMonetizationConfig();
        return res.json({
            success: true,
            config: cfg,
            profitabilityAudit: calculateTargetProfitability(cfg),
        });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not load monetization config.' });
    }
}

export async function adminSaveMonetizationConfig(req, res) {
    try {
        const normalized = normalizeMonetizationConfig(req.body || {});
        const profitabilityAudit = calculateTargetProfitability(normalized);
        if (!profitabilityAudit.isProfitableAtAllTiers && !req.body?.allowLossOverride) {
            return res.status(400).json({
                success: false,
                code: 'UNPROFITABLE_TARGET_CONFIG',
                message: 'One or more target rewards exceed AIPC fee margins. Lower rewards or adjust fees so AIPC stays profitable at every tier.',
                profitabilityAudit,
            });
        }

        const doc = await CreatorPlatformConfig.findOneAndUpdate(
            { key: 'default' },
            { $set: { monetization: normalized, updatedBy: getAdminActor(req) } },
            { upsert: true, new: true }
        ).select('monetization').lean();

        const savedCfg = normalizeMonetizationConfig(doc?.monetization || normalized);
        invalidateMonetizationConfigCache();
        return res.json({
            success: true,
            config: savedCfg,
            profitabilityAudit: calculateTargetProfitability(savedCfg),
        });
    } catch {
        return res.status(500).json({ success: false, message: 'Could not save monetization config.' });
    }
}
