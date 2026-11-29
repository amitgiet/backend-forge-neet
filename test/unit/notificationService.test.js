const mockSendEachForMulticast = jest.fn();

jest.mock('../../src/config/Firebase', () => ({
    __isConfigured: true,
    apps: [{}],
    messaging: () => ({
        sendEachForMulticast: mockSendEachForMulticast
    })
}));

const admin = require('../../src/config/Firebase');
const User = require('../../src/models/User');
const Token = require('../../src/models/Token');
const NotificationLog = require('../../src/models/NotificationLog');
const NotificationService = require('../../services/notificationService');

describe('NotificationService (Story 1)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        admin.__isConfigured = true;
        admin.apps = [{}];
        jest.spyOn(NotificationLog, 'findOne').mockResolvedValue(null);
        jest.spyOn(NotificationLog, 'create').mockResolvedValue({
            _id: { toString: () => 'log-123' }
        });
        jest.spyOn(NotificationLog, 'updateOne').mockResolvedValue({ modifiedCount: 1 });
        jest.spyOn(Token, 'deleteMany').mockResolvedValue({ deletedCount: 0 });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('removes legacy meal/recipe/hydration/fasting types and NotificationLog mealType path', () => {
        const keys = Object.keys(NotificationService.NOTIFICATION_TYPES);
        const legacyPrefixes = ['MEAL_', 'RECIPE_', 'HYDRATION_', 'FASTING_'];

        for (const prefix of legacyPrefixes) {
            expect(keys.some((k) => k.startsWith(prefix))).toBe(false);
        }

        expect(NotificationLog.schema.paths).not.toHaveProperty('mealType');
    });

    test('dispatches to all active devices with stringified data, channelId, apns-collapse-id, and chunks > 500 tokens', async () => {
        jest.spyOn(User, 'findById').mockReturnValue({
            select: jest.fn().mockResolvedValue({
                settings: {
                    notifications: {
                        push: true,
                        studyReminders: true,
                        neuronzRevision: true
                    }
                }
            })
        });

        jest.spyOn(Token, 'find').mockResolvedValue([
            { fcmToken: 'token-phone-1', timezone: 'Asia/Kolkata' },
            { fcmToken: 'token-tablet-2', timezone: 'Asia/Kolkata' }
        ]);

        mockSendEachForMulticast.mockResolvedValue({
            successCount: 2,
            failureCount: 0,
            responses: [{ success: true }, { success: true }]
        });

        const result = await NotificationService.sendEventNotification(
            'user-1',
            'neuronz_review_reminder',
            'NeuronZ Due',
            '12 Biology cards ready',
            null,
            { bypassCooldown: true }
        );

        expect(result).toMatchObject({
            success: true,
            sent: 2,
            failed: 0,
            invalidPruned: 0,
            logId: 'log-123'
        });

        expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);
        const payload = mockSendEachForMulticast.mock.calls[0][0];
        expect(payload.tokens).toEqual(['token-phone-1', 'token-tablet-2']);
        expect(payload.data.screen).toBe('/(auth)/revision');
        expect(payload.data.logId).toBe('log-123');
        expect(payload.android.notification.channelId).toBe('study-reminders');
        expect(payload.apns.headers['apns-collapse-id']).toBe('neuronz_review_reminder');

        mockSendEachForMulticast.mockClear();
        const manyTokens = Array.from({ length: 505 }, (_, i) => ({
            fcmToken: `token-${i}`,
            timezone: 'Asia/Kolkata'
        }));
        jest.spyOn(Token, 'find').mockResolvedValue(manyTokens);
        mockSendEachForMulticast
            .mockResolvedValueOnce({
                successCount: 500,
                failureCount: 0,
                responses: Array.from({ length: 500 }, () => ({ success: true }))
            })
            .mockResolvedValueOnce({
                successCount: 5,
                failureCount: 0,
                responses: Array.from({ length: 5 }, () => ({ success: true }))
            });

        const batchResult = await NotificationService.sendEventNotification(
            'user-1',
            'neuronz_review_reminder',
            'NeuronZ Due',
            '12 Biology cards ready',
            null,
            { bypassCooldown: true }
        );

        expect(mockSendEachForMulticast).toHaveBeenCalledTimes(2);
        expect(mockSendEachForMulticast.mock.calls[0][0].tokens).toHaveLength(500);
        expect(mockSendEachForMulticast.mock.calls[1][0].tokens).toHaveLength(5);
        expect(batchResult.sent).toBe(505);
    });

    test('prunes unregistered/invalid tokens reported by sendEachForMulticast', async () => {
        jest.spyOn(User, 'findById').mockReturnValue({
            select: jest.fn().mockResolvedValue({
                settings: {
                    notifications: {
                        push: true,
                        doubtsAndSocial: true
                    }
                }
            })
        });

        jest.spyOn(Token, 'find').mockResolvedValue([
            { fcmToken: 'valid-token-1', timezone: 'Asia/Kolkata' },
            { fcmToken: 'stale-token-2', timezone: 'Asia/Kolkata' }
        ]);

        mockSendEachForMulticast.mockResolvedValue({
            successCount: 1,
            failureCount: 1,
            responses: [
                { success: true },
                {
                    success: false,
                    error: { code: 'messaging/registration-token-not-registered' }
                }
            ]
        });

        const result = await NotificationService.sendEventNotification(
            'user-1',
            'doubt_answered',
            'New Answer',
            'Someone answered your doubt'
        );

        expect(Token.deleteMany).toHaveBeenCalledWith({
            fcmToken: { $in: ['stale-token-2'] }
        });
        expect(result).toMatchObject({
            success: true,
            sent: 1,
            invalidPruned: 1
        });
    });

    test('skips mock_test_reminder when push is true and mockTests is false', async () => {
        jest.spyOn(User, 'findById').mockReturnValue({
            select: jest.fn().mockResolvedValue({
                settings: {
                    notifications: {
                        push: true,
                        mockTests: false
                    }
                }
            })
        });

        const result = await NotificationService.sendEventNotification(
            'user-1',
            'mock_test_reminder',
            'Weekend Mock',
            'Attempt your full syllabus mock today'
        );

        expect(result).toMatchObject({
            success: false,
            skipped: true,
            reason: 'disabled_by_user'
        });
        expect(mockSendEachForMulticast).not.toHaveBeenCalled();
    });

    test('configures 30-day TTL index on NotificationLog createdAt', () => {
        const indexes = NotificationLog.schema.indexes();
        const ttlIndex = indexes.find(
            ([fields, options]) =>
                fields.createdAt === 1 && options && options.expireAfterSeconds === 2592000
        );
        expect(ttlIndex).toBeDefined();
    });

    test('skips cleanly without throwing when Firebase is not configured', async () => {
        admin.__isConfigured = false;
        admin.apps = [];

        jest.spyOn(User, 'findById').mockReturnValue({
            select: jest.fn().mockResolvedValue({
                settings: {
                    notifications: {
                        push: true,
                        doubtsAndSocial: true
                    }
                }
            })
        });

        const result = await NotificationService.sendEventNotification(
            'user-1',
            'doubt_answered',
            'New Answer',
            'Someone answered your doubt'
        );

        expect(result).toMatchObject({
            success: false,
            skipped: true
        });
        expect(mockSendEachForMulticast).not.toHaveBeenCalled();
    });
});
