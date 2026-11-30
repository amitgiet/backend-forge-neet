const mockLean = (val) => ({ lean: jest.fn().mockResolvedValue(val) });

jest.mock('../../src/models/ImportedCurriculum', () => ({
    find: jest.fn(),
    findOne: jest.fn(),
}));
jest.mock('../../src/models/ImportedQuestion', () => ({
    find: jest.fn(),
    exists: jest.fn(),
}));
jest.mock('../../src/models/ImportedSubtopicAttempt', () => ({
    find: jest.fn(),
    create: jest.fn(),
    countDocuments: jest.fn(),
}));
jest.mock('../../src/models/Challenge', () => ({}));
jest.mock('../../src/models/ImportedCurriculumQuizRun', () => ({
    find: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../src/models/ToppersResourceLog', () => ({}));
jest.mock('../../src/models/ToppersResourceReaction', () => ({}));
jest.mock('../../src/models/UserQuestion', () => ({
    bulkEnroll: jest.fn().mockResolvedValue({ enrolled: 1 }),
}));
jest.mock('../../src/models/User', () => ({
    findById: jest.fn(),
}));
jest.mock('../../src/models/QbankSeenQuestion', () => ({
    find: jest.fn(),
    bulkWrite: jest.fn(),
}));
jest.mock('../../src/services/userActivityService', () => ({
    logActivity: jest.fn().mockResolvedValue({}),
}));

let ImportedCurriculum;
let ImportedQuestion;
let ImportedSubtopicAttempt;
let ImportedCurriculumQuizRun;
let QbankSeenQuestion;
let User;
let curriculumController;

const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
});

describe('curriculumController quick-start, facets, and ledger write path', () => {
    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        ImportedCurriculum = require('../../src/models/ImportedCurriculum');
        ImportedQuestion = require('../../src/models/ImportedQuestion');
        ImportedSubtopicAttempt = require('../../src/models/ImportedSubtopicAttempt');
        ImportedCurriculumQuizRun = require('../../src/models/ImportedCurriculumQuizRun');
        QbankSeenQuestion = require('../../src/models/QbankSeenQuestion');
        User = require('../../src/models/User');
        curriculumController = require('../../src/controllers/curriculumController');

        ImportedCurriculumQuizRun.updateMany.mockResolvedValue({});
        ImportedCurriculumQuizRun.find.mockReturnValue(mockLean([]));
        QbankSeenQuestion.find.mockReturnValue(mockLean([]));
        QbankSeenQuestion.bulkWrite.mockResolvedValue({ ok: 1 });
    });

    test('quickStartCurriculumRun enforces count caps and defaults and handles idempotent double click', async () => {
        const existingRun = {
            _id: 'run-existing',
            subject: 'physics',
            chapterId: 'ch1',
            topic: 'Quick Practice',
            subTopic: 'NEET 2024 PYQs',
            mode: 'test',
            uids: [101, 102],
            isQuickRun: true,
            quickMeta: { kind: 'pyq', filters: { pyqExam: 'NEET', pyqYear: 2024 } },
        };
        ImportedCurriculumQuizRun.findOne.mockResolvedValueOnce(existingRun);
        ImportedQuestion.find.mockReturnValue(
            mockLean([
                { questionId: '101', subject: 'physics', language: 'en', type: 'mcq', isActive: true },
                { questionId: '102', subject: 'physics', language: 'en', type: 'mcq', isActive: true },
            ])
        );

        const req = {
            user: { _id: 'user1' },
            body: {
                subject: 'physics',
                kind: 'pyq',
                count: 999,
                filters: { pyqExam: 'NEET', pyqYear: 2024 },
            },
        };
        const res = makeRes();
        await curriculumController.quickStartCurriculumRun(req, res);

        expect(res.status).toHaveBeenCalledWith(200);
        const body = res.json.mock.calls[0][0];
        expect(body.success).toBe(true);
        expect(body.data.resumed).toBe(true);
        expect(body.data.run.runId).toBe('run-existing');

        // Verify idempotent lookup capped count was not needed before query, check fresh creation caps count <= 50
        ImportedCurriculumQuizRun.findOne.mockResolvedValueOnce(null);
        ImportedCurriculum.find.mockReturnValue(
            mockLean([
                {
                    _id: 'ch1',
                    order: 1,
                    topics: [
                        {
                            topic: 'Kinematics',
                            sub_topics: [
                                {
                                    subTopic: '2024 NEET-Motion',
                                    uids: Array.from({ length: 60 }, (_, i) => 1000 + i),
                                },
                            ],
                        },
                    ],
                },
            ])
        );
        const pyqDocs = Array.from({ length: 60 }, (_, i) => ({
            questionId: String(1000 + i),
            subject: 'physics',
            isPYQ: true,
            pyqYear: 2024,
            pyqExam: 'NEET',
            type: 'mcq',
            language: 'en',
            isActive: true,
        }));
        ImportedQuestion.find
            .mockReturnValueOnce(mockLean(pyqDocs))
            .mockReturnValueOnce(mockLean(pyqDocs.slice(0, 50)));
        ImportedCurriculumQuizRun.create.mockImplementation(async (doc) => ({ _id: 'run-new', ...doc }));

        const res2 = makeRes();
        await curriculumController.quickStartCurriculumRun(req, res2);
        expect(res2.status).toHaveBeenCalledWith(200);
        const body2 = res2.json.mock.calls[0][0];
        expect(body2.data.resumed).toBe(false);
        expect(body2.data.run.uids).toHaveLength(50);
        expect(body2.data.run.quickMeta.count).toBe(50);
    });

    test('quickStartCurriculumRun returns 404 NO_MATCH when no questions match filters', async () => {
        ImportedCurriculumQuizRun.findOne.mockResolvedValueOnce(null);
        ImportedCurriculum.find.mockReturnValue(
            mockLean([
                {
                    _id: 'ch1',
                    topics: [{ topic: 'Optics', sub_topics: [{ subTopic: '2024 NEET-Ray', uids: [501] }] }],
                },
            ])
        );
        ImportedQuestion.find.mockReturnValue(
            mockLean([{ questionId: '501', isPYQ: true, pyqYear: 2024, pyqExam: 'NEET', type: 'mcq', language: 'en' }])
        );

        const req = {
            user: { _id: 'user1' },
            body: {
                subject: 'chemistry',
                kind: 'pyq',
                filters: { pyqExam: 'NEET', pyqYear: 2018 },
            },
        };
        const res = makeRes();
        await curriculumController.quickStartCurriculumRun(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        const body = res.json.mock.calls[0][0];
        expect(body.success).toBe(false);
        expect(body.code).toBe('NO_MATCH');
    });

    test('quickStartCurriculumRun Start over (any) does not delete ledger rows and returns exhausted when fresh has 0 new', async () => {
        ImportedCurriculumQuizRun.findOne.mockResolvedValueOnce(null);
        ImportedCurriculum.find.mockReturnValue(
            mockLean([
                {
                    _id: 'ch1',
                    topics: [{ topic: 'Thermodynamics', sub_topics: [{ subTopic: '2023 NEET-Heat', uids: [701, 702] }] }],
                },
            ])
        );
        const docs = [
            { questionId: '701', isPYQ: true, pyqYear: 2023, pyqExam: 'NEET', type: 'mcq', language: 'en' },
            { questionId: '702', isPYQ: true, pyqYear: 2023, pyqExam: 'NEET', type: 'mcq', language: 'en' },
        ];
        ImportedQuestion.find.mockReturnValue(mockLean(docs));
        QbankSeenQuestion.find.mockReturnValue(
            mockLean([
                { questionId: '701', timesSeen: 1, lastCorrect: true, lastSeenAt: new Date('2026-11-29T10:00:00Z') },
                { questionId: '702', timesSeen: 1, lastCorrect: true, lastSeenAt: new Date('2026-11-28T10:00:00Z') },
            ])
        );

        const freshRes = makeRes();
        await curriculumController.quickStartCurriculumRun(
            { user: { _id: 'user1' }, body: { subject: 'biology', kind: 'pyq', freshness: 'fresh', filters: { pyqYear: 2023 } } },
            freshRes
        );
        expect(freshRes.status).toHaveBeenCalledWith(200);
        const freshBody = freshRes.json.mock.calls[0][0];
        expect(freshBody.data.exhausted).toBe(true);
        expect(freshBody.data.run).toBeNull();

        ImportedCurriculumQuizRun.findOne.mockResolvedValueOnce(null);
        ImportedCurriculumQuizRun.create.mockImplementation(async (doc) => ({ _id: 'run-r2', ...doc }));
        const anyRes = makeRes();
        await curriculumController.quickStartCurriculumRun(
            { user: { _id: 'user1' }, body: { subject: 'biology', kind: 'pyq', freshness: 'any', filters: { pyqYear: 2023 } } },
            anyRes
        );
        expect(anyRes.status).toHaveBeenCalledWith(200);
        const anyBody = anyRes.json.mock.calls[0][0];
        expect(anyBody.data.run.uids).toEqual([702, 701]);
        expect(anyBody.data.round).toBe(2);
    });

    test('getPyqFacets returns per-user new counts and supports ?exam filtering', async () => {
        ImportedCurriculum.find.mockReturnValue(
            mockLean([
                {
                    _id: 'ch1',
                    topics: [
                        {
                            topic: 'Atoms',
                            sub_topics: [
                                { subTopic: '2024 NEET-Atoms', uids: [801, 802] },
                                { subTopic: '2015 AIPMT-Nuclei', uids: [803] },
                            ],
                        },
                    ],
                },
            ])
        );
        ImportedQuestion.find.mockReturnValue(
            mockLean([
                { questionId: '801', isPYQ: true, pyqYear: 2024, pyqExam: 'NEET', type: 'mcq', language: 'en' },
                { questionId: '802', isPYQ: true, pyqYear: 2024, pyqExam: 'NEET', type: 'mcq', language: 'en' },
                { questionId: '803', isPYQ: true, pyqYear: 2015, pyqExam: 'AIPMT', type: 'mcq', language: 'en' },
            ])
        );
        QbankSeenQuestion.find.mockReturnValue(
            mockLean([{ questionId: '801', timesSeen: 1, lastCorrect: true }])
        );

        const res = makeRes();
        await curriculumController.getPyqFacets(
            { params: { subject: 'chemistry' }, query: { exam: 'NEET' }, user: { _id: 'user1' } },
            res
        );

        expect(res.json).toHaveBeenCalled();
        const payload = res.json.mock.calls[0][0].data;
        expect(payload.exams).toEqual(
            expect.arrayContaining([
                { name: 'NEET', count: 2, new: 1, wrong: 0 },
                { name: 'AIPMT', count: 1, new: 1, wrong: 0 },
            ])
        );
        expect(payload.years).toEqual([{ year: 2024, count: 2, new: 1, wrong: 0 }]);
    });

    test('submitCurriculumRun writes only answered questions to QbankSeenQuestion ledger', async () => {
        const runDoc = {
            _id: 'run-sub-1',
            userId: 'user1',
            subject: 'physics',
            chapterId: 'ch1',
            topic: 'Kinematics',
            subTopic: 'Set 1',
            mode: 'test',
            uids: [1, 2, 3],
            answers: [-1, -1, -1],
            questionTimes: [0, 0, 0],
            elapsedSeconds: 30,
            totalQuestions: 3,
            status: 'in_progress',
            isQuickRun: false,
            save: jest.fn().mockResolvedValue(true),
        };
        ImportedCurriculumQuizRun.findOne.mockResolvedValueOnce(runDoc);
        ImportedQuestion.find.mockReturnValue(
            mockLean([
                { questionId: '1', subject: 'physics', correct_option: 'A', language: 'en', isActive: true },
                { questionId: '2', subject: 'physics', correct_option: 'B', language: 'en', isActive: true },
                { questionId: '3', subject: 'physics', correct_option: 'C', language: 'en', isActive: true },
            ])
        );
        ImportedSubtopicAttempt.create.mockResolvedValue({});
        ImportedSubtopicAttempt.countDocuments.mockResolvedValue(1);
        ImportedSubtopicAttempt.find.mockReturnValue(mockLean([]));
        ImportedCurriculum.findOne.mockReturnValue(mockLean(null));
        User.findById.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(null) }) });

        const res = makeRes();
        await curriculumController.submitCurriculumRun(
            {
                params: { runId: 'run-sub-1' },
                user: { _id: 'user1' },
                body: { answers: [0, 0, -1], questionTimes: [5, 8, 0], elapsedSeconds: 13 },
            },
            res
        );

        expect(res.status).toHaveBeenCalledWith(200);
        expect(QbankSeenQuestion.bulkWrite).toHaveBeenCalledTimes(1);
        const [ops, options] = QbankSeenQuestion.bulkWrite.mock.calls[0];
        expect(options).toEqual({ ordered: false });
        expect(ops).toHaveLength(2);
        expect(ops[0].updateOne.filter.questionId).toBe('1');
        expect(ops[0].updateOne.update.$inc).toEqual({ timesSeen: 1 });
        expect(ops[1].updateOne.filter.questionId).toBe('2');
        expect(ops[1].updateOne.update.$inc).toEqual({ timesSeen: 1, timesWrong: 1 });
    });

    test('getSubTopics preserves numeric difficulty_counts and adds difficulty_new with null mapped to medium', async () => {
        ImportedCurriculum.findOne.mockReturnValue(
            mockLean({
                _id: 'ch1',
                toppersEssentials: null,
                topics: [
                    {
                        topic: 'Kinematics',
                        sub_topics: [{ subTopic: 'Motion', uids: [10, 11, 12] }],
                    },
                ],
            })
        );
        ImportedSubtopicAttempt.find.mockReturnValue({
            sort: jest.fn().mockReturnValue(mockLean([])),
        });
        ImportedQuestion.find.mockReturnValue(
            mockLean([
                { questionId: '10', type: 'mcq', difficulty: 'easy', language: 'en' },
                { questionId: '11', type: 'mcq', difficulty: null, language: 'en' },
                { questionId: '12', type: 'mcq', difficulty: 'hard', language: 'en' },
            ])
        );
        QbankSeenQuestion.find.mockReturnValue(
            mockLean([{ questionId: '11', timesSeen: 1, lastCorrect: true }])
        );

        const res = makeRes();
        await curriculumController.getSubTopics(
            { params: { subject: 'physics', chapterId: 'ch1' }, query: {}, user: { _id: 'user1' } },
            res
        );

        const data = res.json.mock.calls[0][0].data;
        expect(data[0].difficulty_counts).toEqual({ easy: 1, medium: 1, hard: 1 });
        expect(data[0].difficulty_new).toEqual({ easy: 1, medium: 0, hard: 1 });
    });
});
