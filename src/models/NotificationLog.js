const mongoose = require('mongoose');

const notificationLogSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    notificationType: {
        type: String,
        required: true
    },
    date: {
        type: String,
        required: [true, 'Please provide a date']
    },
    timezone: {
        type: String,
        default: 'Asia/Kolkata'
    },
    title: {
        type: String,
        default: null
    },
    body: {
        type: String,
        default: null
    },
    channelId: {
        type: String,
        default: 'default'
    },
    deliveryStatus: {
        type: String,
        enum: ['queued', 'sent', 'partial_failure', 'failed', 'suppressed'],
        default: 'sent'
    },
    suppressedReason: {
        type: String,
        default: null
    },
    tokenCount: {
        type: Number,
        default: 1
    },
    successCount: {
        type: Number,
        default: 0
    },
    failureCount: {
        type: Number,
        default: 0
    },
    openedAt: {
        type: Date,
        default: null
    },
    batchId: {
        type: String,
        default: null
    },
    dedupKey: {
        type: String,
        default: null
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    }
}, {
    timestamps: true
});

notificationLogSchema.index(
    { userId: 1, notificationType: 1, dedupKey: 1, timezone: 1 },
    {
        unique: true,
        partialFilterExpression: {
            dedupKey: { $type: 'string' },
            deliveryStatus: { $in: ['queued', 'sent', 'partial_failure'] }
        }
    }
);

notificationLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2592000 });

module.exports = mongoose.model('NotificationLog', notificationLogSchema);
