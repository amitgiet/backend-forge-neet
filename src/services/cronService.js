const cron = require('node-cron');
const moment = require('moment-timezone');
const redisClient = require('../config/redis');
const notificationQueue = require('../queues/notification.queue');
const Token = require('../models/Token');
const DailyChallenge = require('../models/DailyChallenge');
const NotificationLog = require('../models/NotificationLog');
const NotificationService = require('../../services/notificationService');
const User = require('../models/User');
const UserQuestion = require('../models/UserQuestion');
const UserActivityLog = require('../models/UserActivityLog');
const MockTest = require('../models/MockTest');

const BATCH_SIZE = 500;
const DAILY_HABIT_CAP = 2;
const EXAM_MILESTONE_DAYS = new Set([180, 90, 60, 30, 14, 7, 1]);
const REENGAGEMENT_DAYS = new Set([3, 7, 14]);

const AUTOMATED_HABIT_TYPES = [
    'streak_saver_reminder',
    'daily_challenge_reminder',
    'neuronz_review_reminder',
    'mock_test_reminder',
    'weekly_progress_digest',
    'exam_countdown_milestone',
    'reengagement_nudge'
];

const getLocalizedCopy = (notificationType, language = 'en', context = {}) => {
    const lang = language === 'hi' ? 'hi' : 'en';
    const dueCount = context.dueCount || 0;
    const streak = context.streak || 0;
    const questionsCount = context.questionsCount || 0;
    const daysLeft = context.daysLeft || 0;

    const templates = {
        neuronz_review_reminder: {
            en: {
                title: 'NeuronZ Review Due',
                body: `${dueCount} high-yield NEET cards are ready for revision.`
            },
            hi: {
                title: 'NeuronZ रिवीज़न तैयार है',
                body: `आज ${dueCount} ज़रूरी NEET प्रश्न रिवीज़न के लिए बाकी हैं।`
            }
        },
        daily_challenge_reminder: {
            en: {
                title: 'Daily Challenge Awaits',
                body: 'Solve today’s Daily Challenge and keep your streak alive.'
            },
            hi: {
                title: 'डेली चैलेंज बाकी है',
                body: 'आज का डेली चैलेंज पूरा करें और अपनी स्ट्रीक बनाए रखें।'
            }
        },
        streak_saver_reminder: {
            en: {
                title: `Save Your ${streak}-Day Streak`,
                body: 'Complete 1 quick practice set before midnight to protect your streak.'
            },
            hi: {
                title: `${streak}-दिन की स्ट्रीक बचाएं`,
                body: 'मिडनाइट से पहले 1 छोटा अभ्यास सेट पूरा करके स्ट्रीक बचाएं।'
            }
        },
        mock_test_reminder: {
            en: {
                title: 'Weekend Mock Test Ready',
                body: 'Take a full-length NEET mock test today and benchmark your rank.'
            },
            hi: {
                title: 'वीकेंड मॉक टेस्ट तैयार है',
                body: 'आज एक NEET मॉक टेस्ट दें और अपनी रैंक की जांच करें।'
            }
        },
        weekly_progress_digest: {
            en: {
                title: 'Your Weekly NEET Digest',
                body: `You solved ${questionsCount} questions this week. Check your report.`
            },
            hi: {
                title: 'साप्ताहिक NEET रिपोर्ट',
                body: `इस सप्ताह आपने ${questionsCount} प्रश्न हल किए। अपनी रिपोर्ट देखें।`
            }
        },
        exam_countdown_milestone: {
            en: {
                title: `${daysLeft} Days to NEET`,
                body: 'Stay consistent with daily NeuronZ and mock practice.'
            },
            hi: {
                title: `NEET में ${daysLeft} दिन बाकी`,
                body: 'रोज़ाना NeuronZ और मॉक टेस्ट के साथ तैयारी मजबूत रखें।'
            }
        },
        reengagement_nudge: {
            en: {
                title: 'We Miss Your Prep',
                body: 'Jump back in with a quick 5-minute NEET revision session.'
            },
            hi: {
                title: 'तैयारी फिर से शुरू करें',
                body: 'सिर्फ 5 मिनट के क्विक NEET रिवीज़न से अपनी लय वापस पाएं।'
            }
        },
        subscription_expiring_soon: {
            en: {
                title: `Plan Expires in ${daysLeft}d`,
                body: 'Renew your NEETForge plan to keep uninterrupted mock & AI access.'
            },
            hi: {
                title: `प्लान ${daysLeft} दिन में समाप्त`,
                body: 'मॉक टेस्ट और AI एक्सेस जारी रखने के लिए प्लान रिन्यू करें।'
            }
        },
        subscription_expired: {
            en: {
                title: 'Subscription Expired',
                body: 'Your plan has expired. Renew anytime to unlock Pro features.'
            },
            hi: {
                title: 'सब्सक्रिप्शन समाप्त हो गया',
                body: 'आपका प्लान समाप्त हो गया है। प्रो फीचर्स के लिए रिन्यू करें।'
            }
        },
        live_test_going_live: {
            en: {
                title: 'Live Mock Test Starting Soon',
                body: `${context.testTitle || 'All-India NEET Mock Test'} is going live now. Join in!`
            },
            hi: {
                title: 'लाइव मॉक टेस्ट शुरू हो रहा है',
                body: `${context.testTitle || 'NEET लाइव मॉक टेस्ट'} अभी शुरू हो रहा है। तुरंत जुड़ें!`
            }
        }
    };

    const entry = templates[notificationType];
    return entry ? entry[lang] : { title: 'NEETForge Reminder', body: 'Continue your NEET preparation.' };
};

class CronService {
    static initialize() {
        cron.schedule('*/15 * * * *', async () => {
            await this.processLocalTimeNotifications();
            await this.processLiveTestNotifications();
        });

        this.initSubscriptionExpiryNotifier();
        this.initSubscriptionSweeper();
    }

    static async acquireCronLock(jobName, bucketKey, ttlSeconds = 840) {
        const lockKey = `cron:lock:notifications:${jobName}:${bucketKey}`;
        const instanceId = `${process.pid}-${Date.now()}`;

        if (redisClient.store instanceof Map) {
            const existing = await redisClient.get(lockKey);
            if (existing !== null) return false;
            await redisClient.set(lockKey, instanceId, 'EX', ttlSeconds);
            return true;
        }

        const result = await redisClient.set(lockKey, instanceId, 'EX', ttlSeconds, 'NX');
        return result === 'OK';
    }

    static isWithinQuietHours(user, localHour) {
        const quiet = user?.settings?.notifications?.quietHours;
        if (quiet && quiet.enabled === false) return false;

        const startHour = quiet?.startHour ?? 22;
        const endHour = quiet?.endHour ?? 7;

        if (startHour === endHour) return false;
        if (startHour > endHour) {
            return localHour >= startHour || localHour < endHour;
        }
        return localHour >= startHour && localHour < endHour;
    }

    static isInBackoffMode(user) {
        const engagement = user?.settings?.notificationEngagement;
        return Boolean(
            engagement?.inBackoffMode ||
            (engagement?.consecutiveUnopenedAutomated || 0) >= 3
        );
    }

    static async enqueueNotification(userId, notificationType, title, body, metadata = {}, jobOpts = {}) {
        const payload = {
            userId: userId.toString(),
            notificationType,
            title,
            body,
            metadata
        };
        if (jobOpts && Object.keys(jobOpts).length > 0) {
            return notificationQueue.add('dispatch', payload, jobOpts);
        }
        return notificationQueue.add('dispatch', payload);
    }

    static async processLocalTimeNotifications() {
        try {
            const nowUtc = moment.utc();
            const bucketMinute = Math.floor(nowUtc.minute() / 15) * 15;
            const bucketKey = `${nowUtc.format('YYYY-MM-DD-HH')}:${String(bucketMinute).padStart(2, '0')}`;

            const acquired = await this.acquireCronLock('local-time', bucketKey, 840);
            if (!acquired) {
                return { skipped: true, reason: 'lock_not_acquired' };
            }

            const activeUsers = await Token.aggregate([
                { $match: { isActive: true, fcmToken: { $nin: [null, ''] } } },
                { $group: { _id: '$user', timezone: { $first: '$timezone' } } }
            ]);

            let enqueuedCount = 0;

            for (let i = 0; i < activeUsers.length; i += BATCH_SIZE) {
                const batch = activeUsers.slice(i, i + BATCH_SIZE);
                const batchId = `${bucketKey}-b${Math.floor(i / BATCH_SIZE)}`;
                const userIds = batch.map((item) => item._id);

                const users = await User.find({ _id: { $in: userIds }, isActive: { $ne: false } });
                const userMap = new Map(users.map((u) => [u._id.toString(), u]));

                for (const entry of batch) {
                    const user = userMap.get(entry._id.toString());
                    if (!user) continue;

                    const tz = NotificationService.normalizeTimezone(entry.timezone);
                    const localMoment = moment().tz(tz);
                    const currentHour = localMoment.hour();
                    const currentMinute = localMoment.minute();
                    const dateStr = localMoment.format('YYYY-MM-DD');
                    const dayOfWeek = localMoment.day();

                    if (this.isWithinQuietHours(user, currentHour)) {
                        continue;
                    }

                    const prefs = user.settings?.notifications || {};
                    if (prefs.push === false) {
                        continue;
                    }

                    let todaysAutomatedCount = await NotificationLog.countDocuments({
                        userId: user._id,
                        date: dateStr,
                        notificationType: { $in: AUTOMATED_HABIT_TYPES },
                        deliveryStatus: { $in: ['queued', 'sent', 'partial_failure'] }
                    });

                    if (todaysAutomatedCount >= DAILY_HABIT_CAP) {
                        continue;
                    }

                    const inBackoff = this.isInBackoffMode(user);
                    const preferredStudyHour = prefs.preferredStudyHour ?? 8;
                    const candidates = [];

                    if (currentHour === 20 && currentMinute >= 30 && currentMinute < 45) {
                        candidates.push('streak_saver_reminder');
                    }
                    if (currentHour === 17 && currentMinute < 15) {
                        candidates.push('daily_challenge_reminder');
                    }
                    if (currentHour === preferredStudyHour && currentMinute < 15) {
                        candidates.push('neuronz_review_reminder');
                    }
                    if ((dayOfWeek === 0 || dayOfWeek === 6) && currentHour === 10 && currentMinute < 15) {
                        candidates.push('mock_test_reminder');
                    }
                    if (dayOfWeek === 0 && currentHour === 18 && currentMinute >= 30 && currentMinute < 45) {
                        candidates.push('weekly_progress_digest');
                    }
                    if (currentHour === 9 && currentMinute < 15) {
                        candidates.push('exam_countdown_milestone');
                    }
                    if (currentHour === 18 && currentMinute < 15) {
                        candidates.push('reengagement_nudge');
                    }

                    const filteredCandidates = inBackoff
                        ? candidates.filter((type) => type === 'weekly_progress_digest')
                        : candidates;

                    const lang = user.profile?.preferredLanguage || 'en';

                    for (const type of filteredCandidates) {
                        if (todaysAutomatedCount >= DAILY_HABIT_CAP) break;

                        const sent = await this.evaluateAndEnqueueHabit(
                            user,
                            type,
                            dateStr,
                            tz,
                            localMoment,
                            lang,
                            batchId
                        );

                        if (sent) {
                            todaysAutomatedCount += 1;
                            enqueuedCount += 1;
                        }
                    }
                }
            }

            return { skipped: false, enqueuedCount };
        } catch (error) {
            console.error('Error processing cron notifications:', error);
            return { skipped: false, error };
        }
    }

    static async evaluateAndEnqueueHabit(user, notificationType, dateStr, timezone, localMoment, lang, batchId) {
        const prefs = user.settings?.notifications || {};

        const existingLog = await NotificationLog.findOne({
            userId: user._id,
            notificationType,
            date: dateStr,
            deliveryStatus: { $in: ['queued', 'sent', 'partial_failure'] }
        });
        if (existingLog) return false;

        let copyContext = {};

        switch (notificationType) {
            case 'streak_saver_reminder': {
                if (prefs.studyReminders === false || prefs.dailyChallenge === false) return false;
                const currentStreak = user.gamification?.currentStreak || 0;
                if (currentStreak < 2) return false;

                const completedToday = await DailyChallenge.hasUserCompletedToday(user._id);
                if (completedToday) return false;

                const localStartOfDay = localMoment.clone().startOf('day').toDate();
                const activityToday = await UserActivityLog.countDocuments({
                    userId: user._id,
                    createdAt: { $gte: localStartOfDay }
                });
                if (activityToday > 0) return false;

                copyContext = { streak: currentStreak };
                break;
            }

            case 'daily_challenge_reminder': {
                if (prefs.studyReminders === false || prefs.dailyChallenge === false) return false;
                const completedToday = await DailyChallenge.hasUserCompletedToday(user._id);
                if (completedToday) return false;
                break;
            }

            case 'neuronz_review_reminder': {
                if (prefs.studyReminders === false || prefs.neuronzRevision === false) return false;
                const fourHoursAgo = moment().subtract(4, 'hours').toDate();
                const reviewedRecently = await UserQuestion.exists({
                    userId: user._id,
                    lastReviewed: { $gte: fourHoursAgo }
                });
                if (reviewedRecently) return false;

                const dueCount = await UserQuestion.countDocuments({
                    userId: user._id,
                    nextRevision: { $lte: new Date() }
                });
                if (dueCount === 0) return false;

                copyContext = { dueCount };
                break;
            }

            case 'mock_test_reminder': {
                if (prefs.mockTests === false) return false;
                break;
            }

            case 'weekly_progress_digest': {
                if (prefs.weeklyReports === false) return false;
                const sevenDaysAgo = moment().subtract(7, 'days').toDate();
                const questionsCount = await UserActivityLog.countDocuments({
                    userId: user._id,
                    createdAt: { $gte: sevenDaysAgo }
                });
                copyContext = { questionsCount };
                break;
            }

            case 'exam_countdown_milestone': {
                if (prefs.weeklyReports === false) return false;
                const targetYear = Number(user.profile?.targetYear || user.exams?.[0]?.targetYear);
                if (!targetYear) return false;
                const examMoment = moment.tz(`${targetYear}-05-05`, 'YYYY-MM-DD', timezone).startOf('day');
                const daysLeft = examMoment.diff(localMoment.clone().startOf('day'), 'days');
                if (!EXAM_MILESTONE_DAYS.has(daysLeft)) return false;
                copyContext = { daysLeft };
                break;
            }

            case 'reengagement_nudge': {
                if (prefs.weeklyReports === false) return false;
                const lastActive = user.gamification?.lastStudyDate || user.lastLoginAt;
                if (!lastActive) return false;
                const daysInactive = localMoment.clone().startOf('day').diff(
                    moment(lastActive).tz(timezone).startOf('day'),
                    'days'
                );
                if (!REENGAGEMENT_DAYS.has(daysInactive)) return false;
                break;
            }

            default:
                return false;
        }

        const { title, body } = getLocalizedCopy(notificationType, lang, copyContext);
        await this.enqueueNotification(user._id, notificationType, title, body, {
            date: dateStr,
            timezone,
            dedupKey: dateStr,
            batchId,
            ...copyContext
        });

        return true;
    }

    static async processLiveTestNotifications() {
        try {
            const nowUtc = moment.utc();
            const bucketMinute = Math.floor(nowUtc.minute() / 15) * 15;
            const bucketKey = `${nowUtc.format('YYYY-MM-DD-HH')}:${String(bucketMinute).padStart(2, '0')}`;

            const acquired = await this.acquireCronLock('live-test', bucketKey, 840);
            if (!acquired) return { skipped: true, reason: 'lock_not_acquired' };

            const now = nowUtc.toDate();
            const windowEnd = nowUtc.clone().add(15, 'minutes').toDate();

            const liveTests = await MockTest.find({
                isScheduled: true,
                isActive: true,
                scheduledAt: { $gte: now, $lte: windowEnd }
            }).select('_id testId seriesKey title');

            if (!liveTests || liveTests.length === 0) {
                return { dispatched: 0 };
            }

            const activeUsers = await Token.aggregate([
                { $match: { isActive: true, fcmToken: { $nin: [null, ''] } } },
                { $group: { _id: '$user', timezone: { $first: '$timezone' } } }
            ]);

            let enqueuedCount = 0;

            for (const test of liveTests) {
                const testKey = String(test.testId || test._id);
                const seriesKey = String(test.seriesKey || test.testId || test._id);
                const testTitle = test.title?.en || 'All-India NEET Mock Test';

                for (let i = 0; i < activeUsers.length; i += BATCH_SIZE) {
                    const batch = activeUsers.slice(i, i + BATCH_SIZE);
                    const userIds = batch.map((item) => item._id);
                    const users = await User.find({ _id: { $in: userIds }, isActive: { $ne: false } })
                        .select('_id profile.preferredLanguage settings.notifications');
                    const userMap = new Map(users.map((u) => [u._id.toString(), u]));

                    for (const entry of batch) {
                        const user = userMap.get(entry._id.toString());
                        if (!user) continue;
                        const prefs = user.settings?.notifications || {};
                        if (prefs.push === false || prefs.mockTests === false) continue;

                        const lang = user.profile?.preferredLanguage || 'en';
                        const { title, body } = getLocalizedCopy('live_test_going_live', lang, { testTitle });

                        await this.enqueueNotification(user._id, 'live_test_going_live', title, body, {
                            screen: '/(auth)/tests/[seriesKey]',
                            params: { seriesKey },
                            collapseTag: `live_${testKey}`,
                            dedupKey: `live_${testKey}`
                        }).catch(() => {});
                        enqueuedCount += 1;
                    }
                }
            }

            return { dispatched: enqueuedCount };
        } catch (err) {
            console.error('[Live Test Notifier Error]', err);
            return { dispatched: 0, error: err.message };
        }
    }

    static initSubscriptionExpiryNotifier() {
        return cron.schedule('0 * * * *', async () => {
            try {
                const bucketKey = moment.utc().format('YYYY-MM-DD-HH');
                const acquired = await this.acquireCronLock('subscription-expiry-notifier', bucketKey, 3300);
                if (!acquired) return;
                await this.notifyExpiringSubscriptions();
            } catch (err) {
                console.error('[Subscription Expiry Notifier Error]', err);
            }
        });
    }

    static async notifyExpiringSubscriptions(now = new Date()) {
        const expiringUsers = await User.find({
            'subscription.plan': { $ne: 'free' },
            'subscription.status': 'active',
            'subscription.currentPeriodEnd': {
                $gt: now,
                $lte: moment(now).add(3, 'days').toDate()
            }
        }).select('_id profile.preferredLanguage subscription.currentPeriodEnd');

        let notified = 0;

        for (const user of expiringUsers) {
            const daysLeft = Math.ceil(
                moment(user.subscription.currentPeriodEnd).diff(moment(now), 'hours') / 24
            );
            if (daysLeft === 3 || daysLeft === 1) {
                const window = `T-${daysLeft}d`;
                const periodEndDate = moment.utc(user.subscription.currentPeriodEnd).format('YYYY-MM-DD');
                const lang = user.profile?.preferredLanguage || 'en';
                const { title, body } = getLocalizedCopy('subscription_expiring_soon', lang, { daysLeft });
                await this.enqueueNotification(user._id, 'subscription_expiring_soon', title, body, {
                    dedupKey: `${window}_${periodEndDate}`,
                    screen: '/(auth)/(tabs)/profile'
                }).catch(() => {});
                notified += 1;
            }
        }

        return notified;
    }

    static initSubscriptionSweeper() {
        return cron.schedule('0 * * * *', async () => {
            try {
                const bucketKey = moment.utc().format('YYYY-MM-DD-HH');
                const acquired = await this.acquireCronLock('subscription-sweeper', bucketKey, 3300);
                if (!acquired) return;
                await this.sweepExpiredSubscriptions();
            } catch (err) {
                console.error('[Subscription Sweeper Error]', err);
            }
        });
    }

    static async sweepExpiredSubscriptions() {
        const now = new Date();
        const todayStr = moment.utc().format('YYYY-MM-DD');

        await this.notifyExpiringSubscriptions(now);

        const newlyExpiredUsers = await User.find({
            'subscription.plan': { $ne: 'free' },
            'subscription.currentPeriodEnd': { $lte: now }
        }).select('_id profile.preferredLanguage settings.notifications');

        const result = await User.updateMany(
            {
                'subscription.plan': { $ne: 'free' },
                'subscription.currentPeriodEnd': { $lte: now }
            },
            {
                $set: {
                    'subscription.plan': 'free',
                    'subscription.status': 'expired'
                }
            }
        );

        for (const user of newlyExpiredUsers) {
            const lang = user.profile?.preferredLanguage || 'en';
            const { title, body } = getLocalizedCopy('subscription_expired', lang);
            const tokenDoc = await Token.findOne({ user: user._id, isActive: true }).select('timezone').catch(() => null);
            const tz = NotificationService.normalizeTimezone(tokenDoc?.timezone || 'Asia/Kolkata');
            const localMoment = moment(now).tz(tz);
            const localHour = localMoment.hour();

            let jobOpts = {};
            if (this.isWithinQuietHours(user, localHour) || localHour < 8 || localHour >= 22) {
                const target = localMoment.clone().hour(8).minute(0).second(0).millisecond(0);
                if (localHour >= 22) {
                    target.add(1, 'day');
                }
                const delayMs = Math.max(0, target.diff(localMoment));
                if (delayMs > 0) {
                    jobOpts = { delay: delayMs };
                }
            }

            await this.enqueueNotification(
                user._id,
                'subscription_expired',
                title,
                body,
                {
                    dedupKey: todayStr,
                    screen: '/(auth)/(tabs)/profile'
                },
                jobOpts
            ).catch(() => {});
        }

        return result;
    }
}

CronService.initSubscriptionSweeper = CronService.initSubscriptionSweeper;
CronService.sweepExpiredSubscriptions = CronService.sweepExpiredSubscriptions;
CronService.initSubscriptionExpiryNotifier = CronService.initSubscriptionExpiryNotifier;
CronService.notifyExpiringSubscriptions = CronService.notifyExpiringSubscriptions;
CronService.processLiveTestNotifications = CronService.processLiveTestNotifications;

module.exports = CronService;
module.exports.initSubscriptionSweeper = CronService.initSubscriptionSweeper;
module.exports.sweepExpiredSubscriptions = CronService.sweepExpiredSubscriptions;
module.exports.initSubscriptionExpiryNotifier = CronService.initSubscriptionExpiryNotifier;
module.exports.notifyExpiringSubscriptions = CronService.notifyExpiringSubscriptions;
module.exports.processLiveTestNotifications = CronService.processLiveTestNotifications;
module.exports.getLocalizedCopy = getLocalizedCopy;
