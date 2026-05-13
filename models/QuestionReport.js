import mongoose from 'mongoose';

const STATUS = ['Pending', 'Resolved'];

const questionReportSchema = new mongoose.Schema(
    {
        questionId: {
            type: String,
            required: true,
            trim: true,
            maxlength: 128,
            index: true,
        },
        bankId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'QuestionBank',
            required: true,
            index: true,
        },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        issueDescription: {
            type: String,
            required: true,
            trim: true,
            maxlength: 4000,
        },
        /** Staff reply; user receives push when set via admin PATCH. */
        adminReply: {
            type: String,
            trim: true,
            maxlength: 2000,
        },
        status: {
            type: String,
            enum: STATUS,
            default: 'Pending',
            index: true,
        },
    },
    { timestamps: true },
);

questionReportSchema.index({ bankId: 1, questionId: 1, createdAt: -1 });

const QuestionReport =
    mongoose.models.QuestionReport || mongoose.model('QuestionReport', questionReportSchema);

export default QuestionReport;
