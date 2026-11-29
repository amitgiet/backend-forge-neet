const mongoose = require('mongoose');

jest.mock('../../src/models/User', () => ({
    findById: jest.fn(),
    findByIdAndUpdate: jest.fn()
}));

jest.mock('../../src/models/Token', () => ({
    findOneAndUpdate: jest.fn(),
    deleteOne: jest.fn()
}));

jest.mock('../../src/models/NotificationLog', () => ({
    findOneAndUpdate: jest.fn()
}));

jest.mock('../../services/notificationService', () => ({
    sendEventNotification: jest.fn()
}));

const User = require('../../src/models/User');
const Token = require('../../src/models/Token');
const NotificationLog = require('../../src/models/NotificationLog');
const NotificationService = require('../../services/notificationService');
const notificationController = require('../../src/controllers/notificationController');
const authController = require('../../src/controllers/authController');

const createMockRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
    cookie: jest.fn()
});

describe('notificationController & authController.logout (Story 2)', () => {
    const originalEnv = process.env.NODE_ENV;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.NODE_ENV = originalEnv;
    });

    afterAll(() => {
        process.env.NODE_ENV = originalEnv;
    });

    test('GET /preferences returns user settings merged with defaults', async () => {
        User.findById.mockReturnValue({
            select: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue({
                    settings: {
                        notifications: {
                            push: true,
                            doubtsAndSocial: false,
                            preferredStudyHour: 7
                        }
                    }
                })
            })
        });

        const req = { user: { id: 'user-1' } };
        const res = createMockRes();
        const next = jest.fn();

        await notificationController.getPreferences(req, res, next);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: expect.objectContaining({
                push: true,
                doubtsAndSocial: false,
                preferredStudyHour: 7,
                quietHours: { enabled: true, startHour: 22, endHour: 7 }
            })
        });
    });

    test('PATCH /preferences persists valid updates and rejects invalid study hour or quiet hours', async () => {
        User.findByIdAndUpdate.mockReturnValue({
            select: jest.fn().mockResolvedValue({
                settings: {
                    notifications: {
                        doubtsAndSocial: false,
                        preferredStudyHour: 7,
                        quietHours: { enabled: true, startHour: 22, endHour: 7 }
                    }
                }
            })
        });

        const validReq = {
            user: { id: 'user-1' },
            body: { doubtsAndSocial: false, preferredStudyHour: 7 }
        };
        const validRes = createMockRes();
        const next = jest.fn();

        await notificationController.updatePreferences(validReq, validRes, next);

        expect(User.findByIdAndUpdate).toHaveBeenCalledWith(
            'user-1',
            {
                $set: {
                    'settings.notifications.doubtsAndSocial': false,
                    'settings.notifications.preferredStudyHour': 7
                }
            },
            { new: true, runValidators: true }
        );
        expect(validRes.status).toHaveBeenCalledWith(200);
        expect(validRes.json).toHaveBeenCalledWith({
            success: true,
            data: expect.objectContaining({
                doubtsAndSocial: false,
                preferredStudyHour: 7
            })
        });

        const invalidHourRes = createMockRes();
        await notificationController.updatePreferences(
            { user: { id: 'user-1' }, body: { preferredStudyHour: 25 } },
            invalidHourRes,
            next
        );
        expect(invalidHourRes.status).toHaveBeenCalledWith(400);
        expect(invalidHourRes.json).toHaveBeenCalledWith({
            success: false,
            message: 'Preferred study hour must be between 5 and 22.'
        });

        const invalidQuietRes = createMockRes();
        await notificationController.updatePreferences(
            { user: { id: 'user-1' }, body: { quietHours: { startHour: -1 } } },
            invalidQuietRes,
            next
        );
        expect(invalidQuietRes.status).toHaveBeenCalledWith(400);
        expect(invalidQuietRes.json).toHaveBeenCalledWith({
            success: false,
            message: 'Quiet hours must be between 0 and 23.'
        });
    });

    test('POST /tokens/sync trims padded token/timezone and rejects spaces-only token', async () => {
        Token.findOneAndUpdate.mockResolvedValue({ fcmToken: 'token_abc_123' });

        const req = {
            user: { id: 'user-1' },
            body: {
                fcmToken: '  token_abc_123  ',
                timezone: '  Asia/Kolkata  ',
                platform: 'android'
            }
        };
        const res = createMockRes();
        const next = jest.fn();

        await notificationController.syncToken(req, res, next);

        expect(Token.findOneAndUpdate).toHaveBeenCalledWith(
            { fcmToken: 'token_abc_123' },
            expect.objectContaining({
                user: 'user-1',
                fcmToken: 'token_abc_123',
                timezone: 'Asia/Kolkata',
                platform: 'android',
                isActive: true
            }),
            { upsert: true, new: true }
        );
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ success: true });

        const emptyRes = createMockRes();
        await notificationController.syncToken(
            { user: { id: 'user-1' }, body: { fcmToken: '   ' } },
            emptyRes,
            next
        );
        expect(emptyRes.status).toHaveBeenCalledWith(400);
        expect(emptyRes.json).toHaveBeenCalledWith({
            success: false,
            message: 'Device push token is required.'
        });
    });

    test('POST /api/v1/auth/logout deletes only the supplied device fcmToken', async () => {
        User.findByIdAndUpdate.mockResolvedValue({ _id: 'user-1' });
        Token.deleteOne.mockResolvedValue({ deletedCount: 1 });

        const req = {
            user: { _id: 'user-1', id: 'user-1' },
            body: { fcmToken: '  phone_token  ' }
        };
        const res = createMockRes();
        const next = jest.fn();

        await authController.logout(req, res, next);

        expect(Token.deleteOne).toHaveBeenCalledWith({
            user: 'user-1',
            fcmToken: 'phone_token'
        });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    test('POST /:logId/opened records openedAt, resets engagement backoff, and rejects invalid logId', async () => {
        const validLogId = new mongoose.Types.ObjectId().toString();
        NotificationLog.findOneAndUpdate.mockResolvedValue({ _id: validLogId, openedAt: new Date() });
        User.findByIdAndUpdate.mockResolvedValue({ _id: 'user-1' });

        const req = { user: { id: 'user-1' }, params: { logId: validLogId } };
        const res = createMockRes();
        const next = jest.fn();

        await notificationController.markOpened(req, res, next);

        expect(NotificationLog.findOneAndUpdate).toHaveBeenCalledWith(
            { _id: validLogId, userId: 'user-1' },
            { $set: { openedAt: expect.any(Date) } },
            { new: true }
        );
        expect(User.findByIdAndUpdate).toHaveBeenCalledWith('user-1', {
            $set: {
                'settings.notificationEngagement.consecutiveUnopenedAutomated': 0,
                'settings.notificationEngagement.inBackoffMode': false,
                'settings.notificationEngagement.lastOpenedAt': expect.any(Date)
            }
        });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ success: true });

        const invalidRes = createMockRes();
        await notificationController.markOpened(
            { user: { id: 'user-1' }, params: { logId: 'not-a-valid-id' } },
            invalidRes,
            next
        );
        expect(invalidRes.status).toHaveBeenCalledWith(400);
        expect(invalidRes.json).toHaveBeenCalledWith({
            success: false,
            message: 'Invalid notification identifier.'
        });
    });

    test('POST /test-push allows admin with delivery counts and blocks non-admin in production', async () => {
        NotificationService.sendEventNotification.mockResolvedValue({
            success: true,
            sent: 2,
            failed: 0,
            invalidPruned: 0
        });

        process.env.NODE_ENV = 'production';
        const adminReq = {
            user: { id: 'admin-1', role: 'admin' },
            body: { title: '  Hello  ', body: '  World  ', screen: '  /(auth)/revision  ' }
        };
        const adminRes = createMockRes();
        const next = jest.fn();

        await notificationController.sendTestPush(adminReq, adminRes, next);

        expect(NotificationService.sendEventNotification).toHaveBeenCalledWith(
            'admin-1',
            'test_push',
            'Hello',
            'World',
            null,
            { screen: '/(auth)/revision', bypassCooldown: true }
        );
        expect(adminRes.status).toHaveBeenCalledWith(200);
        expect(adminRes.json).toHaveBeenCalledWith({
            success: true,
            delivery: { sent: 2, failed: 0, invalidPruned: 0 }
        });

        const studentReq = { user: { id: 'student-1', role: 'student' }, body: {} };
        const studentRes = createMockRes();

        await notificationController.sendTestPush(studentReq, studentRes, next);

        expect(studentRes.status).toHaveBeenCalledWith(403);
        expect(studentRes.json).toHaveBeenCalledWith({
            success: false,
            message: 'You are not authorized to send test notifications.'
        });
    });
});
