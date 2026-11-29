const moment = require('moment-timezone');
const admin = require('../src/config/Firebase');
const Token = require('../src/models/Token');
const NotificationLog = require('../src/models/NotificationLog');
const User = require('../src/models/User');

const MAX_MULTICAST_BATCH_SIZE = 500;
const INVALID_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token'
]);

let hasWarnedFirebaseNotConfigured = false;

const hasMessagingClient = () => Boolean(admin?.__isConfigured && admin.apps?.length);

const NOTIFICATION_TYPES = {
    NEURONZ_REVIEW_REMINDER: {
        type: 'neuronz_review_reminder',
        category: 'neuronzRevision',
        channelId: 'study-reminders',
        cooldownMinutes: 1440,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/revision'
    },
    DAILY_CHALLENGE_REMINDER: {
        type: 'daily_challenge_reminder',
        category: 'dailyChallenge',
        channelId: 'study-reminders',
        cooldownMinutes: 1440,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/daily-challenge'
    },
    STREAK_SAVER_REMINDER: {
        type: 'streak_saver_reminder',
        category: 'dailyChallenge',
        channelId: 'study-reminders',
        cooldownMinutes: 1440,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/daily-challenge'
    },
    MOCK_TEST_REMINDER: {
        type: 'mock_test_reminder',
        category: 'mockTests',
        channelId: 'mock-tests',
        cooldownMinutes: 1440,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/(tabs)/tests'
    },
    WEEKLY_PROGRESS_DIGEST: {
        type: 'weekly_progress_digest',
        category: 'weeklyReports',
        channelId: 'study-reminders',
        cooldownMinutes: 10080,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/analytics'
    },
    EXAM_COUNTDOWN_MILESTONE: {
        type: 'exam_countdown_milestone',
        category: 'weeklyReports',
        channelId: 'study-reminders',
        cooldownMinutes: 1440,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/study-plan'
    },
    REENGAGEMENT_NUDGE: {
        type: 'reengagement_nudge',
        category: 'weeklyReports',
        channelId: 'study-reminders',
        cooldownMinutes: 1440,
        isAutomatedHabit: true,
        bypassQuietHours: false,
        bypassDailyCap: false,
        defaultScreen: '/(auth)/(tabs)'
    },
    SUBSCRIPTION_EXPIRING_SOON: {
        type: 'subscription_expiring_soon',
        category: 'promotionalAndBilling',
        channelId: 'billing-account',
        cooldownMinutes: 1440,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/(tabs)/profile'
    },
    SUBSCRIPTION_EXPIRED: {
        type: 'subscription_expired',
        category: 'promotionalAndBilling',
        channelId: 'billing-account',
        cooldownMinutes: 1440,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/(tabs)/profile'
    },
    DOUBT_ANSWERED: {
        type: 'doubt_answered',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 5,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/doubts/[id]'
    },
    ANSWER_ACCEPTED: {
        type: 'answer_accepted',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/doubts/[id]'
    },
    ANSWER_VERIFIED: {
        type: 'answer_verified',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/doubts/[id]'
    },
    FRIEND_REQUEST: {
        type: 'friend_request',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/(tabs)/social'
    },
    FRIEND_ACCEPTED: {
        type: 'friend_accepted',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/(tabs)/social'
    },
    NEW_MESSAGE: {
        type: 'new_message',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 2,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/social/[chatId]'
    },
    DUEL_CHALLENGE_INVITE: {
        type: 'duel_challenge_invite',
        category: 'doubtsAndSocial',
        channelId: 'social-doubts',
        cooldownMinutes: 1,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/practice/start'
    },
    LIVE_TEST_GOING_LIVE: {
        type: 'live_test_going_live',
        category: 'mockTests',
        channelId: 'mock-tests',
        cooldownMinutes: 60,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/tests/[seriesKey]'
    },
    SCORECARD_ANALYSIS_READY: {
        type: 'scorecard_analysis_ready',
        category: 'mockTests',
        channelId: 'mock-tests',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/mock-analyzer'
    },
    SUBSCRIPTION_ACTIVATED: {
        type: 'subscription_activated',
        category: 'transactional',
        channelId: 'billing-account',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: true,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/(tabs)/profile'
    },
    SUBSCRIPTION_PAYMENT_FAILED: {
        type: 'subscription_payment_failed',
        category: 'promotionalAndBilling',
        channelId: 'billing-account',
        cooldownMinutes: 0,
        isAutomatedHabit: false,
        bypassQuietHours: false,
        bypassDailyCap: true,
        defaultScreen: '/(auth)/(tabs)/profile'
    }
};

const getNotificationConfig = (type) => {
    if (!type) return null;
    if (NOTIFICATION_TYPES[type]) return NOTIFICATION_TYPES[type];
    return Object.values(NOTIFICATION_TYPES).find((config) => config.type === type) || null;
};

const normalizeTimezone = (timezone) => {
    if (!timezone || timezone === 'Asia/Calcutta') return 'Asia/Kolkata';
    return timezone;
};

const getLocalDateStringForTimezone = (timezone) => {
    const normalized = normalizeTimezone(timezone);
    return moment().tz(normalized).format('YYYY-MM-DD');
};

const chunkTokens = (tokens, size = MAX_MULTICAST_BATCH_SIZE) => {
    const chunks = [];
    for (let i = 0; i < tokens.length; i += size) {
        chunks.push(tokens.slice(i, i + size));
    }
    return chunks;
};

const isNotificationEnabledForUser = async (userId, notificationType) => {
    try {
        const user = await User.findById(userId).select('settings.notifications');
        if (!user) return false;

        const prefs = user.settings?.notifications || {};
        if (prefs.push === false) return false;

        const config = getNotificationConfig(notificationType);
        if (!config) return true;

        switch (config.category) {
            case 'neuronzRevision':
                return prefs.studyReminders !== false && prefs.neuronzRevision !== false;
            case 'dailyChallenge':
                return prefs.studyReminders !== false && prefs.dailyChallenge !== false;
            case 'mockTests':
                return prefs.mockTests !== false;
            case 'doubtsAndSocial':
                return prefs.doubtsAndSocial !== false;
            case 'weeklyReports':
                return prefs.weeklyReports !== false;
            case 'promotionalAndBilling':
                return prefs.promotionalAndBilling !== false;
            case 'transactional':
                return true;
            default:
                return true;
        }
    } catch (error) {
        console.error('Error checking notification preference:', error);
        return false;
    }
};

const sendEventNotification = async (userId, notificationType, title, body, userAgent = null, metadata = {}) => {
    const config = getNotificationConfig(notificationType);

    const isEnabled = await isNotificationEnabledForUser(userId, notificationType);
    if (!isEnabled) {
        return { success: false, skipped: true, reason: 'disabled_by_user' };
    }

    const cooldownMinutes = metadata.cooldownMinutes ?? config?.cooldownMinutes ?? 0;
    if (cooldownMinutes > 0 && !metadata.bypassCooldown) {
        const threshold = moment().subtract(cooldownMinutes, 'minutes').toDate();
        const cooldownQuery = {
            userId,
            notificationType,
            createdAt: { $gte: threshold },
            deliveryStatus: { $in: ['queued', 'sent', 'partial_failure'] }
        };
        if (metadata.collapseTag) {
            cooldownQuery['metadata.collapseTag'] = metadata.collapseTag;
        }
        const recentLog = await NotificationLog.findOne(cooldownQuery);
        if (recentLog) {
            return { success: false, skipped: true, reason: 'cooldown_active' };
        }
    }

    if (!hasMessagingClient()) {
        if (!hasWarnedFirebaseNotConfigured) {
            hasWarnedFirebaseNotConfigured = true;
            console.warn('[Notification] Firebase messaging is not configured; skipping push dispatch.');
        }
        return { success: false, skipped: true, reason: 'firebase_not_configured' };
    }

    try {
        const tokenQuery = {
            user: userId,
            isActive: true,
            fcmToken: { $nin: [null, ''] }
        };
        if (userAgent) tokenQuery.userAgent = userAgent;

        const tokenDocs = await Token.find(tokenQuery);
        const tokens = [...new Set(tokenDocs.map((doc) => doc.fcmToken).filter(Boolean))];

        if (tokens.length === 0) {
            return { success: false, skipped: true, reason: 'no_active_tokens' };
        }

        const timezone = normalizeTimezone(metadata.timezone || tokenDocs[0]?.timezone || 'Asia/Kolkata');
        const date = getLocalDateStringForTimezone(timezone);
        const channelId = metadata.channelId || config?.channelId || 'default';
        const screen = metadata.screen || config?.defaultScreen || '/(auth)/(tabs)';
        const collapseTag = metadata.collapseTag || notificationType;
        const isRealtime = config ? !config.isAutomatedHabit : true;

        let log;
        try {
            log = await NotificationLog.create({
                userId,
                notificationType,
                date,
                timezone,
                title,
                body,
                channelId,
                deliveryStatus: 'queued',
                tokenCount: tokens.length,
                dedupKey: metadata.dedupKey || null,
                batchId: metadata.batchId || null,
                metadata
            });
        } catch (err) {
            if (err && err.code === 11000) {
                return { success: false, skipped: true, reason: 'duplicate_notification' };
            }
            throw err;
        }

        const logId = log?._id ? log._id.toString() : '';

        const data = {
            screen: String(screen),
            paramsJson: JSON.stringify(metadata.params || {}),
            notificationType: String(notificationType),
            logId,
            ...(metadata.url ? { url: String(metadata.url) } : {})
        };

        const android = {
            priority: isRealtime ? 'high' : 'normal',
            notification: {
                channelId,
                tag: collapseTag
            }
        };

        const apns = {
            headers: {
                'apns-collapse-id': collapseTag,
                'apns-priority': isRealtime ? '10' : '5'
            },
            payload: {
                aps: {
                    sound: 'default',
                    'mutable-content': 1
                }
            }
        };

        const batches = chunkTokens(tokens, MAX_MULTICAST_BATCH_SIZE);
        let totalSuccess = 0;
        let totalFailure = 0;
        const invalidTokens = [];

        for (const chunk of batches) {
            const response = await admin.messaging().sendEachForMulticast({
                tokens: chunk,
                notification: { title, body },
                data,
                android,
                apns
            });

            totalSuccess += response.successCount || 0;
            totalFailure += response.failureCount || 0;

            (response.responses || []).forEach((resp, idx) => {
                if (!resp.success && INVALID_TOKEN_CODES.has(resp.error?.code)) {
                    invalidTokens.push(chunk[idx]);
                }
            });
        }

        if (invalidTokens.length > 0) {
            await Token.deleteMany({ fcmToken: { $in: invalidTokens } });
        }

        const deliveryStatus =
            totalSuccess > 0 && totalFailure === 0
                ? 'sent'
                : totalSuccess > 0 && totalFailure > 0
                    ? 'partial_failure'
                    : 'failed';

        if (logId) {
            await NotificationLog.updateOne(
                { _id: log._id },
                {
                    $set: {
                        deliveryStatus,
                        successCount: totalSuccess,
                        failureCount: totalFailure
                    }
                }
            );
        }

        return {
            success: totalSuccess > 0,
            sent: totalSuccess,
            failed: totalFailure,
            invalidPruned: invalidTokens.length,
            logId
        };
    } catch (error) {
        console.error('Error sending event notification:', error);
        return { success: false, error };
    }
};

const cleanOldNotifications = async () => {
    try {
        const oneMonthAgo = moment().subtract(1, 'month').toDate();
        const result = await NotificationLog.deleteMany({
            createdAt: { $lt: oneMonthAgo }
        });
        console.log(`Notification cleanup: Deleted ${result.deletedCount} notifications older than 1 month.`);
    } catch (error) {
        console.error('Error cleaning old notifications:', error);
    }
};

module.exports = {
    NOTIFICATION_TYPES,
    MAX_MULTICAST_BATCH_SIZE,
    getNotificationConfig,
    sendEventNotification,
    isNotificationEnabledForUser,
    normalizeTimezone,
    getLocalDateStringForTimezone,
    chunkTokens,
    cleanOldNotifications
};
