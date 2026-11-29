const mockQueueAdd = jest.fn();
const mockQueueConstructor = jest.fn().mockImplementation((name, opts) => ({
    name,
    opts,
    add: mockQueueAdd
}));
const mockWorkerConstructor = jest.fn().mockImplementation((name, processor, opts) => ({
    name,
    processor,
    opts,
    close: jest.fn()
}));

jest.mock('bullmq', () => ({
    Queue: mockQueueConstructor,
    Worker: mockWorkerConstructor
}));

const mockRedisStore = new Map();
const mockRedisClient = {
    set: jest.fn(async (key, val, ...args) => {
        if (args.includes('NX') && mockRedisStore.has(key)) {
            return null;
        }
        mockRedisStore.set(key, val);
        return 'OK';
    }),
    get: jest.fn(async (key) => mockRedisStore.get(key) ?? null)
};

jest.mock('../../src/config/redis', () => mockRedisClient);
jest.mock('../../src/models/Token');
jest.mock('../../src/models/User');
jest.mock('../../src/models/NotificationLog');
jest.mock('../../src/models/DailyChallenge');
jest.mock('../../src/models/UserQuestion');
jest.mock('../../src/models/UserActivityLog');
jest.mock('../../services/notificationService', () => ({
    normalizeTimezone: jest.fn((tz) => (!tz || tz === 'Asia/Calcutta' ? 'Asia/Kolkata' : tz)),
    sendEventNotification: jest.fn()
}));

const Token = require('../../src/models/Token');
const User = require('../../src/models/User');
const NotificationLog = require('../../src/models/NotificationLog');
const DailyChallenge = require('../../src/models/DailyChallenge');
const UserQuestion = require('../../src/models/UserQuestion');
const UserActivityLog = require('../../src/models/UserActivityLog');
const NotificationService = require('../../services/notificationService');
const notificationQueue = require('../../src/queues/notification.queue');
const { processNotificationJob, notificationWorker } = require('../../src/workers/notification.worker');
const CronService = require('../../src/services/cronService');

describe('Story 3: Cron Notification Engine & BullMQ Worker', () => {
    const baseUser = (overrides = {}) => ({
        _id: 'user-1',
        isActive: true,
        profile: { preferredLanguage: 'en' },
        gamification: { currentStreak: 5 },
        settings: {
            notifications: {
                push: true,
                studyReminders: true,
                dailyChallenge: true,
                neuronzRevision: true,
                mockTests: true,
                weeklyReports: true,
                preferredStudyHour: 8,
                quietHours: { enabled: true, startHour: 22, endHour: 7 }
            },
            notificationEngagement: {
                consecutiveUnopenedAutomated: 0,
                inBackoffMode: false
            }
        },
        ...overrides
    });

    beforeEach(() => {
        jest.clearAllMocks();
        jest.useRealTimers();
        mockRedisStore.clear();

        Token.aggregate = jest.fn().mockResolvedValue([]);
        Token.deleteMany = jest.fn().mockResolvedValue({ deletedCount: 1 });
        User.find = jest.fn().mockResolvedValue([]);
        NotificationLog.countDocuments = jest.fn().mockResolvedValue(0);
        NotificationLog.findOne = jest.fn().mockResolvedValue(null);
        DailyChallenge.hasUserCompletedToday = jest.fn().mockResolvedValue(false);
        UserQuestion.exists = jest.fn().mockResolvedValue(null);
        UserQuestion.countDocuments = jest.fn().mockResolvedValue(5);
        UserActivityLog.countDocuments = jest.fn().mockResolvedValue(0);
        mockQueueAdd.mockResolvedValue({ id: 'job-1' });
    });

    test('AC-PN003-01: removes duplicate morning NeuronZ cron and enforces single-instance Redis lock', async () => {
        expect(CronService.initNeuronzMorningReminder).toBeUndefined();
        expect(CronService.sendMorningDecayAlerts).toBeUndefined();

        jest.useFakeTimers().setSystemTime(new Date('2026-11-29T02:30:00.000Z')); // 08:00 IST
        Token.aggregate.mockResolvedValue([{ _id: 'user-1', timezone: 'Asia/Kolkata' }]);
        User.find.mockResolvedValue([baseUser()]);

        const [firstRun, secondRun] = await Promise.all([
            CronService.processLocalTimeNotifications(),
            CronService.processLocalTimeNotifications()
        ]);

        const lockCalls = mockRedisClient.set.mock.calls.filter(
            ([key, , , , nx]) => key.startsWith('cron:lock:notifications:local-time:') && nx === 'NX'
        );
        expect(lockCalls).toHaveLength(2);
        expect([firstRun.skipped, secondRun.skipped].sort()).toEqual([false, true]);
        expect(mockQueueAdd).toHaveBeenCalledTimes(1);
        expect(mockQueueAdd).toHaveBeenCalledWith(
            'dispatch',
            expect.objectContaining({
                userId: 'user-1',
                notificationType: 'neuronz_review_reminder'
            })
        );
    });

    test('AC-PN003-02: blocks automated nudges during quiet hours (22:30) and enforces 2/day habit cap', async () => {
        // 22:30 IST = 17:00 UTC
        jest.useFakeTimers().setSystemTime(new Date('2026-11-29T17:00:00.000Z'));
        Token.aggregate.mockResolvedValue([{ _id: 'user-1', timezone: 'Asia/Kolkata' }]);
        User.find.mockResolvedValue([
            baseUser({
                settings: {
                    notifications: {
                        push: true,
                        preferredStudyHour: 22,
                        quietHours: { enabled: true, startHour: 22, endHour: 7 }
                    }
                }
            })
        ]);

        const quietResult = await CronService.processLocalTimeNotifications();
        expect(quietResult.enqueuedCount).toBe(0);
        expect(mockQueueAdd).not.toHaveBeenCalled();

        // Now test 2/day cap at 17:00 IST (11:30 UTC)
        mockRedisStore.clear();
        jest.setSystemTime(new Date('2026-11-29T11:30:00.000Z'));
        User.find.mockResolvedValue([baseUser()]);
        NotificationLog.countDocuments.mockResolvedValue(2);

        const capResult = await CronService.processLocalTimeNotifications();
        expect(capResult.enqueuedCount).toBe(0);
        expect(mockQueueAdd).not.toHaveBeenCalled();
    });

    test('AC-PN003-03: suppresses completed Daily Challenge (17:00), active-today Streak Saver (20:30), and <4h NeuronZ', async () => {
        // 17:00 IST = 11:30 UTC -> Daily Challenge completed
        jest.useFakeTimers().setSystemTime(new Date('2026-11-29T11:30:00.000Z'));
        Token.aggregate.mockResolvedValue([{ _id: 'user-1', timezone: 'Asia/Kolkata' }]);
        User.find.mockResolvedValue([baseUser()]);
        DailyChallenge.hasUserCompletedToday.mockResolvedValue(true);

        await CronService.processLocalTimeNotifications();
        expect(mockQueueAdd).not.toHaveBeenCalled();

        // 20:30 IST = 15:00 UTC -> UserActivityLog today skips Streak Saver
        mockRedisStore.clear();
        jest.setSystemTime(new Date('2026-11-29T15:00:00.000Z'));
        DailyChallenge.hasUserCompletedToday.mockResolvedValue(false);
        UserActivityLog.countDocuments.mockResolvedValue(1);

        await CronService.processLocalTimeNotifications();
        expect(mockQueueAdd).not.toHaveBeenCalled();

        // 08:00 IST = 02:30 UTC -> UserQuestion.lastReviewed within 4h skips NeuronZ
        mockRedisStore.clear();
        jest.setSystemTime(new Date('2026-11-29T02:30:00.000Z'));
        UserQuestion.exists.mockResolvedValue({ _id: 'uq-1' });

        await CronService.processLocalTimeNotifications();
        expect(mockQueueAdd).not.toHaveBeenCalled();
    });

    test('AC-PN003-04: 3-day backoff suppresses weekday nudges and allows Sunday weekly_progress_digest', async () => {
        const backoffUser = baseUser({
            settings: {
                notifications: {
                    push: true,
                    studyReminders: true,
                    dailyChallenge: true,
                    weeklyReports: true,
                    preferredStudyHour: 8,
                    quietHours: { enabled: true, startHour: 22, endHour: 7 }
                },
                notificationEngagement: {
                    consecutiveUnopenedAutomated: 3,
                    inBackoffMode: true
                }
            }
        });

        // Monday 17:00 IST = 2026-11-30T11:30:00Z -> suppressed
        jest.useFakeTimers().setSystemTime(new Date('2026-11-30T11:30:00.000Z'));
        Token.aggregate.mockResolvedValue([{ _id: 'user-1', timezone: 'Asia/Kolkata' }]);
        User.find.mockResolvedValue([backoffUser]);

        await CronService.processLocalTimeNotifications();
        expect(mockQueueAdd).not.toHaveBeenCalled();

        // Sunday 18:30 IST = 2026-11-29T13:00:00Z -> weekly_progress_digest allowed
        mockRedisStore.clear();
        jest.setSystemTime(new Date('2026-11-29T13:00:00.000Z'));
        UserActivityLog.countDocuments.mockResolvedValue(42);

        await CronService.processLocalTimeNotifications();
        expect(mockQueueAdd).toHaveBeenCalledTimes(1);
        expect(mockQueueAdd).toHaveBeenCalledWith(
            'dispatch',
            expect.objectContaining({
                userId: 'user-1',
                notificationType: 'weekly_progress_digest'
            })
        );
    });

    test('AC-PN008-01: BullMQ queue configures 3-attempt exponential backoff; worker retries transient errors and prunes permanent token errors', async () => {
        expect(notificationQueue.opts.defaultJobOptions).toEqual(
            expect.objectContaining({
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 }
            })
        );
        expect(notificationWorker.opts).toEqual(
            expect.objectContaining({
                concurrency: 10,
                limiter: { max: 500, duration: 1000 }
            })
        );

        const transientErr = Object.assign(new Error('FCM unavailable'), {
            code: 'messaging/server-unavailable'
        });
        NotificationService.sendEventNotification.mockRejectedValueOnce(transientErr);

        await expect(
            processNotificationJob({
                data: {
                    userId: 'user-1',
                    notificationType: 'daily_challenge_reminder',
                    title: 'Test',
                    body: 'Body'
                }
            })
        ).rejects.toThrow('FCM unavailable');

        const permanentErr = Object.assign(new Error('Not registered'), {
            code: 'messaging/registration-token-not-registered'
        });
        NotificationService.sendEventNotification.mockRejectedValueOnce(permanentErr);

        const permResult = await processNotificationJob({
            data: {
                userId: 'user-1',
                notificationType: 'daily_challenge_reminder',
                title: 'Test',
                body: 'Body',
                metadata: { fcmToken: 'stale-token-123' }
            }
        });

        expect(permResult).toEqual(expect.objectContaining({ pruned: true }));
        expect(Token.deleteMany).toHaveBeenCalledWith({ fcmToken: 'stale-token-123' });
    });
});
