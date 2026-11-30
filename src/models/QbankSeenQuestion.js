const mongoose = require('mongoose');

const QbankSeenQuestionSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        subject: {
            type: String,
            required: true,
            enum: ['biology', 'chemistry', 'physics'],
        },
        questionId: {
            type: String,
            required: true,
        },
        timesSeen: {
            type: Number,
            default: 0,
            min: 0,
        },
        timesWrong: {
            type: Number,
            default: 0,
            min: 0,
        },
        lastCorrect: {
            type: Boolean,
            default: true,
        },
        firstSeenAt: {
            type: Date,
            default: Date.now,
        },
        lastSeenAt: {
            type: Date,
            default: Date.now,
        },
    },
    {
        timestamps: true,
        collection: 'qbankseenquestions',
    }
);

QbankSeenQuestionSchema.index({ userId: 1, subject: 1, questionId: 1 }, { unique: true });
QbankSeenQuestionSchema.index({ userId: 1, subject: 1, lastSeenAt: -1 });

module.exports = mongoose.model('QbankSeenQuestion', QbankSeenQuestionSchema);
