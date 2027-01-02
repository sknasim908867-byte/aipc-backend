import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { OAuth2Client } from 'google-auth-library';
import admin from '../config/firebase.js';
import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorReport from '../models/CreatorReport.js';
import CreatorReview from '../models/CreatorReview.js';
import TeacherPlaylist from '../models/TeacherPlaylist.js';
import CreatorClass from '../models/CreatorClass.js';
import { CreatorEnrollment } from '../models/CreatorCommerce.js';
import User from '../models/userModel.js';
import {
    bumpDiscoverCatalogVersion,
    getDiscoverCatalogVersion,
    getMonetizationConfig,
} from '../services/creatorMilestoneService.js';
import { invalidate as invalidateSuperCache } from '../middleware/superCache.js';
import { parseQuestionsFromSpreadsheet } from '../utils/creatorSpreadsheetParser.js';
import {
    assertCreatorCanPublish,
    buildCreatorQuotaSnapshot,
    consumePushQuota,
    getCreatorPlatformConfig,
    resolveCreatorLimits,
    sendBrandedCreatorBroadcast,
} from '../services/creatorPlatformService.js';
import {
    triggerExamResultAutomation,
    triggerWelcomeAutomation,
} from '../services/creatorAutomationService.js';
import {
    CREATOR_BRANDING_SELECT,
    normalizeCreatorBranding,
} from '../services/creatorBrandingResolver.js';

const googleOAuthClient = new OAuth2Client();

function stripEnvValue(val) {
    return String(val || '').trim().replace(/^['"]|['"]$/g, '').trim();
}

function getAllowedGoogleClientIds() {
    const raw = [
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_MAIN_CLIENT_ID,
        process.env.GOOGLE_WEB_CLIENT_ID,
    ];
    return [...new Set(raw.map(stripEnvValue).filter(Boolean))];
}

function signCreatorToken(creatorId) {
    if (!process.env.JWT_SECRET) {
        throw new Error('JWT_SECRET is not configured on the server.');
    }
    return jwt.sign(
        { id: String(creatorId), role: 'creator' },
        process.env.JWT_SECRET,
        { expiresIn: '30d' }
    );
}

function sanitizeCreatorResponse(creator) {
    if (!creator) return null;
    const obj = typeof creator.toObject === 'function' ? creator.toObject() : { ...creator };
    delete obj.password;
    return obj;
}

function normalizeQuestionInput(raw) {
    const questionText = String(raw?.questionText ?? raw?.question ?? '').trim();
    const rawOptions = Array.isArray(raw?.options) ? raw.options : [];
    const options = rawOptions.map((o) => String(o ?? '').trim()).filter(Boolean);
    const correctIndex = Number(raw?.correctIndex);

    if (!questionText) {
        return { error: 'Question text is required.' };
    }
    if (options.length < 2 || options.length > 6) {
        return { error: 'Each question must have between 2 and 6 non-empty options.' };
    }
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
        return { error: 'correctIndex must point to a valid option.' };
    }

    const q = {
        questionText,
        options,
        correctIndex,
        explanation: String(raw?.explanation ?? '').trim(),
        subject: String(raw?.subject || 'General').trim(),
        difficulty: ['Easy', 'Medium', 'Hard'].includes(raw?.difficulty) ? raw.difficulty : 'Medium',
    };

    if (raw?.marks !== undefined && raw?.marks !== '' && !Number.isNaN(Number(raw.marks))) {
        q.marks = Math.max(0, Number(raw.marks));
    }
    if (
        raw?.negativeMarks !== undefined &&
        raw?.negativeMarks !== '' &&
        !Number.isNaN(Number(raw.negativeMarks))
    ) {
        q.negativeMarks = Math.max(0, Number(raw.negativeMarks));
    }

    return { question: q };
}

async function computeAndPersistExamRanks(examId) {
    const ordered = await CreatorExamResult.find({ examId })
        .sort({ score: -1, timeTakenSeconds: 1, submittedAt: 1 })
        .select('_id score timeTakenSeconds')
        .lean();

    const total = ordered.length || 1;
    if (ordered.length === 0) return { totalParticipants: 0 };

    const bulkOps = ordered.map((doc, idx) => {
        const rank = idx + 1;
        const percentile =
            total === 1 ? 100 : Math.round(((total - rank) / (total - 1)) * 1000) / 10;
        return {
            updateOne: {
                filter: { _id: doc._id },
                update: { $set: { rank, totalParticipants: total, percentile } },
            },
        };
    });

    await CreatorExamResult.bulkWrite(bulkOps);
    return { totalParticipants: total };
}

// ======================================================================================
// 🔐 CREATOR AUTH CONTROLLERS
// ======================================================================================

export async function registerCreator(req, res) {
    try {
        const {
            name,
            email,
            password,
            channelName,
            category,
            bio,
            youtubeUrl,
            telegramUrl,
            phone,
            creatorCode,
        } = req.body || {};

        if (!name || !email || !password || !channelName) {
            return res.status(400).json({
                success: false,
                message: 'Name, email, password, and channel/coaching name are required.',
            });
        }

        if (String(password).length < 6) {
            return res.status(400).json({
                success: false,
                message: 'Password must be at least 6 characters long.',
            });
        }

        const normalizedEmail = String(email).toLowerCase().trim();
        const existingEmail = await Creator.findOne({ email: normalizedEmail }).lean();
        if (existingEmail) {
            return res.status(409).json({
                success: false,
                message: 'A creator account with this email already exists.',
            });
        }

        let normalizedCode;
        if (creatorCode && String(creatorCode).trim()) {
            normalizedCode = String(creatorCode)
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, '');
            if (normalizedCode.length < 4 || normalizedCode.length > 16) {
                return res.status(400).json({
                    success: false,
                    message: 'Creator Code must be 4–16 alphanumeric characters.',
                });
            }
            const codeTaken = await Creator.exists({ creatorCode: normalizedCode });
            if (codeTaken) {
                return res.status(409).json({
                    success: false,
                    message: `Creator Code "${normalizedCode}" is already taken.`,
                });
            }
        }

        const config = await getCreatorPlatformConfig();
        const rawOrgType = String(req.body?.orgType || 'coaching').trim().toLowerCase();
        const orgType = ['coaching', 'school', 'college', 'youtuber', 'educator'].includes(rawOrgType)
            ? rawOrgType
            : 'coaching';

        const creator = await Creator.create({
            name: String(name).trim(),
            email: normalizedEmail,
            password: String(password),
            channelName: String(channelName).trim(),
            category: String(category || 'General').trim(),
            orgType,
            bio: String(bio || '').trim(),
            youtubeUrl: String(youtubeUrl || '').trim(),
            telegramUrl: String(telegramUrl || '').trim(),
            phone: String(phone || '').trim(),
            approvalStatus: config?.requireApprovalForNew ? 'pending' : 'approved',
            lastLoginAt: new Date(),
            lastActiveAt: new Date(),
            ...(normalizedCode ? { creatorCode: normalizedCode } : {}),
        });

        const token = signCreatorToken(creator._id);
        return res.status(201).json({
            success: true,
            message: config?.requireApprovalForNew
                ? 'Studio created! Pending admin approval before going LIVE.'
                : 'Creator account registered successfully.',
            token,
            creator: sanitizeCreatorResponse(creator),
        });
    } catch (err) {
        console.error('❌ [CREATOR AUTH] register error:', err);
        if (err?.code === 11000) {
            const key = Object.keys(err?.keyPattern || err?.keyValue || {})[0];
            const msg =
                key === 'creatorCode'
                    ? 'This Creator Code is already taken. Try another code or leave it blank.'
                    : key === 'email'
                    ? 'A creator account with this email already exists.'
                    : 'An account with these details already exists.';
            return res.status(409).json({ success: false, message: msg });
        }
        if (err?.name === 'ValidationError') {
            const firstErr = Object.values(err.errors || {})[0]?.message;
            return res.status(400).json({
                success: false,
                message: firstErr || err.message || 'Invalid registration details.',
            });
        }
        return res.status(500).json({
            success: false,
            message: err?.message || 'Registration failed.',
        });
    }
}

export async function loginCreator(req, res) {
    try {
        const { email, password } = req.body || {};
        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: 'Email and password are required.',
            });
        }

        const normalizedEmail = String(email).toLowerCase().trim();
        const creator = await Creator.findOne({ email: normalizedEmail }).select('+password');
        if (!creator) {
            return res.status(401).json({
                success: false,
                message: 'Invalid email or password.',
            });
        }

        if (creator.isActive === false || creator.approvalStatus === 'blocked') {
            return res.status(403).json({
                success: false,
                message: creator.statusReason
                    ? `Creator account is blocked: ${creator.statusReason}`
                    : 'Creator account is blocked. Contact support.',
            });
        }

        const isMatch = await creator.matchPassword(String(password));
        if (!isMatch) {
            const message =
                creator.authSource === 'google'
                    ? 'This account uses Google Sign-In. Please click "Continue with Google".'
                    : 'Invalid email or password.';
            return res.status(401).json({
                success: false,
                message,
            });
        }

        await Creator.updateOne(
            { _id: creator._id },
            { $set: { lastLoginAt: new Date(), lastActiveAt: new Date() } }
        ).catch(() => {});

        const token = signCreatorToken(creator._id);
        return res.json({
            success: true,
            token,
            creator: sanitizeCreatorResponse(creator),
        });
    } catch (err) {
        console.error('❌ [CREATOR AUTH] login error:', err);
        return res.status(500).json({
            success: false,
            message: 'Login failed due to server error.',
        });
    }
}

export async function getCreatorAuthConfig(req, res) {
    const ids = getAllowedGoogleClientIds();
    res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=180');
    return res.json({
        success: true,
        firebaseAuthEnabled: Boolean(admin?.apps?.length),
        googleClientId: ids[0] || null,
    });
}

async function verifyCreatorGoogleToken(rawToken) {
    const firebaseReady = Boolean(admin?.apps?.length);
    const clientIds = getAllowedGoogleClientIds();

    if (!firebaseReady && clientIds.length === 0) {
        return { errorStatus: 503, errorMessage: 'Google Sign-In is not configured on the server.' };
    }

    // Primary: Firebase ID Token (matches student login project aipc-486414-ed610)
    if (firebaseReady) {
        try {
            const decoded = await admin.auth().verifyIdToken(rawToken);
            if (!decoded?.email) {
                return { errorStatus: 401, errorMessage: 'Google account did not provide an email address.' };
            }
            if (decoded.email_verified !== true) {
                return { errorStatus: 401, errorMessage: 'A verified Google email address is required.' };
            }
            return {
                provider: 'firebase',
                email: String(decoded.email).toLowerCase().trim(),
                googleSub: String(decoded.uid || '').trim(),
                name: String(decoded.name || '').trim().slice(0, 100),
                picture: String(decoded.picture || '').trim(),
            };
        } catch (fbErr) {
            if (clientIds.length === 0) {
                console.error('❌ [CREATOR GOOGLE AUTH] Firebase verify failed:', fbErr?.message || fbErr);
                return { errorStatus: 401, errorMessage: 'Google sign-in token is invalid or expired. Please try again.' };
            }
        }
    }

    // Fallback: Google Identity Services ID Token (backward compatibility)
    try {
        const ticket = await googleOAuthClient.verifyIdToken({
            idToken: rawToken,
            audience: clientIds,
        });
        const payload = ticket.getPayload();
        if (!payload?.email || payload?.email_verified !== true) {
            return { errorStatus: 401, errorMessage: 'A verified Google email address is required.' };
        }
        return {
            provider: 'gis',
            email: String(payload.email).toLowerCase().trim(),
            googleSub: String(payload.sub || '').trim(),
            name: String(payload.name || '').trim().slice(0, 100),
            picture: String(payload.picture || '').trim(),
        };
    } catch (verifyErr) {
        console.error('❌ [CREATOR GOOGLE AUTH] token verify failed:', verifyErr?.message || verifyErr);
        return { errorStatus: 401, errorMessage: 'Google sign-in token is invalid or expired. Please try again.' };
    }
}

export async function googleAuthCreator(req, res) {
    try {
        const rawToken = String(req.body?.idToken || req.body?.token || req.body?.credential || '').trim();
        if (!rawToken) {
            return res.status(400).json({
                success: false,
                message: 'Google sign-in token is required.',
            });
        }

        const verified = await verifyCreatorGoogleToken(rawToken);
        if (verified.errorStatus) {
            return res.status(verified.errorStatus).json({
                success: false,
                message: verified.errorMessage,
            });
        }

        const normalizedEmail = verified.email;
        const googleSub = verified.googleSub;
        const safeName =
            verified.name.length >= 2
                ? verified.name
                : normalizedEmail.split('@')[0].slice(0, 100) || 'Creator';
        const googlePic = verified.picture;

        let creator = await Creator.findOne({ email: normalizedEmail }).lean();
        if (creator) {
            if (creator.isActive === false) {
                return res.status(403).json({
                    success: false,
                    message: 'Creator account is suspended. Contact support.',
                });
            }

            const patch = {};
            if (googleSub && creator.googleId !== googleSub) patch.googleId = googleSub;
            if (googlePic && !creator.avatarUrl) patch.avatarUrl = googlePic;
            if (Object.keys(patch).length > 0) {
                await Creator.updateOne({ _id: creator._id }, { $set: patch });
                creator = { ...creator, ...patch };
            }

            const token = signCreatorToken(creator._id);
            return res.json({
                success: true,
                isNewCreator: false,
                token,
                creator: sanitizeCreatorResponse(creator),
            });
        }

        let normalizedCode;
        const rawCode = req.body?.creatorCode;
        if (rawCode && String(rawCode).trim()) {
            normalizedCode = String(rawCode)
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, '');
            if (normalizedCode.length < 4 || normalizedCode.length > 16) {
                return res.status(400).json({
                    success: false,
                    message: 'Creator Code must be 4–16 alphanumeric characters.',
                });
            }
            const codeTaken = await Creator.exists({ creatorCode: normalizedCode });
            if (codeTaken) {
                return res.status(409).json({
                    success: false,
                    message: `Creator Code "${normalizedCode}" is already taken.`,
                });
            }
        }

        const rawChannel = String(req.body?.channelName || '').trim().slice(0, 120);
        const defaultChannel = `${safeName}'s Studio`.slice(0, 120);
        const channelName = rawChannel.length >= 2 ? rawChannel : defaultChannel.length >= 2 ? defaultChannel : 'Creator Studio';
        const category = String(req.body?.category || 'General').trim() || 'General';
        const randomPassword = crypto.randomBytes(32).toString('hex');

        const config = await getCreatorPlatformConfig();
        const rawOrgType = String(req.body?.orgType || 'coaching').trim().toLowerCase();
        const orgType = ['coaching', 'school', 'college', 'youtuber', 'educator'].includes(rawOrgType)
            ? rawOrgType
            : 'coaching';

        const created = await Creator.create({
            name: safeName.length >= 2 ? safeName : 'Creator',
            email: normalizedEmail,
            password: randomPassword,
            channelName,
            category,
            orgType,
            avatarUrl: googlePic,
            authSource: 'google',
            googleId: googleSub,
            approvalStatus: config?.requireApprovalForNew ? 'pending' : 'approved',
            lastLoginAt: new Date(),
            lastActiveAt: new Date(),
            ...(normalizedCode ? { creatorCode: normalizedCode } : {}),
        });

        const token = signCreatorToken(created._id);
        return res.status(201).json({
            success: true,
            isNewCreator: true,
            message: 'Creator studio created with Google!',
            token,
            creator: sanitizeCreatorResponse(created),
        });
    } catch (err) {
        console.error('❌ [CREATOR GOOGLE AUTH] error:', err);
        if (err?.code === 11000) {
            return res.status(409).json({
                success: false,
                message: 'A creator account or Creator Code with these details already exists.',
            });
        }
        return res.status(500).json({
            success: false,
            message: err?.message || 'Google sign-in failed.',
        });
    }
}

export async function getCreatorMe(req, res) {
    return res.json({
        success: true,
        creator: sanitizeCreatorResponse(req.creator),
    });
}

export async function updateCreatorProfile(req, res) {
    try {
        const allowed = [
            'name',
            'channelName',
            'bio',
            'category',
            'orgType',
            'tagline',
            'defaultExamInstructions',
            'brandColor',
            'address',
            'websiteUrl',
            'youtubeUrl',
            'telegramUrl',
            'avatarUrl',
            'phone',
            'whatsappNumber',
            'whatsappGroupUrl',
        ];
        const updates = {};
        for (const field of allowed) {
            if (req.body?.[field] !== undefined) {
                updates[field] = String(req.body[field]).trim();
            }
        }
        if (updates.orgType && !['coaching', 'school', 'college', 'youtuber', 'educator'].includes(updates.orgType)) {
            delete updates.orgType;
        }
        if (updates.brandColor && !/^#[0-9a-fA-F]{6}$/.test(updates.brandColor)) {
            updates.brandColor = '#6366f1';
        }
        for (const urlField of ['websiteUrl', 'youtubeUrl', 'telegramUrl', 'avatarUrl', 'whatsappGroupUrl']) {
            if (updates[urlField] && !/^https?:\/\//i.test(updates[urlField])) {
                delete updates[urlField];
            }
        }
        if (Array.isArray(req.body?.batches)) {
            updates.batches = [...new Set(req.body.batches.map((b) => String(b || '').trim()).filter(Boolean))].slice(0, 30);
        }
        if (Array.isArray(req.body?.subjects)) {
            updates.subjects = [...new Set(req.body.subjects.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 20);
        }
        if (Array.isArray(req.body?.languages)) {
            updates.languages = [...new Set(req.body.languages.map((l) => String(l || '').trim()).filter(Boolean))].slice(0, 10);
        }
        if (Array.isArray(req.body?.examTags)) {
            updates.examTags = [...new Set(req.body.examTags.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 20);
        }

        const updated = await Creator.findByIdAndUpdate(
            req.creator._id,
            { $set: updates },
            { new: true, runValidators: true }
        ).lean();
        bumpDiscoverCatalogVersion();

        return res.json({
            success: true,
            creator: sanitizeCreatorResponse(updated),
        });
    } catch (err) {
        return res.status(400).json({
            success: false,
            message: err?.message || 'Failed to update profile.',
        });
    }
}

// ======================================================================================
// 📊 CREATOR PORTAL — DASHBOARD & EXAM MANAGEMENT
// ======================================================================================

export async function getCreatorDashboard(req, res) {
    try {
        const creatorId = req.creator._id;

        const [exams, totalExams, liveExams, totalMembers, recentResults, aggStats, config, openReportsCount, notificationsCount] = await Promise.all([
            CreatorExam.find({ creatorId })
                .select('-questions')
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
            CreatorExam.countDocuments({ creatorId }),
            CreatorExam.countDocuments({ creatorId, status: 'LIVE' }),
            CreatorMembership.countDocuments({ creatorId }),
            CreatorExamResult.find({ creatorId })
                .select('examId examTitle studentName score totalMarks percentage accuracy rank timeTakenSeconds submittedAt')
                .sort({ submittedAt: -1 })
                .limit(15)
                .lean(),
            CreatorExamResult.aggregate([
                { $match: { creatorId: new mongoose.Types.ObjectId(creatorId) } },
                {
                    $group: {
                        _id: null,
                        totalAttempts: { $sum: 1 },
                        avgPercentage: { $avg: '$percentage' },
                        avgAccuracy: { $avg: '$accuracy' },
                    },
                },
            ]),
            getCreatorPlatformConfig(),
            CreatorReport.countDocuments({ creatorId, workflowStatus: { $ne: 'finalized' } }),
            CreatorAnnouncement.countDocuments({ creatorId }),
        ]);

        const summaryAgg = aggStats[0] || {
            totalAttempts: 0,
            avgPercentage: 0,
            avgAccuracy: 0,
        };

        return res.json({
            success: true,
            creator: sanitizeCreatorResponse(req.creator),
            quotas: buildCreatorQuotaSnapshot(req.creator, config),
            platformNotice: config?.globalNotice || '',
            kpis: {
                totalExams,
                liveExams,
                totalStudents: totalMembers,
                totalAttempts: summaryAgg.totalAttempts,
                avgPercentage: Math.round((summaryAgg.avgPercentage || 0) * 10) / 10,
                avgAccuracy: Math.round((summaryAgg.avgAccuracy || 0) * 10) / 10,
                openReportsCount,
                notificationsCount,
            },
            exams,
            recentResults,
        });
    } catch (err) {
        console.error('❌ [CREATOR DASHBOARD] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load dashboard.' });
    }
}

export async function listCreatorExams(req, res) {
    try {
        const exams = await CreatorExam.find({ creatorId: req.creator._id })
            .select('-questions')
            .sort({ createdAt: -1 })
            .lean();
        return res.json({ success: true, exams });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load exams.' });
    }
}

export async function createCreatorExam(req, res) {
    try {
        const {
            title,
            description,
            subject,
            category,
            durationMinutes,
            positiveMarks,
            negativeMarks,
            passPercentage,
            status,
            scheduledAt,
            endsAt,
            shuffleQuestions,
            showSolutions,
            allowRetake,
            questions,
        } = req.body || {};

        if (!title || String(title).trim().length < 3) {
            return res.status(400).json({
                success: false,
                message: 'Exam title must be at least 3 characters.',
            });
        }

        const cleanQuestions = [];
        if (Array.isArray(questions)) {
            for (let i = 0; i < questions.length; i++) {
                const { question, error } = normalizeQuestionInput(questions[i]);
                if (error) {
                    return res.status(400).json({
                        success: false,
                        message: `Question ${i + 1}: ${error}`,
                    });
                }
                cleanQuestions.push(question);
            }
        }

        const validStatus = ['DRAFT', 'LIVE', 'ENDED'].includes(status) ? status : 'DRAFT';
        const config = await getCreatorPlatformConfig();
        const limits = resolveCreatorLimits(req.creator, config);

        const existingExamsCount = await CreatorExam.countDocuments({ creatorId: req.creator._id });
        if (existingExamsCount >= limits.maxExams) {
            return res.status(403).json({
                success: false,
                message: `Exam limit reached (${limits.maxExams} exams max). Contact admin to upgrade your limit.`,
            });
        }
        if (cleanQuestions.length > limits.maxQuestionsPerExam) {
            return res.status(400).json({
                success: false,
                message: `Maximum ${limits.maxQuestionsPerExam} questions allowed per exam.`,
            });
        }
        if (validStatus === 'LIVE') {
            const gate = assertCreatorCanPublish(req.creator, limits, 'publish live exams');
            if (!gate.ok) {
                return res.status(gate.status).json({ success: false, message: gate.message });
            }
            const liveCount = await CreatorExam.countDocuments({ creatorId: req.creator._id, status: 'LIVE' });
            if (liveCount >= limits.maxLiveExams) {
                return res.status(403).json({
                    success: false,
                    message: `Live exam limit reached (${limits.maxLiveExams} active LIVE exams max).`,
                });
            }
            if (cleanQuestions.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Add at least 1 question before publishing an exam LIVE.',
                });
            }
        }

        const isPaid = Boolean(req.body?.isPaid && Number(req.body?.priceInr) > 0);
        const priceInr = isPaid ? Math.min(50000, Math.max(10, Math.round(Number(req.body?.priceInr) || 0))) : 0;

        if (!isPaid) {
            const monoCfg = await getMonetizationConfig();
            if (monoCfg.freeExamLimit > 0) {
                const freeExamsCount = await CreatorExam.countDocuments({
                    creatorId: req.creator._id,
                    isPaid: { $ne: true },
                });
                if (freeExamsCount >= monoCfg.freeExamLimit) {
                    return res.status(403).json({
                        success: false,
                        code: 'FREE_LIMIT_REACHED',
                        message: `Free exam limit (${monoCfg.freeExamLimit}) reached. Set a price to host unlimited paid mock exams or contact AIPC Admin.`,
                    });
                }
            }
        }

        const exam = await CreatorExam.create({
            creatorId: req.creator._id,
            creatorCode: req.creator.creatorCode,
            title: String(title).trim(),
            description: String(description || '').trim(),
            subject: String(subject || 'General').trim(),
            category: String(category || req.creator.category || 'General').trim(),
            batchName: String(req.body?.batchName || '').trim().slice(0, 100),
            classGrade: String(req.body?.classGrade || '').trim().slice(0, 80),
            notifyOnLive: req.body?.notifyOnLive !== false,
            durationMinutes: Math.max(1, Math.min(360, Number(durationMinutes) || 30)),
            positiveMarks: Math.max(0.25, Number(positiveMarks) || 4),
            negativeMarks: Math.max(0, Number(negativeMarks ?? 1)),
            passPercentage: Math.max(0, Math.min(100, Number(passPercentage ?? 33))),
            status: validStatus,
            scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
            endsAt: endsAt ? new Date(endsAt) : null,
            shuffleQuestions: Boolean(shuffleQuestions),
            isPaid,
            priceInr,
            showSolutions: showSolutions !== false,
            allowRetake: allowRetake !== false,
            questions: cleanQuestions,
        });

        await Creator.updateOne(
            { _id: req.creator._id },
            { $inc: { 'stats.totalExams': 1 } }
        );

        // Auto-send branded push notification when created directly as LIVE
        if (validStatus === 'LIVE' && exam.notifyOnLive !== false) {
            consumePushQuota(req.creator, config)
                .then((q) => {
                    if (q.ok) {
                        return sendBrandedCreatorBroadcast({
                            creator: req.creator,
                            title: `LIVE Exam: ${exam.title}`,
                            message: `${exam.totalQuestions} MCQs • ${exam.durationMinutes} min. Open Creator's Hub and attempt now!`,
                            type: 'exam_live',
                            targetBatch: exam.batchName || '',
                            examId: exam._id,
                            sendPush: true,
                        });
                    }
                    return null;
                })
                .catch(() => {});
        }

        return res.status(201).json({
            success: true,
            message: 'Exam created successfully.',
            exam,
        });
    } catch (err) {
        console.error('❌ [CREATE EXAM] error:', err);
        return res.status(400).json({
            success: false,
            message: err?.message || 'Failed to create exam.',
        });
    }
}

export async function getCreatorExamDetail(req, res) {
    try {
        const exam = await CreatorExam.findOne({
            _id: req.params.examId,
            creatorId: req.creator._id,
        }).lean();

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        return res.json({ success: true, exam });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Invalid exam ID.' });
    }
}

export async function updateCreatorExam(req, res) {
    try {
        const exam = await CreatorExam.findOne({
            _id: req.params.examId,
            creatorId: req.creator._id,
        });

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        const editableFields = [
            'title',
            'description',
            'subject',
            'category',
            'batchName',
            'classGrade',
            'notifyOnLive',
            'durationMinutes',
            'positiveMarks',
            'negativeMarks',
            'passPercentage',
            'scheduledAt',
            'endsAt',
            'shuffleQuestions',
            'showSolutions',
            'allowRetake',
        ];

        const prevStatus = exam.status;
        const config = await getCreatorPlatformConfig();
        const limits = resolveCreatorLimits(req.creator, config);

        for (const field of editableFields) {
            if (req.body?.[field] !== undefined) {
                exam[field] = req.body[field];
            }
        }

        if (req.body?.isPaid !== undefined || req.body?.priceInr !== undefined) {
            const wasPaid = Boolean(exam.isPaid);
            const p = Number(req.body?.priceInr ?? exam.priceInr ?? 0);
            const nextPaid = Boolean(req.body?.isPaid !== undefined ? req.body.isPaid : p > 0) && p > 0;
            if (!nextPaid && wasPaid) {
                const monoCfg = await getMonetizationConfig();
                if (monoCfg.freeExamLimit > 0) {
                    const freeExamsCount = await CreatorExam.countDocuments({
                        creatorId: req.creator._id,
                        isPaid: { $ne: true },
                        _id: { $ne: exam._id },
                    });
                    if (freeExamsCount >= monoCfg.freeExamLimit) {
                        return res.status(403).json({
                            success: false,
                            code: 'FREE_LIMIT_REACHED',
                            message: `Free exam limit (${monoCfg.freeExamLimit}) reached.`,
                        });
                    }
                }
            }
            exam.isPaid = nextPaid;
            exam.priceInr = nextPaid ? Math.min(50000, Math.max(10, Math.round(p))) : 0;
        }

        if (Array.isArray(req.body?.questions)) {
            if (req.body.questions.length > limits.maxQuestionsPerExam) {
                return res.status(400).json({
                    success: false,
                    message: `Maximum ${limits.maxQuestionsPerExam} questions allowed per exam.`,
                });
            }
            const cleanQuestions = [];
            for (let i = 0; i < req.body.questions.length; i++) {
                const { question, error } = normalizeQuestionInput(req.body.questions[i]);
                if (error) {
                    return res.status(400).json({
                        success: false,
                        message: `Question ${i + 1}: ${error}`,
                    });
                }
                cleanQuestions.push(question);
            }
            exam.questions = cleanQuestions;
        }

        if (req.body?.status !== undefined) {
            if (!['DRAFT', 'LIVE', 'ENDED'].includes(req.body.status)) {
                return res.status(400).json({ success: false, message: 'Invalid exam status.' });
            }
            if (req.body.status === 'LIVE') {
                const gate = assertCreatorCanPublish(req.creator, limits, 'publish live exams');
                if (!gate.ok) {
                    return res.status(gate.status).json({ success: false, message: gate.message });
                }
                if (prevStatus !== 'LIVE') {
                    const liveCount = await CreatorExam.countDocuments({
                        creatorId: req.creator._id,
                        status: 'LIVE',
                        _id: { $ne: exam._id },
                    });
                    if (liveCount >= limits.maxLiveExams) {
                        return res.status(403).json({
                            success: false,
                            message: `Live exam limit reached (${limits.maxLiveExams} active LIVE exams max).`,
                        });
                    }
                }
                if (!exam.questions || exam.questions.length === 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Cannot set exam LIVE with 0 questions. Add questions first.',
                    });
                }
            }
            exam.status = req.body.status;
        }

        if (exam.status === 'LIVE' && (!exam.questions || exam.questions.length === 0)) {
            return res.status(400).json({
                success: false,
                message: 'A LIVE exam must keep at least 1 question. Move it to DRAFT first or add a replacement.',
            });
        }

        await exam.save();

        // Auto-send branded push notification when exam transitions DRAFT/ENDED → LIVE
        let notified = false;
        if (prevStatus !== 'LIVE' && exam.status === 'LIVE' && exam.notifyOnLive !== false) {
            try {
                const q = await consumePushQuota(req.creator, config);
                if (q.ok) {
                    await sendBrandedCreatorBroadcast({
                        creator: req.creator,
                        title: `LIVE Exam: ${exam.title}`,
                        message: `${exam.totalQuestions} MCQs • ${exam.durationMinutes} min. Open Creator's Hub and attempt now!`,
                        type: 'exam_live',
                        targetBatch: exam.batchName || '',
                        examId: exam._id,
                        sendPush: true,
                    });
                    notified = true;
                }
            } catch {
                // Non-blocking
            }
        }

        return res.json({
            success: true,
            message: notified
                ? `Exam is LIVE and students were notified under "${req.creator.channelName}"!`
                : 'Exam updated.',
            exam,
            notified,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Update failed.' });
    }
}

export async function deleteCreatorExam(req, res) {
    try {
        const exam = await CreatorExam.findOneAndDelete({
            _id: req.params.examId,
            creatorId: req.creator._id,
        });

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        await Promise.all([
            CreatorExamResult.deleteMany({ examId: exam._id }),
            Creator.updateOne(
                { _id: req.creator._id, 'stats.totalExams': { $gt: 0 } },
                { $inc: { 'stats.totalExams': -1 } }
            ),
        ]);

        return res.json({ success: true, message: 'Exam deleted successfully.' });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to delete exam.' });
    }
}

export async function addManualQuestions(req, res) {
    try {
        const exam = await CreatorExam.findOne({
            _id: req.params.examId,
            creatorId: req.creator._id,
        });

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        const incoming = Array.isArray(req.body?.questions)
            ? req.body.questions
            : req.body?.questionText || req.body?.question
            ? [req.body]
            : [];

        if (incoming.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Provide at least one question to add.',
            });
        }

        const added = [];
        for (let i = 0; i < incoming.length; i++) {
            const { question, error } = normalizeQuestionInput(incoming[i]);
            if (error) {
                return res.status(400).json({
                    success: false,
                    message: `Item ${i + 1}: ${error}`,
                });
            }
            added.push(question);
        }

        exam.questions.push(...added);
        await exam.save();

        return res.status(201).json({
            success: true,
            message: `${added.length} question(s) added.`,
            addedCount: added.length,
            totalQuestions: exam.totalQuestions,
            exam,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to add questions.' });
    }
}

export async function uploadSpreadsheetQuestions(req, res) {
    try {
        const exam = await CreatorExam.findOne({
            _id: req.params.examId,
            creatorId: req.creator._id,
        });

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        if (!req.file?.buffer) {
            return res.status(400).json({
                success: false,
                message: 'Upload a .xlsx or .csv file in the "file" field.',
            });
        }

        const { questions, errors } = parseQuestionsFromSpreadsheet(
            req.file.buffer,
            req.file.originalname
        );

        if (questions.length === 0) {
            return res.status(400).json({
                success: false,
                message: errors[0] || 'No valid questions found in the uploaded file.',
                errors,
            });
        }

        const mode = String(req.body?.mode || req.query?.mode || 'append').toLowerCase();
        if (mode === 'replace') {
            exam.questions = questions;
        } else {
            exam.questions.push(...questions);
        }

        await exam.save();

        return res.json({
            success: true,
            message: `Imported ${questions.length} question(s)${errors.length ? ` (${errors.length} skipped)` : ''}.`,
            addedCount: questions.length,
            totalQuestions: exam.totalQuestions,
            errors,
            exam,
        });
    } catch (err) {
        console.error('❌ [SPREADSHEET UPLOAD] error:', err);
        return res.status(400).json({
            success: false,
            message: err?.message || 'Failed to parse uploaded spreadsheet.',
        });
    }
}

export function downloadQuestionTemplate(req, res) {
    const csv = [
        'question,optionA,optionB,optionC,optionD,correct,explanation,subject,difficulty',
        '"Which constitutional amendment is known as the Mini Constitution?","42nd Amendment","44th Amendment","73rd Amendment","86th Amendment","A","The 42nd Amendment (1976) made widespread changes to the Constitution.","Polity","Medium"',
        '"What is the SI unit of electrical resistance?","Volt","Ampere","Ohm","Watt","C","Ohm (Ω) is the SI unit of electrical resistance.","Physics","Easy"',
    ].join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="aipc-creator-questions-template.csv"');
    return res.send(csv);
}

export async function getCreatorExamLeaderboard(req, res) {
    try {
        const exam = await CreatorExam.findOne({
            _id: req.params.examId,
            creatorId: req.creator._id,
        })
            .select('title subject totalMarks totalQuestions durationMinutes passPercentage status stats')
            .lean();

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        const results = await CreatorExamResult.find({ examId: exam._id })
            .select(
                'studentId studentName studentEmail studentPhotoUrl score totalMarks positiveMarks negativeMarks percentage accuracy passed correctCount wrongCount skippedCount timeTakenSeconds rank percentile attemptNumber submittedAt'
            )
            .sort({ score: -1, timeTakenSeconds: 1, submittedAt: 1 })
            .limit(500)
            .lean();

        const leaderboard = results.map((r, idx) => ({
            ...r,
            rank: idx + 1,
        }));

        const passCount = leaderboard.filter((r) => r.passed).length;
        const avgScore =
            leaderboard.length > 0
                ? Math.round(
                      (leaderboard.reduce((s, r) => s + (r.score || 0), 0) / leaderboard.length) * 100
                  ) / 100
                : 0;
        const highestScore = leaderboard.length > 0 ? leaderboard[0].score : 0;

        return res.json({
            success: true,
            exam,
            summary: {
                totalAttempts: leaderboard.length,
                passCount,
                passRate:
                    leaderboard.length > 0
                        ? Math.round((passCount / leaderboard.length) * 1000) / 10
                        : 0,
                avgScore,
                highestScore,
            },
            leaderboard,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to load leaderboard.' });
    }
}

export async function getCreatorStudents(req, res) {
    try {
        const creatorId = req.creator._id;
        const oid = new mongoose.Types.ObjectId(creatorId);
        const searchQ = String(req.query.q || '').trim().toLowerCase();
        const filter = String(req.query.filter || 'all').trim().toLowerCase();
        const sortBy = String(req.query.sort || 'recent').trim().toLowerCase();
        const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
        const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 100)));

        const [memberships, attemptStats, ledgerAgg, enrollments, reportAgg] = await Promise.all([
            CreatorMembership.find({ creatorId })
                .populate('studentId', 'name email phone photoUrl targetExam targetExams')
                .sort({ joinedAt: -1 })
                .limit(1000)
                .lean(),
            CreatorExamResult.aggregate([
                { $match: { creatorId: oid } },
                {
                    $group: {
                        _id: '$studentId',
                        attempts: { $sum: 1 },
                        bestPercentage: { $max: '$percentage' },
                        avgPercentage: { $avg: '$percentage' },
                        avgAccuracy: { $avg: '$accuracy' },
                        lastAttemptAt: { $max: '$submittedAt' },
                        studentName: { $last: '$studentName' },
                        studentEmail: { $last: '$studentEmail' },
                    },
                },
            ]),
            CreatorMembership.db
                .collection('creatorearningledgers')
                .aggregate([
                    { $match: { creatorId: oid } },
                    {
                        $group: {
                            _id: '$studentId',
                            paidOrdersCount: { $sum: 1 },
                            totalSpentPaise: { $sum: '$grossAmountPaise' },
                            items: { $addToSet: '$itemTitle' },
                            lastPurchaseAt: { $max: '$createdAt' },
                        },
                    },
                ])
                .toArray()
                .catch(() => []),
            CreatorEnrollment.find({ creatorId: oid })
                .select('userId itemType itemTitle amountPaidPaise createdAt')
                .limit(3000)
                .lean()
                .catch(() => []),
            CreatorReport.aggregate([
                { $match: { creatorId: oid } },
                { $group: { _id: '$studentId', reportsCount: { $sum: 1 } } },
            ]).catch(() => []),
        ]);

        const statMap = new Map(attemptStats.map((s) => [String(s._id), s]));
        const paidMap = new Map(ledgerAgg.map((l) => [String(l._id), l]));
        const reportMap = new Map(reportAgg.map((r) => [String(r._id), r.reportsCount]));
        const enrMap = new Map();
        for (const enr of enrollments) {
            const uid = String(enr.userId);
            if (!enrMap.has(uid)) enrMap.set(uid, { titles: [], count: 0, spentPaise: 0, lastAt: null });
            const bucket = enrMap.get(uid);
            bucket.count += 1;
            bucket.spentPaise += Number(enr.amountPaidPaise || 0);
            if (enr.itemTitle) bucket.titles.push(enr.itemTitle);
            if (!bucket.lastAt || new Date(enr.createdAt) > new Date(bucket.lastAt)) bucket.lastAt = enr.createdAt;
        }

        const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const allStudents = memberships.map((m) => {
            const u = m.studentId && typeof m.studentId === 'object' ? m.studentId : null;
            const sid = u ? String(u._id) : String(m.studentId);
            const st = statMap.get(sid);
            const paid = paidMap.get(sid);
            const enr = enrMap.get(sid);
            const attempts = st?.attempts || 0;
            const avgPercentage = Math.round((st?.avgPercentage || 0) * 10) / 10;
            const bestPercentage = Math.round((st?.bestPercentage || 0) * 10) / 10;
            const avgAccuracy = Math.round((st?.avgAccuracy || 0) * 10) / 10;
            const isRecentActive = st?.lastAttemptAt && new Date(st.lastAttemptAt) >= since7d;
            const isPaidBuyer = Boolean((paid && paid.paidOrdersCount > 0) || (enr && enr.spentPaise > 0) || (enr && enr.titles.length > 0));
            const purchasedItems = [...new Set([...(paid?.items || []), ...(enr?.titles || [])])].filter(Boolean);
            const performanceBadge =
                attempts === 0
                    ? 'Inactive'
                    : avgPercentage >= 75
                      ? 'Top Performer'
                      : avgPercentage >= 45
                        ? 'Good'
                        : 'Needs Help';

            return {
                studentId: sid,
                name: u?.name || st?.studentName || 'Student',
                email: u?.email || st?.studentEmail || '',
                phone: u?.phone || '',
                photoUrl: u?.photoUrl || '',
                targetExam: u?.targetExam || (Array.isArray(u?.targetExams) ? u.targetExams[0] : '') || '',
                joinedAt: m.joinedAt,
                attempts,
                avgPercentage,
                bestPercentage,
                avgAccuracy,
                lastAttemptAt: st?.lastAttemptAt || null,
                isActive7d: Boolean(isRecentActive),
                performanceBadge,
                reportsCount: reportMap.get(sid) || 0,
                isPaidBuyer,
                paidOrdersCount: Math.max(paid?.paidOrdersCount || 0, enr?.count || 0),
                totalSpentInr: Math.round(Math.max(paid?.totalSpentPaise || 0, enr?.spentPaise || 0) / 100),
                lastPurchaseAt: paid?.lastPurchaseAt || enr?.lastAt || null,
                purchasedItems,
            };
        });

        const summary = {
            total: allStudents.length,
            paid: allStudents.filter((s) => s.isPaidBuyer).length,
            free: allStudents.filter((s) => !s.isPaidBuyer).length,
            toppers: allStudents.filter((s) => s.performanceBadge === 'Top Performer').length,
            needsHelp: allStudents.filter((s) => s.performanceBadge === 'Needs Help').length,
            inactive: allStudents.filter((s) => s.attempts === 0).length,
            totalRevenueInr: allStudents.reduce((acc, s) => acc + (s.totalSpentInr || 0), 0),
        };

        let filtered = allStudents;
        if (filter === 'paid') filtered = filtered.filter((s) => s.isPaidBuyer);
        else if (filter === 'free') filtered = filtered.filter((s) => !s.isPaidBuyer);
        else if (filter === 'toppers') filtered = filtered.filter((s) => s.performanceBadge === 'Top Performer');
        else if (filter === 'good') filtered = filtered.filter((s) => s.performanceBadge === 'Good');
        else if (filter === 'needs_help') filtered = filtered.filter((s) => s.performanceBadge === 'Needs Help');
        else if (filter === 'inactive') filtered = filtered.filter((s) => s.attempts === 0);

        if (searchQ) {
            filtered = filtered.filter((s) =>
                [s.name, s.email, s.phone, s.targetExam, ...s.purchasedItems]
                    .join(' ')
                    .toLowerCase()
                    .includes(searchQ)
            );
        }

        if (sortBy === 'spent') {
            filtered.sort((a, b) => b.totalSpentInr - a.totalSpentInr || b.avgPercentage - a.avgPercentage);
        } else if (sortBy === 'score') {
            filtered.sort((a, b) => b.avgPercentage - a.avgPercentage || b.attempts - a.attempts);
        } else if (sortBy === 'attempts') {
            filtered.sort((a, b) => b.attempts - a.attempts || b.avgPercentage - a.avgPercentage);
        } else {
            filtered.sort((a, b) => new Date(b.joinedAt) - new Date(a.joinedAt));
        }

        const totalFiltered = filtered.length;
        const students = filtered.slice((page - 1) * limit, page * limit);

        return res.json({
            success: true,
            summary,
            students,
            pagination: {
                page,
                limit,
                total: totalFiltered,
                pages: Math.max(1, Math.ceil(totalFiltered / limit)),
            },
        });
    } catch (err) {
        console.error('❌ [CREATOR STUDENTS] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load students.' });
    }
}

// ======================================================================================
// 📱 MOBILE APP APIs — STUDENT CREATOR'S HUB, LIVE EXAMS & INSTANT RANK
// ======================================================================================

const DISCOVER_CATALOG_TTL_MS = 20_000;
let _discoverCatalogCache = null; // { ver, exp, data }
const CREATOR_PUBLIC_SELECT =
    'name channelName bio avatarUrl youtubeUrl telegramUrl category orgType tagline brandColor address websiteUrl creatorCode isVerified approvalStatus stats subjects languages examTags ratingStats createdAt';

async function getCachedDiscoverCatalog() {
    const now = Date.now();
    const ver = getDiscoverCatalogVersion();
    if (_discoverCatalogCache && _discoverCatalogCache.ver === ver && _discoverCatalogCache.exp > now) {
        return _discoverCatalogCache.data;
    }
    const [rawFeaturedCreators, priorityPlaylists, priorityClasses, priorityPaidExams] = await Promise.all([
        Creator.find({ isActive: true, approvalStatus: { $ne: 'blocked' } })
            .select(CREATOR_PUBLIC_SELECT)
            .sort({ 'ratingStats.average': -1, isVerified: -1, 'stats.totalPlaylists': -1, 'stats.totalAttempts': -1, createdAt: -1 })
            .limit(100)
            .lean(),
        TeacherPlaylist.find({ status: 'published', isFree: false, priceInr: { $gt: 0 } })
            .select('title description subject examTag thumbnailUrl priceInr lessonsCount enrolledCount creatorCode creatorId')
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .sort({ enrolledCount: -1, createdAt: -1 })
            .limit(12)
            .lean(),
        CreatorClass.find({ status: 'published', isFree: false, priceInr: { $gt: 0 } })
            .select('title description subject examTag thumbnailUrl priceInr durationLabel enrolledCount creatorCode creatorId')
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .sort({ enrolledCount: -1, createdAt: -1 })
            .limit(10)
            .lean(),
        CreatorExam.find({ status: 'LIVE', isPaid: true, priceInr: { $gt: 0 } })
            .select('title subject batchName priceInr totalQuestions durationMinutes creatorCode creatorId stats')
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .sort({ enrolledCount: -1, createdAt: -1 })
            .limit(10)
            .lean(),
    ]);
    const data = { rawFeaturedCreators, priorityPlaylists, priorityClasses, priorityPaidExams };
    _discoverCatalogCache = { ver, exp: now + DISCOVER_CATALOG_TTL_MS, data };
    return data;
}

function buildStudentMatchScore(creator, prefs) {
    const hay = [
        creator.category,
        creator.orgType,
        creator.tagline,
        creator.bio,
        creator.channelName,
        ...(creator.subjects || []),
        ...(creator.examTags || []),
        ...(creator.languages || []),
    ]
        .join(' ')
        .toLowerCase();
    const reasons = [];
    let score = 0;

    for (const exam of prefs.exams) {
        const token = String(exam || '').trim().toLowerCase();
        if (token.length >= 2 && hay.includes(token)) {
            score += 40;
            reasons.push(`Matches ${exam}`);
            break;
        }
    }
    for (const sub of prefs.weakSubjects) {
        const token = String(sub || '').trim().toLowerCase();
        if (token.length >= 2 && hay.includes(token)) {
            score += 25;
            reasons.push(`Covers ${sub}`);
            break;
        }
    }
    if (prefs.language) {
        const lang = prefs.language.toLowerCase();
        const langs = (creator.languages || []).map((l) => String(l).toLowerCase());
        if (langs.some((l) => l.includes(lang)) || hay.includes(lang)) {
            score += 18;
            reasons.push(`${prefs.language} friendly`);
        }
    }
    const avg = Number(creator.ratingStats?.average || 0);
    const cnt = Number(creator.ratingStats?.count || 0);
    if (avg >= 4.0 && cnt >= 1) {
        score += avg * 8;
        reasons.push(`Top rated ${avg.toFixed(1)}★`);
    }
    if (creator.isVerified) score += 12;
    if (creator.hasPaidCourses) score += 10;
    return { score, matchReasons: reasons.slice(0, 2) };
}

export async function appDiscoverCreators(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const q = String(req.query.q || '').trim().toLowerCase();
        const orgType = String(req.query.orgType || '').trim().toLowerCase();
        const category = String(req.query.category || '').trim().toLowerCase();
        const subject = String(req.query.subject || '').trim().toLowerCase();
        const language = String(req.query.language || '').trim().toLowerCase();
        const examTag = String(req.query.examTag || '').trim().toLowerCase();
        const priceType = String(req.query.priceType || 'all').trim().toLowerCase();
        const minRating = Number(req.query.minRating) || 0;
        const verifiedOnly = String(req.query.verifiedOnly || '') === 'true' || req.query.verifiedOnly === '1';
        const sortBy = String(req.query.sort || 'recommended').trim().toLowerCase();

        const [memberships, catalog, myResults, myEnrollments, studentUser] = await Promise.all([
            CreatorMembership.find({ studentId }).sort({ joinedAt: -1 }).limit(200).lean(),
            getCachedDiscoverCatalog(),
            CreatorExamResult.find({ studentId })
                .select('examId creatorId creatorCode creatorBranding examTitle score totalMarks percentage rank totalParticipants submittedAt')
                .populate('creatorId', CREATOR_BRANDING_SELECT)
                .sort({ submittedAt: -1 })
                .limit(15)
                .lean(),
            CreatorEnrollment.find({ userId: studentId }).select('itemType itemId').limit(500).lean(),
            mongoose.isValidObjectId(studentId)
                ? User.findById(studentId)
                      .select('targetExams profile.targetExam preferredLanguage appLanguage userPsychology.weakSubjects')
                      .lean()
                      .catch(() => null)
                : null,
        ]);

        const { rawFeaturedCreators, priorityPlaylists, priorityClasses, priorityPaidExams } = catalog;
        const enrolledSet = new Set(myEnrollments.map((e) => `${e.itemType}:${String(e.itemId)}`));
        const paidTeacherBoostIds = new Set([
            ...priorityPlaylists.map((p) => String(p.creatorId?._id || p.creatorId || '')),
            ...priorityClasses.map((c) => String(c.creatorId?._id || c.creatorId || '')),
            ...priorityPaidExams.map((e) => String(e.creatorId?._id || e.creatorId || '')),
        ]);
        const lowestPriceByCreator = new Map();
        const bumpMinPrice = (cid, price) => {
            if (!cid || !(price > 0)) return;
            const prev = lowestPriceByCreator.get(cid);
            if (prev === undefined || price < prev) lowestPriceByCreator.set(cid, price);
        };
        priorityPlaylists.forEach((p) => bumpMinPrice(String(p.creatorId?._id || p.creatorId || ''), p.priceInr));
        priorityClasses.forEach((c) => bumpMinPrice(String(c.creatorId?._id || c.creatorId || ''), c.priceInr));
        priorityPaidExams.forEach((e) => bumpMinPrice(String(e.creatorId?._id || e.creatorId || ''), e.priceInr));

        const langCodeMap = { bn: 'Bengali', hi: 'Hindi', en: 'English' };
        const prefs = {
            exams: [
                ...(Array.isArray(studentUser?.targetExams) ? studentUser.targetExams : []),
                ...String(studentUser?.profile?.targetExam || '')
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
            ].slice(0, 8),
            weakSubjects: Array.isArray(studentUser?.userPsychology?.weakSubjects)
                ? studentUser.userPsychology.weakSubjects.slice(0, 5)
                : [],
            language:
                studentUser?.preferredLanguage ||
                langCodeMap[String(studentUser?.appLanguage || '').toLowerCase()] ||
                '',
        };

        const enrichedAll = rawFeaturedCreators.map((c) => {
            const cid = String(c._id);
            const hasPaidCourses = paidTeacherBoostIds.has(cid);
            const { score, matchReasons } = buildStudentMatchScore({ ...c, hasPaidCourses }, prefs);
            return {
                ...c,
                hasPaidCourses,
                startingPriceInr: lowestPriceByCreator.get(cid) || 0,
                matchScore: score,
                matchReasons,
            };
        });

        // Build facet metadata for filter chips
        const categorySet = new Set();
        const orgSet = new Set();
        const langSet = new Set();
        const subjectSet = new Set();
        for (const c of enrichedAll) {
            if (c.category) categorySet.add(c.category);
            if (c.orgType) orgSet.add(c.orgType);
            (c.languages || []).forEach((l) => l && langSet.add(l));
            (c.subjects || []).forEach((s) => s && subjectSet.add(s));
        }

        const recommendedCreators = [...enrichedAll]
            .sort((a, b) => b.matchScore - a.matchScore || (b.ratingStats?.average || 0) - (a.ratingStats?.average || 0))
            .slice(0, 6);

        let filtered = enrichedAll;
        if (q) {
            filtered = filtered.filter((c) =>
                [
                    c.channelName,
                    c.name,
                    c.category,
                    c.orgType,
                    c.tagline,
                    c.creatorCode,
                    ...(c.subjects || []),
                    ...(c.examTags || []),
                    ...(c.languages || []),
                ]
                    .join(' ')
                    .toLowerCase()
                    .includes(q)
            );
        }
        if (orgType && orgType !== 'all') {
            filtered = filtered.filter((c) => String(c.orgType || '').toLowerCase() === orgType);
        }
        if (category && category !== 'all') {
            filtered = filtered.filter((c) => String(c.category || '').toLowerCase().includes(category));
        }
        if (subject) {
            filtered = filtered.filter((c) =>
                [c.category, c.tagline, ...(c.subjects || []), ...(c.examTags || [])]
                    .join(' ')
                    .toLowerCase()
                    .includes(subject)
            );
        }
        if (language) {
            filtered = filtered.filter((c) =>
                [...(c.languages || []), c.tagline, c.bio].join(' ').toLowerCase().includes(language)
            );
        }
        if (examTag) {
            filtered = filtered.filter((c) =>
                [c.category, c.tagline, c.bio, ...(c.examTags || [])].join(' ').toLowerCase().includes(examTag)
            );
        }
        if (priceType === 'paid') {
            filtered = filtered.filter((c) => c.hasPaidCourses);
        } else if (priceType === 'free') {
            filtered = filtered.filter((c) => !c.hasPaidCourses || (c.stats?.totalPlaylists || 0) > 0);
        }
        if (minRating > 0) {
            filtered = filtered.filter((c) => Number(c.ratingStats?.average || 0) >= minRating);
        }
        if (verifiedOnly) {
            filtered = filtered.filter((c) => Boolean(c.isVerified));
        }

        if (sortBy === 'top_rated') {
            filtered.sort(
                (a, b) =>
                    Number(b.ratingStats?.average || 0) - Number(a.ratingStats?.average || 0) ||
                    Number(b.ratingStats?.count || 0) - Number(a.ratingStats?.count || 0)
            );
        } else if (sortBy === 'popular') {
            filtered.sort((a, b) => (b.stats?.totalStudents || 0) - (a.stats?.totalStudents || 0));
        } else if (sortBy === 'newest') {
            filtered.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        } else if (sortBy === 'price_low') {
            filtered.sort((a, b) => (a.startingPriceInr || 999999) - (b.startingPriceInr || 999999));
        } else {
            filtered.sort((a, b) => {
                const scoreA =
                    a.matchScore +
                    (a.hasPaidCourses ? 500 : 0) +
                    (a.isVerified ? 250 : 0) +
                    (a.ratingStats?.average || 0) * 60 +
                    (a.stats?.totalStudents || 0);
                const scoreB =
                    b.matchScore +
                    (b.hasPaidCourses ? 500 : 0) +
                    (b.isVerified ? 250 : 0) +
                    (b.ratingStats?.average || 0) * 60 +
                    (b.stats?.totalStudents || 0);
                return scoreB - scoreA;
            });
        }

        const featuredCreators = filtered.slice(0, 40);

        const featuredById = new Map(enrichedAll.map((c) => [String(c._id), c]));
        const joinedCreatorIds = memberships.map((m) => m.creatorId);
        const missingJoinedIds = joinedCreatorIds.filter((id) => !featuredById.has(String(id)));
        const fetchedMissing = missingJoinedIds.length
            ? await Creator.find({ _id: { $in: missingJoinedIds }, isActive: true, approvalStatus: { $ne: 'blocked' } })
                  .select(CREATOR_PUBLIC_SELECT)
                  .lean()
            : [];
        const fetchedMap = new Map(fetchedMissing.map((c) => [String(c._id), c]));
        const joinedCreators = joinedCreatorIds
            .map((id) => featuredById.get(String(id)) || fetchedMap.get(String(id)))
            .filter(Boolean);

        const enrichedRecentResults = myResults.map((r) => ({
            ...r,
            creatorBranding: normalizeCreatorBranding(r.creatorBranding || r.creatorId),
        }));

        const priorityPaidCourses = [
            ...priorityPlaylists.map((p) => ({
                itemType: 'playlist',
                itemId: String(p._id),
                title: p.title,
                subtitle: `${p.lessonsCount || 0} Secret Classes · ${p.subject || 'Course'}`,
                priceInr: p.priceInr,
                enrolledCount: p.enrolledCount || 0,
                hasAccess: enrolledSet.has(`playlist:${String(p._id)}`),
                creatorCode: p.creatorCode,
                teacherName: p.creatorId?.channelName || p.creatorId?.name || p.creatorCode,
                isVerified: Boolean(p.creatorId?.isVerified),
                brandColor: p.creatorId?.brandColor || '#4F46E5',
            })),
            ...priorityClasses.map((c) => ({
                itemType: 'class',
                itemId: String(c._id),
                title: c.title,
                subtitle: `${c.subject || 'Special Class'}${c.durationLabel ? ` · ${c.durationLabel}` : ''}`,
                priceInr: c.priceInr,
                enrolledCount: c.enrolledCount || 0,
                hasAccess: enrolledSet.has(`class:${String(c._id)}`),
                creatorCode: c.creatorCode,
                teacherName: c.creatorId?.channelName || c.creatorId?.name || c.creatorCode,
                isVerified: Boolean(c.creatorId?.isVerified),
                brandColor: c.creatorId?.brandColor || '#DB2777',
            })),
            ...priorityPaidExams.map((ex) => ({
                itemType: 'exam',
                itemId: String(ex._id),
                title: ex.title,
                subtitle: `${ex.totalQuestions || 0} Qs · ${ex.durationMinutes || 30} min Live Test`,
                priceInr: ex.priceInr,
                enrolledCount: ex.stats?.attemptsCount || 0,
                hasAccess: enrolledSet.has(`exam:${String(ex._id)}`),
                creatorCode: ex.creatorCode,
                teacherName: ex.creatorId?.channelName || ex.creatorId?.name || ex.creatorCode,
                isVerified: Boolean(ex.creatorId?.isVerified),
                brandColor: ex.creatorId?.brandColor || '#7C3AED',
            })),
        ].sort((a, b) => (b.enrolledCount || 0) - (a.enrolledCount || 0));

        return res.json({
            success: true,
            joinedCreators,
            recommendedCreators,
            featuredCreators,
            priorityPaidCourses,
            recentResults: enrichedRecentResults,
            studentPrefs: prefs,
            availableFilters: {
                orgTypes: [...orgSet],
                categories: [...categorySet].slice(0, 16),
                languages: [...langSet].slice(0, 10),
                subjects: [...subjectSet].slice(0, 16),
            },
        });
    } catch (err) {
        console.error('❌ [APP CREATOR DISCOVER] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load Creator Hub.' });
    }
}

export async function appJoinCreatorByCode(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const rawCode = String(req.body?.creatorCode || '')
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .trim();

        if (!rawCode) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid Creator Code.',
            });
        }

        const creator = await Creator.findOne({ creatorCode: rawCode, isActive: true, approvalStatus: { $ne: 'blocked' } })
            .select('name channelName bio avatarUrl youtubeUrl telegramUrl category orgType tagline brandColor address websiteUrl creatorCode isVerified approvalStatus stats')
            .lean();

        if (!creator) {
            return res.status(404).json({
                success: false,
                message: `No active creator found with code "${rawCode}".`,
            });
        }

        const upsertRes = await CreatorMembership.updateOne(
            { creatorId: creator._id, studentId },
            {
                $setOnInsert: {
                    creatorId: creator._id,
                    studentId,
                    creatorCode: creator.creatorCode,
                    joinedAt: new Date(),
                },
            },
            { upsert: true }
        );

        if (upsertRes.upsertedCount > 0) {
            await Creator.updateOne(
                { _id: creator._id },
                { $inc: { 'stats.totalStudents': 1 } }
            );
            void triggerWelcomeAutomation({ creator, student: req.user }).catch(() => {});
            bumpDiscoverCatalogVersion();
        }
        void invalidateSuperCache(`:uid:${studentId}`);

        const exams = await CreatorExam.find({
            creatorId: creator._id,
            status: { $in: ['LIVE', 'ENDED'] },
        })
            .select('-questions')
            .sort({ status: 1, createdAt: -1 })
            .lean();

        return res.json({
            success: true,
            message: `Joined ${creator.channelName}!`,
            creator,
            exams,
        });
    } catch (err) {
        console.error('❌ [APP JOIN CREATOR] error:', err);
        return res.status(500).json({ success: false, message: 'Could not join creator.' });
    }
}

export async function appGetCreatorHubDetail(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const code = String(req.params.creatorCode || '')
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .trim();

        const creator = await Creator.findOne({ creatorCode: code, isActive: true })
            .select('name channelName bio avatarUrl youtubeUrl telegramUrl whatsappNumber whatsappGroupUrl category orgType tagline brandColor address websiteUrl creatorCode isVerified approvalStatus stats subjects languages examTags ratingStats')
            .lean();

        if (!creator) {
            return res.status(404).json({ success: false, message: 'Creator not found.' });
        }

        const [exams, myResults, membership, announcements, examEnrollments, topReviews, myReview] = await Promise.all([
            CreatorExam.find({
                creatorId: creator._id,
                status: { $in: ['LIVE', 'ENDED'] },
            })
                .select('-questions')
                .sort({ createdAt: -1 })
                .limit(100)
                .lean(),
            CreatorExamResult.find({ creatorId: creator._id, studentId })
                .select('examId score totalMarks percentage rank totalParticipants submittedAt')
                .sort({ submittedAt: -1 })
                .limit(200)
                .lean(),
            CreatorMembership.exists({ creatorId: creator._id, studentId }),
            CreatorAnnouncement.find({ creatorId: creator._id })
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
            CreatorEnrollment.find({ userId: studentId, creatorId: creator._id, itemType: 'exam' })
                .select('itemId')
                .limit(500)
                .lean(),
            CreatorReview.find({ creatorId: creator._id, status: { $in: ['visible', 'flagged'] } })
                .select('-flagRequests -moderatedBy')
                .sort({ createdAt: -1 })
                .limit(3)
                .lean(),
            CreatorReview.findOne({ creatorId: creator._id, userId: studentId, targetType: 'creator', targetId: null })
                .select('-flagRequests -moderatedBy -adminNote')
                .lean(),
        ]);

        const enrolledExamIds = new Set(examEnrollments.map((e) => String(e.itemId)));
        const latestResultByExam = new Map();
        for (const r of myResults) {
            const key = String(r.examId);
            if (!latestResultByExam.has(key)) latestResultByExam.set(key, r);
        }

        const creatorBranding = normalizeCreatorBranding(creator);
        const enrichedExams = exams
            .map((ex) => ({
                ...ex,
                creatorBranding,
                hasAccess: !ex.isPaid || !(ex.priceInr > 0) || enrolledExamIds.has(String(ex._id)),
                myLatestResult: latestResultByExam.get(String(ex._id)) || null,
            }))
            .sort((a, b) => {
                // Prioritize LIVE + Paid Coaching Exams at top
                const pA = (a.status === 'LIVE' ? 10 : 0) + (a.isPaid && a.priceInr > 0 ? 5 : 0);
                const pB = (b.status === 'LIVE' ? 10 : 0) + (b.isPaid && b.priceInr > 0 ? 5 : 0);
                return pB - pA;
            });

        return res.json({
            success: true,
            creator,
            creatorBranding,
            isJoined: Boolean(membership),
            canReview: Boolean(membership || myResults.length > 0 || examEnrollments.length > 0),
            ratingStats: creator.ratingStats || { average: 0, count: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
            topReviews: topReviews.map((r) => ({ ...r, isMine: String(r.userId) === studentId, userId: undefined })),
            myReview: myReview ? { ...myReview, isMine: true, userId: undefined } : null,
            exams: enrichedExams,
            announcements,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load creator hub.' });
    }
}

export async function appGetExamPaper(req, res) {
    try {
        const exam = await CreatorExam.findById(req.params.examId)
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .lean();

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        if (exam.status !== 'LIVE') {
            return res.status(403).json({
                success: false,
                message: 'This exam is not currently live.',
            });
        }

        const studentId = String(req.user.id || req.user._id);
        if (exam.isPaid && exam.priceInr > 0) {
            const enrolled = await CreatorEnrollment.exists({ userId: studentId, itemType: 'exam', itemId: exam._id });
            if (!enrolled) {
                return res.status(402).json({
                    success: false,
                    code: 'PURCHASE_REQUIRED',
                    message: `Enroll for ₹${exam.priceInr} to attempt this mock exam.`,
                    examMeta: { _id: exam._id, title: exam.title, priceInr: exam.priceInr },
                });
            }
        }
        if (exam.allowRetake === false) {
            const prev = await CreatorExamResult.findOne({ examId: exam._id, studentId })
                .select('_id')
                .lean();
            if (prev) {
                return res.status(409).json({
                    success: false,
                    message: 'You have already attempted this exam (retakes disabled).',
                    existingResultId: prev._id,
                });
            }
        }

        // Strip correctIndex and explanation before sending exam paper to student app!
        let safeQuestions = (exam.questions || []).map((q, idx) => ({
            _id: String(q._id),
            index: idx,
            questionText: q.questionText,
            options: q.options,
            subject: q.subject || exam.subject || 'General',
            difficulty: q.difficulty || 'Medium',
            marks: typeof q.marks === 'number' ? q.marks : exam.positiveMarks,
            negativeMarks:
                typeof q.negativeMarks === 'number' ? q.negativeMarks : exam.negativeMarks,
        }));

        if (exam.shuffleQuestions) {
            for (let i = safeQuestions.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [safeQuestions[i], safeQuestions[j]] = [safeQuestions[j], safeQuestions[i]];
            }
        }

        const creatorBranding = normalizeCreatorBranding(exam.creatorId || { creatorCode: exam.creatorCode });

        return res.json({
            success: true,
            creatorBranding,
            exam: {
                _id: exam._id,
                title: exam.title,
                description: exam.description,
                subject: exam.subject,
                category: exam.category,
                durationMinutes: exam.durationMinutes,
                positiveMarks: exam.positiveMarks,
                negativeMarks: exam.negativeMarks,
                totalMarks: exam.totalMarks,
                totalQuestions: exam.totalQuestions,
                passPercentage: exam.passPercentage,
                showSolutions: exam.showSolutions,
                creator: exam.creatorId,
                creatorBranding,
                creatorCode: exam.creatorCode,
                questions: safeQuestions,
            },
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to load exam.' });
    }
}

export async function appSubmitCreatorExam(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const exam = await CreatorExam.findById(req.params.examId).lean();

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        if (exam.status !== 'LIVE') {
            return res.status(403).json({
                success: false,
                message: 'This exam is no longer accepting submissions.',
            });
        }

        if (exam.isPaid && exam.priceInr > 0) {
            const enrolled = await CreatorEnrollment.exists({ userId: studentId, itemType: 'exam', itemId: exam._id });
            if (!enrolled) {
                return res.status(402).json({
                    success: false,
                    code: 'PURCHASE_REQUIRED',
                    message: `Enroll for ₹${exam.priceInr} to submit this mock exam.`,
                });
            }
        }

        const existingCount = await CreatorExamResult.countDocuments({
            examId: exam._id,
            studentId,
        });
        if (exam.allowRetake === false && existingCount > 0) {
            return res.status(409).json({
                success: false,
                message: 'Duplicate submission blocked — retakes are disabled for this exam.',
            });
        }

        const incomingAnswers = Array.isArray(req.body?.answers) ? req.body.answers : [];
        const answerByQuestionId = new Map();
        const answerByIndex = new Map();

        for (const a of incomingAnswers) {
            if (a?.questionId) answerByQuestionId.set(String(a.questionId), a);
            if (Number.isInteger(a?.questionIndex)) answerByIndex.set(a.questionIndex, a);
        }

        const defaultPos = Number(exam.positiveMarks) || 4;
        const defaultNeg = Number(exam.negativeMarks ?? 1);

        let positiveTotal = 0;
        let negativeTotal = 0;
        let correctCount = 0;
        let wrongCount = 0;
        let skippedCount = 0;
        let totalTimeFromQuestions = 0;
        const subjectMap = new Map();

        const breakdown = (exam.questions || []).map((q, idx) => {
            const qId = String(q._id);
            const submitted = answerByQuestionId.get(qId) || answerByIndex.get(idx) || null;
            const selectedIndex =
                submitted && Number.isInteger(Number(submitted.selectedIndex))
                    ? Number(submitted.selectedIndex)
                    : -1;
            const timeTakenSec = Math.max(0, Number(submitted?.timeTakenSec) || 0);
            totalTimeFromQuestions += timeTakenSec;

            const qMarks = typeof q.marks === 'number' ? q.marks : defaultPos;
            const qNeg = typeof q.negativeMarks === 'number' ? q.negativeMarks : defaultNeg;
            const subject = q.subject || exam.subject || 'General';

            if (!subjectMap.has(subject)) {
                subjectMap.set(subject, {
                    subject,
                    total: 0,
                    correct: 0,
                    wrong: 0,
                    skipped: 0,
                    score: 0,
                });
            }
            const sBucket = subjectMap.get(subject);
            sBucket.total++;

            let isCorrect = false;
            let isSkipped = true;
            let marksAwarded = 0;

            if (selectedIndex >= 0 && selectedIndex < (q.options?.length || 0)) {
                isSkipped = false;
                if (selectedIndex === q.correctIndex) {
                    isCorrect = true;
                    marksAwarded = qMarks;
                    positiveTotal += qMarks;
                    correctCount++;
                    sBucket.correct++;
                } else {
                    isCorrect = false;
                    marksAwarded = -qNeg;
                    negativeTotal += qNeg;
                    wrongCount++;
                    sBucket.wrong++;
                }
            } else {
                skippedCount++;
                sBucket.skipped++;
            }

            sBucket.score += marksAwarded;

            return {
                questionId: qId,
                questionIndex: idx,
                questionText: q.questionText,
                options: q.options,
                selectedIndex,
                correctIndex: q.correctIndex,
                isCorrect,
                isSkipped,
                marksAwarded: Math.round(marksAwarded * 100) / 100,
                explanation: exam.showSolutions ? q.explanation || '' : '',
                timeTakenSec,
                subject,
            };
        });

        const score = Math.round((positiveTotal - negativeTotal) * 100) / 100;
        const totalMarks = Number(exam.totalMarks) || exam.questions.length * defaultPos || 1;
        const percentage = Math.round(((score / totalMarks) * 100) * 10) / 10;
        const attempted = correctCount + wrongCount;
        const accuracy = attempted > 0 ? Math.round(((correctCount / attempted) * 100) * 10) / 10 : 0;
        const passed = percentage >= (Number(exam.passPercentage) || 33);
        const timeTakenSeconds = Math.max(
            1,
            Math.min(
                (exam.durationMinutes || 60) * 60,
                Number(req.body?.timeTakenSeconds) || totalTimeFromQuestions || 1
            )
        );

        const subjectBreakdown = Array.from(subjectMap.values()).map((s) => {
            const sAttempted = s.correct + s.wrong;
            return {
                ...s,
                score: Math.round(s.score * 100) / 100,
                accuracy: sAttempted > 0 ? Math.round(((s.correct / sAttempted) * 100) * 10) / 10 : 0,
            };
        });

        const strongSubjects = subjectBreakdown
            .filter((s) => s.accuracy >= 70)
            .map((s) => s.subject);
        const weakSubjects = subjectBreakdown
            .filter((s) => s.accuracy < 50 && s.correct + s.wrong > 0)
            .map((s) => s.subject);

        const creatorDoc = await Creator.findById(exam.creatorId)
            .select(CREATOR_BRANDING_SELECT)
            .lean();
        const creatorBrandingSnapshot = normalizeCreatorBranding(
            creatorDoc || { creatorCode: exam.creatorCode }
        );

        const rawIntegrity = req.body?.integrity && typeof req.body.integrity === 'object' ? req.body.integrity : {};
        const rawSignals = rawIntegrity.signals && typeof rawIntegrity.signals === 'object' ? rawIntegrity.signals : {};
        const violations = Math.max(0, Number(rawIntegrity.violations ?? rawSignals.violations ?? rawIntegrity.tabSwitches ?? rawSignals.tabSwitches ?? 0) || 0);
        const tabSwitches = Math.max(0, Number(rawIntegrity.tabSwitches ?? rawSignals.tabSwitches ?? violations) || 0);
        const fullscreenExits = Math.max(0, Number(rawIntegrity.fullscreenExits ?? rawSignals.fullscreenExits ?? 0) || 0);
        const autoSubmitted = Boolean(rawIntegrity.autoSubmitted ?? rawSignals.autoSubmitted);
        const integrityStatus = autoSubmitted
            ? 'AUTO_SUBMITTED'
            : violations >= 3
              ? 'FLAGGED'
              : violations >= 1
                ? 'SUSPICIOUS'
                : 'VERIFIED';

        const created = await CreatorExamResult.create({
            examId: exam._id,
            creatorId: exam.creatorId,
            creatorCode: exam.creatorCode,
            creatorBranding: creatorBrandingSnapshot || undefined,
            examTitle: exam.title,
            studentId,
            studentName: req.user.name || 'Student',
            studentEmail: req.user.email || '',
            studentPhotoUrl: req.user.photoUrl || '',
            attemptNumber: existingCount + 1,
            score,
            totalMarks,
            positiveMarks: Math.round(positiveTotal * 100) / 100,
            negativeMarks: Math.round(negativeTotal * 100) / 100,
            percentage,
            accuracy,
            passed,
            correctCount,
            wrongCount,
            skippedCount,
            totalQuestions: exam.questions.length,
            timeTakenSeconds,
            answers: breakdown,
            analytics: {
                subjectBreakdown,
                avgTimePerQuestion:
                    exam.questions.length > 0
                        ? Math.round((timeTakenSeconds / exam.questions.length) * 10) / 10
                        : 0,
                strongSubjects,
                weakSubjects,
            },
            integrity: {
                status: integrityStatus,
                violations,
                tabSwitches,
                fullscreenExits,
                autoSubmitted,
                lastReason: String(rawIntegrity.lastReason || '').slice(0, 160),
            },
            submittedAt: new Date(),
        });

        // Recompute ranks across all submissions for this exam & update exam/creator aggregates
        await computeAndPersistExamRanks(exam._id);
        const freshResultRaw = await CreatorExamResult.findById(created._id)
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .lean();
        const freshResult = freshResultRaw
            ? {
                  ...freshResultRaw,
                  creatorBranding: normalizeCreatorBranding(
                      freshResultRaw.creatorId || freshResultRaw.creatorBranding || creatorBrandingSnapshot
                  ),
              }
            : null;

        const [examAgg, leaderboardPreview] = await Promise.all([
            CreatorExamResult.aggregate([
                { $match: { examId: exam._id } },
                {
                    $group: {
                        _id: null,
                        attemptsCount: { $sum: 1 },
                        highestScore: { $max: '$score' },
                        avgScore: { $avg: '$score' },
                        avgAccuracy: { $avg: '$accuracy' },
                    },
                },
            ]),
            CreatorExamResult.find({ examId: exam._id })
                .select('studentId studentName studentPhotoUrl score totalMarks percentage accuracy timeTakenSeconds rank')
                .sort({ score: -1, timeTakenSeconds: 1, submittedAt: 1 })
                .limit(20)
                .lean(),
        ]);

        const agg = examAgg[0];
        if (agg) {
            await Promise.all([
                CreatorExam.updateOne(
                    { _id: exam._id },
                    {
                        $set: {
                            'stats.attemptsCount': agg.attemptsCount,
                            'stats.highestScore': Math.round((agg.highestScore || 0) * 100) / 100,
                            'stats.avgScore': Math.round((agg.avgScore || 0) * 100) / 100,
                            'stats.avgAccuracy': Math.round((agg.avgAccuracy || 0) * 10) / 10,
                        },
                    }
                ),
                Creator.updateOne(
                    { _id: exam.creatorId },
                    { $inc: { 'stats.totalAttempts': 1 } }
                ),
            ]);
        }

        // Non-blocking automation: send personal topper congrats / score card DM
        if (freshResult) {
            (creatorDoc ? Promise.resolve(creatorDoc) : Creator.findById(exam.creatorId).select('name channelName creatorCode brandColor orgType').lean())
                .then((c) => c && triggerExamResultAutomation({ creator: c, exam, student: req.user, result: freshResult }))
                .catch(() => {});
        }

        return res.status(201).json({
            success: true,
            message: 'Exam submitted and graded!',
            creatorBranding: freshResult?.creatorBranding || creatorBrandingSnapshot,
            result: freshResult,
            leaderboardPreview,
        });
    } catch (err) {
        console.error('❌ [APP SUBMIT CREATOR EXAM] error:', err);
        return res.status(500).json({
            success: false,
            message: err?.message || 'Failed to submit exam.',
        });
    }
}

export async function appGetResultDetail(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const resultRaw = await CreatorExamResult.findById(req.params.resultId)
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .lean();

        if (!resultRaw) {
            return res.status(404).json({ success: false, message: 'Result not found.' });
        }

        if (String(resultRaw.studentId) !== studentId) {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }

        const creatorBranding = normalizeCreatorBranding(
            resultRaw.creatorId || resultRaw.creatorBranding || { creatorCode: resultRaw.creatorCode }
        );
        const result = {
            ...resultRaw,
            creatorBranding,
        };

        const leaderboard = await CreatorExamResult.find({ examId: result.examId })
            .select('studentId studentName studentPhotoUrl score totalMarks percentage accuracy timeTakenSeconds rank')
            .sort({ score: -1, timeTakenSeconds: 1, submittedAt: 1 })
            .limit(25)
            .lean();

        return res.json({
            success: true,
            creatorBranding,
            result,
            leaderboard,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to load result.' });
    }
}

export async function appGetExamLeaderboard(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const exam = await CreatorExam.findById(req.params.examId)
            .select('title subject totalMarks totalQuestions creatorId creatorCode')
            .populate('creatorId', CREATOR_BRANDING_SELECT)
            .lean();

        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        const creatorBranding = normalizeCreatorBranding(exam.creatorId || { creatorCode: exam.creatorCode });

        const leaderboard = await CreatorExamResult.find({ examId: exam._id })
            .select('studentId studentName studentPhotoUrl score totalMarks percentage accuracy timeTakenSeconds rank submittedAt')
            .sort({ score: -1, timeTakenSeconds: 1, submittedAt: 1 })
            .limit(50)
            .lean();

        const myBest = await CreatorExamResult.findOne({ examId: exam._id, studentId })
            .select('score totalMarks percentage accuracy rank totalParticipants percentile timeTakenSeconds')
            .sort({ score: -1, timeTakenSeconds: 1 })
            .lean();

        return res.json({
            success: true,
            creatorBranding,
            exam,
            leaderboard,
            myRank: myBest,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to load leaderboard.' });
    }
}
