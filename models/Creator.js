import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';

function buildBaseCode(channelName = '') {
    const cleaned = String(channelName)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 6);
    const prefix = cleaned.length >= 3 ? cleaned : 'AIPC';
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `${prefix}${suffix}`;
}

const creatorSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Creator name is required'],
            trim: true,
            minlength: [2, 'Name must be at least 2 characters'],
            maxlength: [100, 'Name cannot exceed 100 characters'],
        },
        email: {
            type: String,
            required: [true, 'Email is required'],
            unique: true,
            trim: true,
            lowercase: true,
            match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address'],
        },
        password: {
            type: String,
            required: [true, 'Password is required'],
            minlength: [6, 'Password must be at least 6 characters'],
            select: false,
        },
        channelName: {
            type: String,
            required: [true, 'Channel or coaching name is required'],
            trim: true,
            minlength: [2, 'Channel name must be at least 2 characters'],
            maxlength: [120, 'Channel name cannot exceed 120 characters'],
        },
        bio: {
            type: String,
            default: '',
            trim: true,
            maxlength: [1000, 'Bio cannot exceed 1000 characters'],
        },
        avatarUrl: {
            type: String,
            default: '',
            trim: true,
        },
        youtubeUrl: {
            type: String,
            default: '',
            trim: true,
        },
        telegramUrl: {
            type: String,
            default: '',
            trim: true,
        },
        phone: {
            type: String,
            default: '',
            trim: true,
        },
        category: {
            type: String,
            default: 'General',
            trim: true,
        },
        creatorCode: {
            type: String,
            unique: true,
            uppercase: true,
            trim: true,
            index: true,
        },
        role: {
            type: String,
            default: 'creator',
            immutable: true,
        },
        authSource: {
            type: String,
            enum: ['local', 'google'],
            default: 'local',
        },
        googleId: {
            type: String,
            default: '',
            trim: true,
            index: true,
        },
        isVerified: {
            type: Boolean,
            default: false,
        },
        isActive: {
            type: Boolean,
            default: true,
        },
        stats: {
            totalExams: { type: Number, default: 0 },
            totalAttempts: { type: Number, default: 0 },
            totalStudents: { type: Number, default: 0 },
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

creatorSchema.pre('save', async function (next) {
    try {
        if (!this.creatorCode) {
            let candidate = buildBaseCode(this.channelName || this.name);
            let exists = await mongoose.models.Creator?.exists({ creatorCode: candidate });
            let guard = 0;
            while (exists && guard < 10) {
                candidate = buildBaseCode(this.channelName || this.name);
                exists = await mongoose.models.Creator?.exists({ creatorCode: candidate });
                guard++;
            }
            this.creatorCode = candidate;
        } else {
            this.creatorCode = String(this.creatorCode)
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, '');
        }

        if (!this.isModified('password')) return next();
        const salt = await bcrypt.genSalt(12);
        this.password = await bcrypt.hash(this.password, salt);
        return next();
    } catch (err) {
        return next(err);
    }
});

creatorSchema.methods.matchPassword = async function (enteredPassword) {
    if (!this.password) return false;
    return bcrypt.compare(enteredPassword, this.password);
};

const creatorMembershipSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        studentId: {
            type: String,
            ref: 'User',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            required: true,
            uppercase: true,
            trim: true,
        },
        joinedAt: {
            type: Date,
            default: Date.now,
        },
    },
    { timestamps: false }
);

creatorMembershipSchema.index({ creatorId: 1, studentId: 1 }, { unique: true });
creatorMembershipSchema.index({ studentId: 1, joinedAt: -1 });

export const CreatorMembership =
    mongoose.models.CreatorMembership ||
    mongoose.model('CreatorMembership', creatorMembershipSchema);

const Creator = mongoose.models.Creator || mongoose.model('Creator', creatorSchema);

export default Creator;
