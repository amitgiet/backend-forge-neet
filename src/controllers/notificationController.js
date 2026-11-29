const mongoose = require('mongoose');
const User = require('../models/User');
const Token = require('../models/Token');
const NotificationLog = require('../models/NotificationLog');
const NotificationService = require('../../services/notificationService');

const ALLOWED_BOOLEAN_PREFERENCE_KEYS = [
    'push',
    'studyReminders',
    'weeklyReports',
    'dailyChallenge',
    'neuronzRevision',
    'mockTests',
    'doubtsAndSocial',
    'promotionalAndBilling'
];

const DEFAULT_NOTIFICATION_PREFERENCES = {
    email: true,
    push: true,
    studyReminders: true,
    weeklyReports: true,
    dailyChallenge: true,
    neuronzRevision: true,
    mockTests: true,
    doubtsAndSocial: true,
    promotionalAndBilling: true,
    preferredStudyHour: 8,
    quietHours: {
        enabled: true,
        startHour: 22,
        endHour: 7
    }
};

const trimString = (value) => (typeof value === 'string' ? value.trim() : '');

const mergePreferences = (prefs = {}) => ({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    ...prefs,
    quietHours: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours,
        ...(prefs.quietHours || {})
    }
});

exports.getPreferences = async (req, res, next) => {
    try {
        const user = await User.findById(req.user.id).select('settings.notifications').lean();
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        return res.status(200).json({
            success: true,
            data: mergePreferences(user.settings?.notifications)
        });
    } catch (error) {
        return next(error);
    }
};

exports.updatePreferences = async (req, res, next) => {
    try {
        const body = req.body || {};
        const updates = {};

        for (const key of ALLOWED_BOOLEAN_PREFERENCE_KEYS) {
            if (body[key] !== undefined) {
                if (typeof body[key] !== 'boolean') {
                    return res.status(400).json({
                        success: false,
                        message: `${key} must be a boolean value.`
                    });
                }
                updates[`settings.notifications.${key}`] = body[key];
            }
        }

        if (body.preferredStudyHour !== undefined) {
            if (!Number.isInteger(body.preferredStudyHour) || body.preferredStudyHour < 5 || body.preferredStudyHour > 22) {
                return res.status(400).json({
                    success: false,
                    message: 'Preferred study hour must be between 5 and 22.'
                });
            }
            updates['settings.notifications.preferredStudyHour'] = body.preferredStudyHour;
        }

        if (body.quietHours !== undefined) {
            if (!body.quietHours || typeof body.quietHours !== 'object' || Array.isArray(body.quietHours)) {
                return res.status(400).json({
                    success: false,
                    message: 'Quiet hours must be an object.'
                });
            }

            if (body.quietHours.enabled !== undefined) {
                if (typeof body.quietHours.enabled !== 'boolean') {
                    return res.status(400).json({
                        success: false,
                        message: 'Quiet hours enabled must be a boolean value.'
                    });
                }
                updates['settings.notifications.quietHours.enabled'] = body.quietHours.enabled;
            }

            if (body.quietHours.startHour !== undefined) {
                if (!Number.isInteger(body.quietHours.startHour) || body.quietHours.startHour < 0 || body.quietHours.startHour > 23) {
                    return res.status(400).json({
                        success: false,
                        message: 'Quiet hours must be between 0 and 23.'
                    });
                }
                updates['settings.notifications.quietHours.startHour'] = body.quietHours.startHour;
            }

            if (body.quietHours.endHour !== undefined) {
                if (!Number.isInteger(body.quietHours.endHour) || body.quietHours.endHour < 0 || body.quietHours.endHour > 23) {
                    return res.status(400).json({
                        success: false,
                        message: 'Quiet hours must be between 0 and 23.'
                    });
                }
                updates['settings.notifications.quietHours.endHour'] = body.quietHours.endHour;
            }
        }

        const updatedUser = await User.findByIdAndUpdate(
            req.user.id,
            { $set: updates },
            { new: true, runValidators: true }
        ).select('settings.notifications');

        if (!updatedUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const rawNotifications = typeof updatedUser.settings?.notifications?.toObject === 'function'
            ? updatedUser.settings.notifications.toObject()
            : updatedUser.settings?.notifications;

        return res.status(200).json({
            success: true,
            data: mergePreferences(rawNotifications)
        });
    } catch (error) {
        return next(error);
    }
};

exports.syncToken = async (req, res, next) => {
    try {
        const fcmToken = trimString(req.body?.fcmToken);
        if (!fcmToken) {
            return res.status(400).json({
                success: false,
                message: 'Device push token is required.'
            });
        }

        const rawPlatform = trimString(req.body?.platform).toLowerCase();
        const platform = ['android', 'ios', 'web'].includes(rawPlatform) ? rawPlatform : 'android';
        const deviceId = trimString(req.body?.deviceId) || null;
        const appVersion = trimString(req.body?.appVersion) || '1.0.0';
        const rawTimezone = trimString(req.body?.timezone);
        const timezone = !rawTimezone || rawTimezone === 'Asia/Calcutta' ? 'Asia/Kolkata' : rawTimezone;
        const userAgent = trimString(req.body?.userAgent) || 'mobile_app';

        await Token.findOneAndUpdate(
            { fcmToken },
            {
                user: req.user.id,
                fcmToken,
                platform,
                appVersion,
                deviceId,
                timezone,
                userAgent,
                isActive: true,
                lastActiveAt: new Date()
            },
            { upsert: true, new: true }
        );

        return res.status(200).json({ success: true });
    } catch (error) {
        return next(error);
    }
};

exports.unregisterToken = async (req, res, next) => {
    try {
        const fcmToken = trimString(req.body?.fcmToken);
        if (!fcmToken) {
            return res.status(400).json({
                success: false,
                message: 'Device push token is required.'
            });
        }

        await Token.deleteOne({ user: req.user.id, fcmToken });

        return res.status(200).json({ success: true });
    } catch (error) {
        return next(error);
    }
};

exports.markOpened = async (req, res, next) => {
    try {
        const { logId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(logId)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid notification identifier.'
            });
        }

        const now = new Date();
        const log = await NotificationLog.findOneAndUpdate(
            { _id: logId, userId: req.user.id },
            { $set: { openedAt: now } },
            { new: true }
        );

        if (!log) {
            return res.status(404).json({
                success: false,
                message: 'Notification log not found.'
            });
        }

        await User.findByIdAndUpdate(req.user.id, {
            $set: {
                'settings.notificationEngagement.consecutiveUnopenedAutomated': 0,
                'settings.notificationEngagement.inBackoffMode': false,
                'settings.notificationEngagement.lastOpenedAt': now
            }
        });

        return res.status(200).json({ success: true });
    } catch (error) {
        return next(error);
    }
};

exports.sendTestPush = async (req, res, next) => {
    try {
        if (process.env.NODE_ENV === 'production' && req.user?.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'You are not authorized to send test notifications.'
            });
        }

        const targetUserId = trimString(req.body?.userId) || req.user.id;
        const title = trimString(req.body?.title) || 'NEETForge Test Notification';
        const body = trimString(req.body?.body) || 'Your push notifications are working properly.';
        const screen = trimString(req.body?.screen) || '/(auth)/(tabs)';

        const result = await NotificationService.sendEventNotification(
            targetUserId,
            'test_push',
            title,
            body,
            null,
            { screen, bypassCooldown: true }
        );

        return res.status(200).json({
            success: true,
            delivery: {
                sent: result?.sent || 0,
                failed: result?.failed || 0,
                invalidPruned: result?.invalidPruned || 0
            }
        });
    } catch (error) {
        return next(error);
    }
};
