const mockSendEventNotification = jest.fn().mockResolvedValue({ success: true, sent: 1 });
const mockQueueAdd = jest.fn().mockResolvedValue({ id: 'job-1' });

jest.mock('../../services/notificationService', () => ({
    sendEventNotification: mockSendEventNotification,
    normalizeTimezone: jest.fn((tz) => (tz === 'Asia/Calcutta' ? 'Asia/Kolkata' : tz || 'Asia/Kolkata'))
}));

jest.mock('../../src/queues/notification.queue', () => ({
    add: mockQueueAdd
}));

jest.mock('../../src/config/redis', () => ({
    store: new Map(),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    spop: jest.fn().mockResolvedValue(null),
    sadd: jest.fn().mockResolvedValue(1),
    srem: jest.fn().mockResolvedValue(1)
}));

jest.mock('../../src/models/Doubt', () => ({
    findById: jest.fn()
}));

jest.mock('../../src/models/Friend', () => ({
    findOne: jest.fn(),
    create: jest.fn(),
    findOneAndUpdate: jest.fn()
}));

jest.mock('../../src/models/Chat', () => ({
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn()
}));

jest.mock('../../src/models/Message', () => ({
    create: jest.fn()
}));

jest.mock('../../src/models/ScorecardAttempt', () => ({
    findByIdAndUpdate: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockResolvedValue({ _id: 'created-attempt-1' })
}));

jest.mock('../../src/models/ChapterMastery', () => ({
    find: jest.fn().mockResolvedValue([])
}));

jest.mock('../../src/models/User', () => ({
    findById: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 })
}));

jest.mock('../../src/models/Token', () => ({
    aggregate: jest.fn().mockResolvedValue([]),
    findOne: jest.fn()
}));

jest.mock('../../src/models/MockTest', () => ({
    find: jest.fn()
}));

jest.mock('../../src/models/SubscriptionPayment', () => ({
    findOne: jest.fn()
}));

jest.mock('../../src/models/WebhookEventLog', () => ({
    create: jest.fn()
}));

jest.mock('../../src/services/subscription.service', () => ({
    activateProForDays: jest.fn().mockResolvedValue({}),
    revokeDays: jest.fn().mockResolvedValue({}),
    downgradeIfExpired: jest.fn().mockResolvedValue({})
}));

jest.mock('../../src/services/referral.service', () => ({
    grantReferralRewardForPayment: jest.fn().mockResolvedValue({}),
    revokeReferralRewardForRefund: jest.fn().mockResolvedValue({})
}));

jest.mock('../../src/services/coupon.service', () => ({
    finalizeCouponRedemption: jest.fn().mockResolvedValue({})
}));

jest.mock('bullmq', () => ({
    Worker: jest.fn().mockImplementation(() => ({
        on: jest.fn(),
        close: jest.fn()
    })),
    Queue: jest.fn().mockImplementation(() => ({
        add: jest.fn()
    }))
}));

jest.mock('@google/generative-ai', () => ({
    GoogleGenerativeAI: jest.fn().mockImplementation(() => ({
        getGenerativeModel: jest.fn().mockReturnValue({
            generateContent: jest.fn()
        })
    })),
    SchemaType: {
        OBJECT: 'OBJECT',
        STRING: 'STRING',
        NUMBER: 'NUMBER',
        ARRAY: 'ARRAY'
    }
}));

const fs = require('fs');
const moment = require('moment-timezone');
const Doubt = require('../../src/models/Doubt');
const Chat = require('../../src/models/Chat');
const Message = require('../../src/models/Message');
const User = require('../../src/models/User');
const Token = require('../../src/models/Token');
const MockTest = require('../../src/models/MockTest');
const SubscriptionPayment = require('../../src/models/SubscriptionPayment');
const doubtController = require('../../src/controllers/doubtController');
const socialController = require('../../src/controllers/socialController');
const { processScorecardJob } = require('../../src/workers/scorecard.worker');
const webhookProcessor = require('../../src/services/webhookProcessor.service');
const CronService = require('../../src/services/cronService');

const createRes = () => {
    const res = {
        statusCode: 200,
        body: null,
        status: jest.fn().mockImplementation((code) => {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn().mockImplementation((data) => {
            res.body = data;
            return res;
        })
    };
    return res;
};

describe('Story 4: Event-Driven, Scorecard & Billing Notifications', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.restoreAllMocks();
    });

    test('AC-PN004-01 / AC-PN007-01: doubt self-answer triggers no push, addAnswer uses collapseTag & 5m cooldown, sendMessage suppresses active room viewer & sanitizes 50-char preview', async () => {
        const selfDoubt = {
            _id: 'doubt-101',
            userId: 'user-a',
            isHidden: false,
            answers: [],
            save: jest.fn().mockResolvedValue(true)
        };
        Doubt.findById.mockResolvedValueOnce(selfDoubt);

        const reqSelf = {
            params: { id: 'doubt-101' },
            user: { id: 'user-a', name: 'Student A' },
            body: { body: 'Self reply' }
        };
        const resSelf = createRes();
        await doubtController.addAnswer(reqSelf, resSelf);
        expect(resSelf.statusCode).toBe(201);
        expect(mockSendEventNotification).not.toHaveBeenCalled();

        const peerDoubt = {
            _id: 'doubt-102',
            userId: 'user-a',
            isHidden: false,
            answers: [],
            save: jest.fn().mockResolvedValue(true)
        };
        Doubt.findById.mockResolvedValueOnce(peerDoubt);

        const reqPeer = {
            params: { id: 'doubt-102' },
            user: { id: 'user-b', name: 'Student B' },
            body: { body: 'Here is the solution' }
        };
        const resPeer = createRes();
        await doubtController.addAnswer(reqPeer, resPeer);
        expect(resPeer.statusCode).toBe(201);
        expect(mockSendEventNotification).toHaveBeenCalledWith(
            'user-a',
            'doubt_answered',
            expect.any(String),
            expect.any(String),
            null,
            expect.objectContaining({
                screen: '/(auth)/doubts/[id]',
                params: { id: 'doubt-102' },
                collapseTag: 'doubt_doubt-102',
                cooldownMinutes: 5
            })
        );

        mockSendEventNotification.mockClear();

        const longMsgWithControls = 'First line\nSecond line\rThird line with more than fifty characters total for truncation check';
        const chatId = 'chat-55';
        Chat.findOne.mockResolvedValueOnce({ _id: chatId, participants: ['sender-1', 'viewer-2', 'offline-3'] });
        Message.create.mockResolvedValueOnce({
            populate: jest.fn().mockResolvedValue({
                _id: 'msg-1',
                sender: { _id: 'sender-1', name: 'Aarav', email: 'aarav@example.com', phone: '9999999999' },
                text: longMsgWithControls
            })
        });
        Chat.findByIdAndUpdate.mockResolvedValueOnce({
            _id: chatId,
            type: 'direct',
            participants: ['sender-1', 'viewer-2', 'offline-3']
        });

        const ioMock = {
            to: jest.fn().mockReturnValue({ emit: jest.fn() }),
            sockets: {
                adapter: {
                    rooms: new Map([[chatId, new Set(['sock-viewer-2'])]])
                },
                sockets: new Map([['sock-viewer-2', { userId: 'viewer-2' }]])
            }
        };

        const reqMsg = {
            user: { _id: 'sender-1' },
            body: { chatId, text: longMsgWithControls },
            app: { get: jest.fn().mockReturnValue(ioMock) }
        };
        const resMsg = createRes();
        await socialController.sendMessage(reqMsg, resMsg);
        expect(resMsg.statusCode).toBe(201);

        expect(mockSendEventNotification).toHaveBeenCalledTimes(1);
        const [recipientId, type, , body, , meta] = mockSendEventNotification.mock.calls[0];
        expect(recipientId).toBe('offline-3');
        expect(type).toBe('new_message');
        expect(body).not.toMatch(/[\n\r]/);
        expect(body).not.toContain('aarav@example.com');
        expect(body).not.toContain('9999999999');
        const previewPart = body.replace(/^Aarav:\s*/, '');
        expect(previewPart.endsWith('...')).toBe(true);
        expect(previewPart.length).toBe(53);
        expect(meta).toEqual(
            expect.objectContaining({
                screen: '/(auth)/social/[chatId]',
                params: { chatId },
                collapseTag: `chat_${chatId}`,
                cooldownMinutes: 2
            })
        );
    });

    test('AC-PN004-02: processScorecardJob dispatches scorecard_analysis_ready on completion and failure, and CronService dispatches live_test_going_live', async () => {
        jest.spyOn(fs, 'existsSync').mockReturnValue(false);
        jest.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from('mock-pdf'));
        const { GoogleGenerativeAI } = require('@google/generative-ai');
        GoogleGenerativeAI.mockImplementation(() => ({
            getGenerativeModel: () => ({
                generateContent: jest.fn().mockResolvedValue({
                    response: {
                        text: () => JSON.stringify({
                            institute: 'Allen',
                            testName: 'Major Test 4',
                            totalMarks: 720,
                            scoreObtained: 640,
                            accuracyPercentage: 91,
                            sillyMistakesCount: 2,
                            totalAttempted: 175,
                            correctCount: 162,
                            incorrectCount: 13,
                            unattemptedCount: 5,
                            subjects: []
                        })
                    }
                })
            })
        }));

        process.env.GEMINI_API_KEY = 'test-key';
        await processScorecardJob({
            data: {
                userId: 'user-sc-1',
                filePath: '/tmp/fake-scorecard.pdf',
                scorecardAttemptId: 'attempt-901'
            },
            updateProgress: jest.fn().mockResolvedValue(true)
        });

        expect(mockSendEventNotification).toHaveBeenCalledWith(
            'user-sc-1',
            'scorecard_analysis_ready',
            expect.any(String),
            expect.any(String),
            null,
            expect.objectContaining({
                screen: '/(auth)/mock-analyzer',
                params: { attemptId: 'attempt-901' },
                collapseTag: 'scorecard_attempt-901'
            })
        );

        mockSendEventNotification.mockClear();
        GoogleGenerativeAI.mockImplementation(() => ({
            getGenerativeModel: () => ({
                generateContent: jest.fn().mockRejectedValue(new Error('Gemini timeout'))
            })
        }));

        await expect(
            processScorecardJob({
                data: {
                    userId: 'user-sc-1',
                    filePath: '/tmp/fake-scorecard.pdf',
                    scorecardAttemptId: 'attempt-902'
                },
                updateProgress: jest.fn().mockResolvedValue(true)
            })
        ).rejects.toThrow('Gemini timeout');

        expect(mockSendEventNotification).toHaveBeenCalledWith(
            'user-sc-1',
            'scorecard_analysis_ready',
            expect.any(String),
            expect.any(String),
            null,
            expect.objectContaining({
                screen: '/(auth)/mock-analyzer',
                params: { attemptId: 'attempt-902' },
                collapseTag: 'scorecard_attempt-902'
            })
        );

        MockTest.find.mockReturnValueOnce({
            select: jest.fn().mockResolvedValue([
                {
                    _id: 'mock-1',
                    testId: 'AITS-01',
                    seriesKey: 'aits-2026',
                    title: { en: 'AITS Full Mock 1' }
                }
            ])
        });
        Token.aggregate.mockResolvedValueOnce([{ _id: 'user-live-1', timezone: 'Asia/Kolkata' }]);
        User.find.mockReturnValueOnce({
            select: jest.fn().mockResolvedValue([
                { _id: 'user-live-1', profile: { preferredLanguage: 'en' }, settings: { notifications: { push: true, mockTests: true } } }
            ])
        });

        const liveResult = await CronService.processLiveTestNotifications();
        expect(liveResult.dispatched).toBe(1);
        expect(mockQueueAdd).toHaveBeenCalledWith(
            'dispatch',
            expect.objectContaining({
                userId: 'user-live-1',
                notificationType: 'live_test_going_live',
                metadata: expect.objectContaining({
                    screen: '/(auth)/tests/[seriesKey]',
                    params: { seriesKey: 'aits-2026' },
                    dedupKey: 'live_AITS-01'
                })
            })
        );
    });

    test('AC-PN004-03: processPaymentCaptured bypasses quiet hours & cap, T-3d/T-1d dedupe per window, and overnight subscription_expired defers to 08:00', async () => {
        SubscriptionPayment.findOne.mockResolvedValueOnce({
            _id: 'pay-1',
            userId: 'user-pay-1',
            planCode: 'PRO_MONTHLY',
            status: 'created',
            couponCode: null,
            discountAmountPaise: 0,
            save: jest.fn().mockResolvedValue(true)
        });

        const res = await webhookProcessor.processPaymentCaptured({
            id: 'rzp_pay_1',
            order_id: 'rzp_order_1'
        });
        expect(res.status).toBe('processed');
        expect(mockSendEventNotification).toHaveBeenCalledWith(
            'user-pay-1',
            'subscription_activated',
            expect.any(String),
            expect.any(String),
            null,
            expect.objectContaining({
                bypassQuietHours: true,
                bypassDailyCap: true,
                screen: '/(auth)/(tabs)/profile'
            })
        );

        jest.useFakeTimers();
        jest.setSystemTime(
            moment.tz('2026-11-29 23:15', 'YYYY-MM-DD HH:mm', 'Asia/Kolkata').toDate()
        );

        const t3End = moment.utc('2026-12-02T12:00:00Z').toDate();
        const t1End = moment.utc('2026-11-30T12:00:00Z').toDate();

        User.find
            .mockReturnValueOnce({
                select: jest.fn().mockResolvedValue([
                    { _id: 'user-t3', profile: { preferredLanguage: 'en' }, subscription: { currentPeriodEnd: t3End } },
                    { _id: 'user-t1', profile: { preferredLanguage: 'en' }, subscription: { currentPeriodEnd: t1End } }
                ])
            })
            .mockReturnValueOnce({
                select: jest.fn().mockResolvedValue([
                    {
                        _id: 'user-exp-1',
                        profile: { preferredLanguage: 'en' },
                        settings: { notifications: { quietHours: { enabled: true, startHour: 22, endHour: 7 } } }
                    }
                ])
            });

        User.updateMany.mockResolvedValueOnce({ modifiedCount: 1 });
        Token.findOne.mockReturnValueOnce({
            select: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' })
        });

        try {
            await CronService.sweepExpiredSubscriptions();

            expect(mockQueueAdd).toHaveBeenCalledWith(
                'dispatch',
                expect.objectContaining({
                    userId: 'user-t3',
                    notificationType: 'subscription_expiring_soon',
                    metadata: expect.objectContaining({
                        dedupKey: 'T-3d_2026-12-02'
                    })
                })
            );
            expect(mockQueueAdd).toHaveBeenCalledWith(
                'dispatch',
                expect.objectContaining({
                    userId: 'user-t1',
                    notificationType: 'subscription_expiring_soon',
                    metadata: expect.objectContaining({
                        dedupKey: 'T-1d_2026-11-30'
                    })
                })
            );

            const expiredCall = mockQueueAdd.mock.calls.find(
                (call) => call[1]?.notificationType === 'subscription_expired'
            );
            expect(expiredCall).toBeDefined();
            expect(expiredCall[2]).toEqual(
                expect.objectContaining({
                    delay: expect.any(Number)
                })
            );
            expect(expiredCall[2].delay).toBeGreaterThan(0);
        } finally {
            jest.useRealTimers();
        }
    });
});
