import mongoose from 'mongoose';

const eventRsvpSchema = new mongoose.Schema(
    {
        studentId: { type: String, required: true },
        studentName: { type: String, default: 'Student' },
        studentEmail: { type: String, default: '' },
        status: {
            type: String,
            enum: ['going', 'interested'],
            default: 'going',
        },
        rsvpAt: { type: Date, default: Date.now },
        attended: { type: Boolean, default: false },
        attendedAt: { type: Date, default: null },
    },
    { _id: false }
);

const creatorEventSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            required: true,
            uppercase: true,
            trim: true,
            index: true,
        },
        orgName: {
            type: String,
            required: true,
            trim: true,
        },
        orgType: {
            type: String,
            default: 'coaching',
        },
        brandColor: {
            type: String,
            default: '#6366f1',
        },
        title: {
            type: String,
            required: [true, 'Event title is required'],
            trim: true,
            maxlength: 160,
        },
        description: {
            type: String,
            default: '',
            trim: true,
            maxlength: 2000,
        },
        eventType: {
            type: String,
            enum: [
                'live_class',
                'webinar',
                'doubt_session',
                'workshop',
                'exam_schedule',
                'ptm',
                'holiday',
                'other',
            ],
            default: 'live_class',
        },
        batchName: {
            type: String,
            default: '',
            trim: true,
        },
        startAt: {
            type: Date,
            required: [true, 'Event start date/time is required'],
            index: true,
        },
        endAt: {
            type: Date,
            default: null,
        },
        meetingUrl: {
            type: String,
            default: '',
            trim: true,
        },
        location: {
            type: String,
            default: '',
            trim: true,
        },
        status: {
            type: String,
            enum: ['scheduled', 'live', 'completed', 'cancelled'],
            default: 'scheduled',
            index: true,
        },
        notifyOnCreate: {
            type: Boolean,
            default: true,
        },
        remindBeforeMinutes: {
            type: Number,
            default: 30,
            min: 0,
            max: 1440,
        },
        reminderSentAt: {
            type: Date,
            default: null,
        },
        rsvps: {
            type: [eventRsvpSchema],
            default: [],
        },
        createdBy: {
            type: String,
            default: '',
            trim: true,
        },
    },
    { timestamps: true }
);

creatorEventSchema.index({ creatorId: 1, startAt: -1 });
creatorEventSchema.index({ status: 1, startAt: 1, reminderSentAt: 1 });

const CreatorEvent =
    mongoose.models.CreatorEvent ||
    mongoose.model('CreatorEvent', creatorEventSchema);

export default CreatorEvent;
