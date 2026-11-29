const mongoose = require('mongoose');

const tokenSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    fcmToken: {
        type: String,
        required: [true, 'Please provide an FCM/Push token'],
        unique: true,
        trim: true
    },
    platform: {
        type: String,
        enum: ['android', 'ios', 'web'],
        default: 'android'
    },
    appVersion: {
        type: String,
        default: '1.0.0'
    },
    deviceId: {
        type: String,
        default: null
    },
    timezone: {
        type: String,
        default: 'Asia/Kolkata'
    },
    userAgent: {
        type: String,
        default: 'mobile_app'
    },
    isActive: {
        type: Boolean,
        default: true
    },
    lastActiveAt: {
        type: Date,
        default: Date.now
    }
}, {
    timestamps: true
});

tokenSchema.index({ user: 1, isActive: 1 });
tokenSchema.index({ lastActiveAt: 1 });

module.exports = mongoose.model('Token', tokenSchema);
