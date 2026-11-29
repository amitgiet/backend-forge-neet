jest.mock('../../src/models/UserQuestion');
jest.mock('../../src/models/ImportedQuestion');
jest.mock('../../src/models/UserLine');
jest.mock('../../src/models/NCERTLine');
jest.mock('../../src/models/Chapter');
jest.mock('../../src/models/User');
jest.mock('../../src/models/NotificationLog');
jest.mock('../../src/models/DailyChallenge');
jest.mock('../../services/notificationService');
jest.mock('../../src/services/geminiService');

const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const UserQuestion = require('../../src/models/UserQuestion');
const ImportedQuestion = require('../../src/models/ImportedQuestion');
const UserLine = require('../../src/models/UserLine');
const NCERTLine = require('../../src/models/NCERTLine');
const Chapter = require('../../src/models/Chapter');
const User = require('../../src/models/User');
const NotificationLog = require('../../src/models/NotificationLog');
const NotificationService = require('../../services/notificationService');
const GeminiService = require('../../src/services/geminiService');
const NeuronzService = require('../../src/services/neuronzService');
const neuronzController = require('../../src/controllers/neuronzController');
const neuronzRoutes = require('../../src/routes/neuronzRoutes');
const CronService = require('../../src/services/cronService');

describe('NeuronZ FSRS Spaced Repetition Engine & Batch Integration', () => {
    let req;
    let res;
    let next;

    beforeEach(() => {
        req = {
            user: { _id: 'u123', id: 'u123' },
            body: {},
            params: {},
            query: {}
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn().mockReturnThis()
        };
        next = jest.fn();
        jest.clearAllMocks();
    });

    describe('reviewBatch Atomic Execution (< 120ms)', () => {
        test('processes 20 items in a single bulkWrite with < 120ms execution time', async () => {
            const reviews = Array.from({ length: 20 }, (_, i) => ({
                questionId: `q_${i}`,
                wasCorrect: i % 2 === 0,
                timeSpentSeconds: 12
            }));
            req.body = { reviews };

            // Mock existing docs
            const mockExisting = reviews.map((r, i) => ({
                questionId: r.questionId,
                level: (i % 6) + 1,
                streak: 2,
                lapses: 0
            }));

            UserQuestion.find.mockReturnValue({
                lean: jest.fn().mockResolvedValue(mockExisting)
            });
            UserQuestion.bulkWrite.mockResolvedValue({ ok: 1, modifiedCount: 20 });
            User.findById.mockResolvedValue(null);

            const startTime = Date.now();
            await neuronzController.reviewBatch(req, res, next);
            const duration = Date.now() - startTime;

            expect(UserQuestion.find).toHaveBeenCalledTimes(1);
            expect(UserQuestion.bulkWrite).toHaveBeenCalledTimes(1);
            expect(duration).toBeLessThan(120);

            const bulkOps = UserQuestion.bulkWrite.mock.calls[0][0];
            expect(bulkOps).toHaveLength(20);

            // Check correct item updates: i=0 is correct, level was 1 -> newLevel 2, streak 3
            const correctOp = bulkOps[0].updateOne;
            expect(correctOp.update.$set.level).toBe(2);
            expect(correctOp.update.$set.streak).toBe(3);
            expect(correctOp.update.$set.lapses).toBe(0);
            expect(correctOp.update.$inc.correctAttempts).toBe(1);

            // Check incorrect item updates: i=1 is incorrect, level was 2 -> newLevel 1, lapses 1, streak 0
            const incorrectOp = bulkOps[1].updateOne;
            expect(incorrectOp.update.$set.level).toBe(1);
            expect(incorrectOp.update.$set.streak).toBe(0);
            expect(incorrectOp.update.$set.lapses).toBe(1);
            expect(incorrectOp.update.$inc.correctAttempts).toBe(0);

            // 4-hour re-test verification for incorrect item
            const scheduledRevision = new Date(incorrectOp.update.$set.nextRevision).getTime();
            const fourHoursFromNow = Date.now() + 4 * 3600000;
            expect(scheduledRevision).toBeGreaterThanOrEqual(fourHoursFromNow - 2000);
            expect(scheduledRevision).toBeLessThanOrEqual(fourHoursFromNow + 2000);

            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                success: true,
                processedCount: 20
            }));
        });

        test('accepts answers array as fallback payload', async () => {
            req.body = {
                answers: [
                    { questionId: 'q_fallback_1', wasCorrect: true, timeSpent: 5 }
                ]
            };

            UserQuestion.find.mockReturnValue({
                lean: jest.fn().mockResolvedValue([])
            });
            UserQuestion.bulkWrite.mockResolvedValue({ ok: 1 });
            User.findById.mockResolvedValue(null);

            await neuronzController.reviewBatch(req, res, next);

            expect(UserQuestion.bulkWrite).toHaveBeenCalledTimes(1);
            expect(res.status).toHaveBeenCalledWith(200);
        });

        test('returns 400 error when reviews array is empty or missing', async () => {
            req.body = { reviews: [] };
            await neuronzController.reviewBatch(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
        });
    });

    describe('assembleDaily20Blitz Deck Composition', () => {
        test('assembles 10 urgent decaying + 6 reinforcement + 4 mastered items', async () => {
            const urgentMocks = Array.from({ length: 10 }, (_, i) => ({
                _id: `u_${i}`,
                questionId: `q_urgent_${i}`,
                level: 2,
                nextRevision: new Date(Date.now() - 3600000)
            }));
            const reinforceMocks = Array.from({ length: 6 }, (_, i) => ({
                _id: `r_${i}`,
                questionId: `q_reinforce_${i}`,
                level: 3,
                nextRevision: new Date(Date.now() + 24 * 3600000)
            }));
            const masteredMocks = Array.from({ length: 4 }, (_, i) => ({
                _id: `m_${i}`,
                questionId: `q_mastered_${i}`,
                level: 7,
                isMastered: true
            }));

            // Mock find chain
            UserQuestion.find
                .mockReturnValueOnce({
                    sort: jest.fn().mockReturnValue({
                        limit: jest.fn().mockReturnValue({
                            populate: jest.fn().mockReturnValue({
                                lean: jest.fn().mockResolvedValue(urgentMocks)
                            })
                        })
                    })
                })
                .mockReturnValueOnce({
                    limit: jest.fn().mockReturnValue({
                        populate: jest.fn().mockReturnValue({
                            lean: jest.fn().mockResolvedValue(reinforceMocks)
                        })
                    })
                })
                .mockReturnValueOnce({
                    sort: jest.fn().mockReturnValue({
                        limit: jest.fn().mockReturnValue({
                            populate: jest.fn().mockReturnValue({
                                lean: jest.fn().mockResolvedValue(masteredMocks)
                            })
                        })
                    })
                });

            const blitz = await NeuronzService.assembleDaily20Blitz('u123');

            expect(blitz.totalQuestions).toBe(20);
            expect(blitz.deck).toHaveLength(20);
            expect(blitz.deck.slice(0, 10)).toEqual(urgentMocks);
            expect(blitz.deck.slice(10, 16)).toEqual(reinforceMocks);
            expect(blitz.deck.slice(16, 20)).toEqual(masteredMocks);
        });
    });

    describe('getDashboardStats Structure', () => {
        test('returns levels 1 to 7 with correct labels, due counts, and totalTracked', async () => {
            const docs = [
                { level: 1, nextRevision: new Date(Date.now() - 10000), totalAttempts: 1 },
                { level: 2, nextRevision: new Date(Date.now() + 100000000), totalAttempts: 2 },
                { level: 7, nextRevision: new Date(Date.now() - 5000), isMastered: true, totalAttempts: 7 }
            ];

            UserQuestion.find.mockReturnValue({
                lean: jest.fn().mockResolvedValue(docs)
            });

            const stats = await NeuronzService.getDashboardStats('u123');

            expect(stats.levels).toHaveLength(7);
            expect(stats.totalTracked).toBe(3);
            expect(stats.masteredCount).toBe(1);
            expect(stats.totalDue).toBe(2); // L1 and L7 are due
            expect(stats.levels[0].intervalLabel).toBe('After 24 hrs');
            expect(stats.levels[6].intervalLabel).toBe('After 30 days');
        });
    });

    describe('Morning Push Notification Cron Non-Spam Logic', () => {
        test('skips reminder when user has dueCount === 0', async () => {
            NotificationLog.findOne.mockResolvedValue(null);
            UserQuestion.countDocuments.mockResolvedValue(0);
            const enqueueSpy = jest.spyOn(CronService, 'enqueueNotification').mockResolvedValue(true);

            const user = { _id: 'u_zero_due', settings: { notifications: { neuronzRevision: true, studyReminders: true } } };
            const sent = await CronService.evaluateAndEnqueueHabit(
                user,
                'neuronz_review_reminder',
                '2026-11-08',
                'Asia/Kolkata',
                require('moment-timezone')('2026-11-08T08:05:00+05:30'),
                'en',
                'batch_test'
            );

            expect(sent).toBe(false);
            expect(enqueueSpy).not.toHaveBeenCalled();
            enqueueSpy.mockRestore();
        });

        test('enqueues targeted reminder when user has dueCount > 0 and no duplicate morning cron exists', async () => {
            NotificationLog.findOne.mockResolvedValue(null);
            UserQuestion.countDocuments.mockResolvedValue(15);
            const UserActivityLog = require('../../src/models/UserActivityLog');
            jest.spyOn(UserActivityLog, 'countDocuments').mockResolvedValue(0);
            const enqueueSpy = jest.spyOn(CronService, 'enqueueNotification').mockResolvedValue(true);

            const user = { _id: 'u_with_due', settings: { notifications: { neuronzRevision: true, studyReminders: true } } };
            const sent = await CronService.evaluateAndEnqueueHabit(
                user,
                'neuronz_review_reminder',
                '2026-11-08',
                'Asia/Kolkata',
                require('moment-timezone')('2026-11-08T08:05:00+05:30'),
                'en',
                'batch_test'
            );

            expect(sent).toBe(true);
            expect(enqueueSpy).toHaveBeenCalledWith(
                'u_with_due',
                'neuronz_review_reminder',
                expect.any(String),
                expect.stringContaining('15'),
                expect.objectContaining({
                    date: '2026-11-08',
                    timezone: 'Asia/Kolkata',
                    dueCount: 15,
                    batchId: 'batch_test'
                })
            );
            expect(CronService.initNeuronzMorningReminder).toBeUndefined();
            expect(CronService.sendMorningDecayAlerts).toBeUndefined();
            enqueueSpy.mockRestore();
        });
    });

    describe('NeuronZ Topic/Chapter Tracking & Micro-Quiz Endpoints (Story 5)', () => {
        let app;
        let authHeader;
        const originalJwtSecret = process.env.JWT_SECRET;

        beforeEach(() => {
            process.env.JWT_SECRET = 'test_neuronz_jwt_secret';
            const token = jwt.sign({ id: '507f1f77bcf86cd799439011', tokenVersion: 0 }, process.env.JWT_SECRET);
            authHeader = `Bearer ${token}`;

            User.findById.mockImplementation((id) => {
                if (String(id) === '507f1f77bcf86cd799439011') {
                    const userDoc = {
                        _id: '507f1f77bcf86cd799439011',
                        isActive: true,
                        tokenVersion: 0,
                        analytics: {
                            totalQuestionsAttempted: 0,
                            totalQuestionsCorrect: 0,
                            overallAccuracy: 0,
                        },
                        updateStreak: jest.fn(),
                        calculateOverallAccuracy: jest.fn(() => 75),
                        save: jest.fn().mockResolvedValue(true),
                    };
                    userDoc.select = jest.fn().mockReturnValue({
                        lean: jest.fn().mockResolvedValue(userDoc),
                    });
                    return userDoc;
                }
                return Promise.resolve(null);
            });

            app = express();
            app.use(express.json());
            app.use(cookieParser());
            app.use('/api/v1/neuronz', neuronzRoutes);
        });

        afterAll(() => {
            if (originalJwtSecret === undefined) {
                delete process.env.JWT_SECRET;
            } else {
                process.env.JWT_SECRET = originalJwtSecret;
            }
        });

        test('rejects unauthenticated requests across new NeuronZ routes with 401', async () => {
            const availRes = await request(app)
                .get('/api/v1/neuronz/topics/availability')
                .query({ subject: 'physics', topic: 'Thermodynamics' });
            expect(availRes.status).toBe(401);

            const trackTopicRes = await request(app)
                .post('/api/v1/neuronz/track-topic')
                .send({ subject: 'physics', topic: 'Thermodynamics' });
            expect(trackTopicRes.status).toBe(401);

            const trackChapterRes = await request(app)
                .post('/api/v1/neuronz/track-chapter')
                .send({ chapterId: 'phy-11-ch12' });
            expect(trackChapterRes.status).toBe(401);

            const quizRes = await request(app)
                .get('/api/v1/neuronz/quizzes/phy-11-1-1');
            expect(quizRes.status).toBe(401);

            const sessionRes = await request(app)
                .post('/api/v1/neuronz/session')
                .send({ lineId: 'phy-11-1-1', correctAnswers: 3, totalQuizzes: 4 });
            expect(sessionRes.status).toBe(401);
        });

        test('GET /topics/availability rejects whitespace-only topic with 400', async () => {
            const res = await request(app)
                .get('/api/v1/neuronz/topics/availability')
                .set('Authorization', authHeader)
                .query({ subject: 'physics', topic: '   ' });

            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
        });

        test('GET /topics/availability trims topic and returns available true/false with mappedLineCount', async () => {
            NCERTLine.countDocuments.mockResolvedValueOnce(2);
            ImportedQuestion.countDocuments.mockResolvedValueOnce(3);

            const availRes = await request(app)
                .get('/api/v1/neuronz/topics/availability')
                .set('Authorization', authHeader)
                .query({ subject: 'Physics', topic: '  Thermodynamics  ' });

            expect(availRes.status).toBe(200);
            expect(availRes.body).toEqual({
                success: true,
                data: { available: true, mappedLineCount: 5 },
            });

            NCERTLine.countDocuments.mockResolvedValueOnce(0);
            ImportedQuestion.countDocuments.mockResolvedValueOnce(0);

            const unavailRes = await request(app)
                .get('/api/v1/neuronz/topics/availability')
                .set('Authorization', authHeader)
                .query({ subject: 'Physics', topic: 'Unknown Topic' });

            expect(unavailRes.status).toBe(200);
            expect(unavailRes.body).toEqual({
                success: true,
                data: { available: false, mappedLineCount: 0 },
            });
        });

        test('POST /track-topic validates blank topic, returns 404 when unmapped, and enrolls Level 1 items when mapped', async () => {
            const blankRes = await request(app)
                .post('/api/v1/neuronz/track-topic')
                .set('Authorization', authHeader)
                .send({ subject: 'chemistry', topic: '   ' });

            expect(blankRes.status).toBe(400);
            expect(blankRes.body.message).toBe('Please select subject and topic');

            NCERTLine.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
            });
            ImportedQuestion.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
            });

            const unmappedRes = await request(app)
                .post('/api/v1/neuronz/track-topic')
                .set('Authorization', authHeader)
                .send({ subject: 'chemistry', topic: 'Unmapped Topic' });

            expect(unmappedRes.status).toBe(404);
            expect(unmappedRes.body.message).toBe('No mapped NCERT lines/questions yet for this topic.');

            NCERTLine.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({
                    lean: jest.fn().mockResolvedValue([{ _id: 'lineObj1', lineId: 'bio-11-1-1' }]),
                }),
            });
            ImportedQuestion.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({
                    lean: jest.fn().mockResolvedValue([
                        { questionId: 'q_cell_1', subject: 'biology', chapterId: 'bio-11-ch08', topic: 'Cell Biology', subTopic: 'Cell Theory' },
                    ]),
                }),
            });
            UserLine.bulkWrite.mockResolvedValueOnce({ upsertedCount: 1 });
            UserQuestion.bulkWrite.mockResolvedValueOnce({ upsertedCount: 1 });

            const trackedRes = await request(app)
                .post('/api/v1/neuronz/track-topic')
                .set('Authorization', authHeader)
                .send({ subject: 'Biology', topic: '  Cell Biology  ' });

            expect(trackedRes.status).toBe(200);
            expect(trackedRes.body).toEqual({
                success: true,
                data: { trackedCount: 2, lineCount: 1, questionCount: 1 },
            });
            expect(UserLine.bulkWrite).toHaveBeenCalledTimes(1);
            expect(UserQuestion.bulkWrite).toHaveBeenCalledTimes(1);
            const lineOp = UserLine.bulkWrite.mock.calls[0][0][0].updateOne;
            expect(lineOp.update.$setOnInsert.level).toBe(1);
            const questionOp = UserQuestion.bulkWrite.mock.calls[0][0][0].updateOne;
            expect(questionOp.update.$setOnInsert.level).toBe(1);
        });

        test('POST /track-chapter resolves canonical chapterId or ObjectId, rejects unmapped, and enrolls Level 1 items', async () => {
            const blankRes = await request(app)
                .post('/api/v1/neuronz/track-chapter')
                .set('Authorization', authHeader)
                .send({ chapterId: '  ' });
            expect(blankRes.status).toBe(400);

            Chapter.findOne.mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) });
            const missingRes = await request(app)
                .post('/api/v1/neuronz/track-chapter')
                .set('Authorization', authHeader)
                .send({ chapterId: 'nonexistent-ch' });
            expect(missingRes.status).toBe(404);

            Chapter.findOne.mockReturnValueOnce({
                lean: jest.fn().mockResolvedValue({
                    _id: '507f1f77bcf86cd799439022',
                    chapterId: 'bio-11-ch01',
                    subject: 'biology',
                    ncert: { class: 11, chapterNumber: 1 },
                }),
            });
            NCERTLine.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({
                    lean: jest.fn().mockResolvedValue([{ _id: 'l1', lineId: 'bio-11-1-1' }]),
                }),
            });
            ImportedQuestion.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({
                    lean: jest.fn().mockResolvedValue([{ questionId: 'q_bio_1', subject: 'biology', chapterId: 'bio-11-ch01' }]),
                }),
            });
            UserLine.bulkWrite.mockResolvedValueOnce({ upsertedCount: 1 });
            UserQuestion.bulkWrite.mockResolvedValueOnce({ upsertedCount: 1 });

            const okRes = await request(app)
                .post('/api/v1/neuronz/track-chapter')
                .set('Authorization', authHeader)
                .send({ chapterId: 'bio-11-ch01' });

            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual({
                success: true,
                data: { trackedCount: 2, lineCount: 1, questionCount: 1 },
            });

            Chapter.findOne.mockReturnValueOnce({
                lean: jest.fn().mockResolvedValue({
                    _id: '507f1f77bcf86cd799439022',
                    chapterId: 'bio-11-ch01',
                    subject: 'biology',
                    ncert: { class: 11, chapterNumber: 1 },
                }),
            });
            NCERTLine.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({
                    lean: jest.fn().mockResolvedValue([{ _id: 'l1', lineId: 'bio-11-1-1' }]),
                }),
            });
            ImportedQuestion.find.mockReturnValueOnce({
                select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
            });
            UserLine.bulkWrite.mockResolvedValueOnce({ upsertedCount: 1 });

            const objectIdRes = await request(app)
                .post('/api/v1/neuronz/track-chapter')
                .set('Authorization', authHeader)
                .send({ chapterId: '507f1f77bcf86cd799439022' });

            expect(objectIdRes.status).toBe(200);
            expect(objectIdRes.body.data.trackedCount).toBe(1);
        });

        test('GET /quizzes/:lineId returns 404 when missing, cached quizzes, and structured fallback when Gemini fails', async () => {
            NCERTLine.findOne.mockResolvedValueOnce(null);
            const missingRes = await request(app)
                .get('/api/v1/neuronz/quizzes/missing-line')
                .set('Authorization', authHeader);
            expect(missingRes.status).toBe(404);

            NCERTLine.findOne.mockResolvedValueOnce({
                _id: '507f1f77bcf86cd799439033',
                lineId: 'bio-11-1-1',
                ncertText: 'Mitochondria are the powerhouses of the cell.',
                generatedQuizzes: [
                    {
                        question: 'What is the powerhouse of the cell?',
                        options: ['Mitochondria', 'Ribosome', 'Golgi', 'Lysosome'],
                        correctAnswer: 0,
                        explanation: 'ATP synthesis occurs in mitochondria.',
                    },
                ],
            });

            const cachedRes = await request(app)
                .get('/api/v1/neuronz/quizzes/507f1f77bcf86cd799439033')
                .set('Authorization', authHeader);

            expect(cachedRes.status).toBe(200);
            expect(Array.isArray(cachedRes.body.data)).toBe(true);
            expect(cachedRes.body.data).toHaveLength(1);
            expect(cachedRes.body.data[0].question).toBe('What is the powerhouse of the cell?');

            GeminiService.mockImplementationOnce(() => {
                throw new Error('GEMINI_API_KEY missing');
            });
            const saveMock = jest.fn().mockResolvedValue(true);
            NCERTLine.findOne.mockResolvedValueOnce({
                _id: '507f1f77bcf86cd799439034',
                lineId: 'phy-11-1-1',
                subject: 'physics',
                class: 11,
                chapter: 12,
                conceptTags: ['Thermodynamics'],
                ncertText: 'First law of thermodynamics states conservation of energy.',
                generatedQuizzes: [],
                save: saveMock,
            });

            const fallbackRes = await request(app)
                .get('/api/v1/neuronz/quizzes/phy-11-1-1')
                .set('Authorization', authHeader);

            expect(fallbackRes.status).toBe(200);
            expect(Array.isArray(fallbackRes.body.data)).toBe(true);
            expect(fallbackRes.body.data.length).toBeGreaterThanOrEqual(2);
            expect(fallbackRes.body.data[0]).toEqual(
                expect.objectContaining({
                    question: expect.any(String),
                    options: expect.any(Array),
                    correctAnswer: expect.any(Number),
                    explanation: expect.any(String),
                })
            );
            expect(saveMock).toHaveBeenCalledTimes(1);
        });

        test('POST /session updates UserLine + UserQuestion and preserves array and challengeService compatibility', async () => {
            const badRes = await request(app)
                .post('/api/v1/neuronz/session')
                .set('Authorization', authHeader)
                .send({ lineId: '   ', correctAnswers: 2, totalQuizzes: 4 });
            expect(badRes.status).toBe(400);

            UserLine.createOrUpdate.mockResolvedValue({
                lineId: 'line_abc',
                level: 2,
                nextRevision: new Date(Date.now() + 72 * 3600000),
            });
            UserQuestion.bulkWrite.mockResolvedValue({ upsertedCount: 1 });

            const sessionRes = await request(app)
                .post('/api/v1/neuronz/session')
                .set('Authorization', authHeader)
                .send({
                    lineId: 'line_abc',
                    correctAnswers: 3,
                    totalQuizzes: 4,
                    timeSpent: 45,
                    review: [{ question: 'Q1', options: ['A', 'B', 'C', 'D'], selectedAnswer: 0, correctAnswer: 0 }],
                });

            expect(sessionRes.status).toBe(200);
            expect(sessionRes.body.success).toBe(true);
            expect(sessionRes.body.data.level).toBe(2);
            expect(UserLine.createOrUpdate).toHaveBeenCalledWith(
                expect.anything(),
                'line_abc',
                3,
                4,
                45
            );
            expect(UserQuestion.bulkWrite).toHaveBeenCalledTimes(1);

            jest.clearAllMocks();
            UserLine.createOrUpdate.mockResolvedValue({ level: 2, nextRevision: new Date() });
            UserQuestion.bulkWrite.mockResolvedValue({ upsertedCount: 2 });
            User.findById.mockResolvedValue(null);

            const arrayResult = await NeuronzService.processLineSession('u123', ['line_1', 'line_2'], {
                correctAnswers: 4,
                totalQuizzes: 4,
                timeSpent: 30,
            });
            expect(arrayResult.processedCount).toBe(2);
            expect(UserLine.createOrUpdate).toHaveBeenCalledTimes(2);

            jest.clearAllMocks();
            UserLine.createOrUpdate.mockResolvedValue({ level: 2, nextRevision: new Date() });
            UserQuestion.bulkWrite.mockResolvedValue({ upsertedCount: 1 });
            User.findById.mockResolvedValue(null);

            const positionalResult = await NeuronzService.processLineSession('u123', 'line_challenge_1', 3, 4, 25);
            expect(positionalResult.processedCount).toBe(1);
            expect(UserLine.createOrUpdate).toHaveBeenCalledWith('u123', 'line_challenge_1', 3, 4, 25);
        });
    });
});
