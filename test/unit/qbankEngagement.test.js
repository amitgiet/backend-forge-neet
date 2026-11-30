const {
    normalizeExamName,
    parseSubTopicPyqMeta,
    isQuestionPyq,
    resolvePyqExam,
    resolvePyqYear,
    computeDifficultyCounts,
    computeDifficultyBreakdown,
    computeRoundNumber,
    selectQuickStartUids,
    selectMixedDifficultyUids,
    buildSeenBulkOps,
    pickSpreadUids,
} = require('../../src/utils/qbankEngagement');
const { evaluateCurriculumStreak } = require('../../src/utils/streakHelper');

describe('qbankEngagement helpers', () => {
    test('parseSubTopicPyqMeta extracts year and exam', () => {
        expect(parseSubTopicPyqMeta('2019 NEET-find the acceleration')).toEqual({ year: 2019, exam: 'NEET' });
        expect(parseSubTopicPyqMeta('2009 AIPMT-Laws of motion')).toEqual({ year: 2009, exam: 'AIPMT' });
        expect(parseSubTopicPyqMeta('2022 JEE Mains-Electrostatics')).toEqual({ year: 2022, exam: 'JEE Mains' });
        expect(parseSubTopicPyqMeta('Concept Building 1')).toEqual({ year: null, exam: null });
    });

    test('isQuestionPyq handles explicit flag and subTopic heuristic without false positives', () => {
        expect(isQuestionPyq({ isPYQ: true }, 'Random topic')).toBe(true);
        expect(isQuestionPyq({ isPYQ: false }, '2019 NEET-Kinematics')).toBe(true);
        expect(isQuestionPyq({ isPYQ: false, question: 'Similar practice question' }, '2019-Kinematics')).toBe(false);
        expect(isQuestionPyq({ isPYQ: false, question: 'Asked in NEET 2019' }, '2019-Kinematics')).toBe(true);
    });

    test('resolvePyqExam and resolvePyqYear prefer DB fields then subTopic', () => {
        expect(normalizeExamName('NEET_UG')).toBe('NEET');
        expect(resolvePyqExam({ isPYQ: true, pyqExam: 'NEET_UG' }, '')).toBe('NEET');
        expect(resolvePyqYear({ pyqYear: null }, '2021 NEET-Optics')).toBe(2021);
        expect(resolvePyqYear({ pyqYear: 2024 }, '2021 NEET-Optics')).toBe(2024);
    });

    test('computeDifficultyCounts counts MCQs only and maps null to medium', () => {
        const map = {
            '1': { type: 'mcq', difficulty: 'easy' },
            '2': { type: 'mcq', difficulty: null },
            '3': { type: 'mcq', difficulty: 'hard' },
            '4': { type: 'flashcard', difficulty: 'easy' },
        };
        expect(computeDifficultyCounts([1, 2, 3, 4, 1], map)).toEqual({
            easy: 1,
            medium: 1,
            hard: 1,
        });
    });

    test('pickSpreadUids spreads across buckets up to targetCount', () => {
        const picked = pickSpreadUids(
            [
                [1, 2, 3, 4],
                [11, 12, 13, 14],
                [21, 22, 23, 24],
            ],
            10
        );
        expect(picked).toHaveLength(10);
        expect(new Set(picked).size).toBe(10);
    });

    test('computeDifficultyBreakdown maps null difficulty to medium and tracks new and wrong', () => {
        const map = {
            '1': { type: 'mcq', difficulty: 'easy' },
            '2': { type: 'mcq', difficulty: null },
            '3': { type: 'mcq', difficulty: 'hard' },
            '4': { type: 'flashcard', difficulty: 'easy' },
        };
        const ledger = {
            '1': { lastCorrect: true, timesSeen: 1 },
            '2': { lastCorrect: false, timesSeen: 1, timesWrong: 1 },
        };
        expect(computeDifficultyBreakdown([1, 2, 3, 4, 1], map, ledger)).toEqual({
            total: { easy: 1, medium: 1, hard: 1 },
            new: { easy: 0, medium: 0, hard: 1 },
            wrong: { easy: 0, medium: 1, hard: 0 },
        });
    });

    test('selectQuickStartUids picks only new when sufficient, never exceeds count, excludes in-progress', () => {
        const res = selectQuickStartUids({
            candidateUids: [1, 2, 3, 4, 5, 5],
            ledgerByQuestionId: { '1': { lastCorrect: true, timesSeen: 1 } },
            count: 2,
            freshness: 'fresh',
            excludeUids: new Set(['2']),
        });
        expect(res.selectedUids).toHaveLength(2);
        expect(new Set(res.selectedUids).size).toBe(2);
        expect(res.selectedUids).not.toContain(1);
        expect(res.selectedUids).not.toContain(2);
        expect(res.pool).toEqual({
            total: 4,
            new: 3,
            wrong: 0,
            done: 1,
            served: { new: 2, wrong: 0, done: 0 },
            freshness: 'fresh',
            exhausted: false,
        });
    });

    test('selectQuickStartUids fills shortage in order new -> wrong (past 24h cooldown) -> done (oldest first)', () => {
        const now = new Date('2026-11-30T12:00:00Z');
        const ledger = {
            '2': { lastCorrect: false, timesSeen: 1, lastSeenAt: new Date('2026-11-28T10:00:00Z') }, // past 24h
            '3': { lastCorrect: false, timesSeen: 1, lastSeenAt: new Date('2026-11-30T10:00:00Z') }, // within 24h cooldown -> skipped
            '4': { lastCorrect: true, timesSeen: 1, lastSeenAt: new Date('2026-11-29T10:00:00Z') }, // newer done
            '5': { lastCorrect: true, timesSeen: 1, lastSeenAt: new Date('2026-11-27T10:00:00Z') }, // older done
        };
        const res = selectQuickStartUids({
            candidateUids: [1, 2, 3, 4, 5],
            ledgerByQuestionId: ledger,
            count: 4,
            freshness: 'fresh',
            now,
        });
        expect(res.selectedUids).toEqual([1, 2, 5, 4]);
        expect(res.pool.served).toEqual({ new: 1, wrong: 1, done: 2 });
        expect(res.pool.exhausted).toBe(false);
    });

    test('selectQuickStartUids returns exhausted=true and does not auto-serve done when new=0 in fresh mode', () => {
        const now = new Date('2026-11-30T12:00:00Z');
        const res = selectQuickStartUids({
            candidateUids: [1, 2],
            ledgerByQuestionId: {
                '1': { lastCorrect: true, timesSeen: 1, lastSeenAt: new Date('2026-11-20T10:00:00Z') },
                '2': { lastCorrect: false, timesSeen: 1, lastSeenAt: new Date('2026-11-20T10:00:00Z') },
            },
            count: 5,
            freshness: 'fresh',
            now,
        });
        expect(res.selectedUids).toEqual([]);
        expect(res.pool.exhausted).toBe(true);
        expect(res.pool.served).toEqual({ new: 0, wrong: 0, done: 0 });
    });

    test('selectQuickStartUids wrong mode ignores cooldown and picks wrong only', () => {
        const now = new Date('2026-11-30T12:00:00Z');
        const res = selectQuickStartUids({
            candidateUids: [1, 2, 3],
            ledgerByQuestionId: {
                '1': { lastCorrect: true, timesSeen: 1, lastSeenAt: new Date('2026-11-20T10:00:00Z') },
                '2': { lastCorrect: false, timesSeen: 1, lastSeenAt: now },
            },
            count: 5,
            freshness: 'wrong',
            now,
        });
        expect(res.selectedUids).toEqual([2]);
        expect(res.pool.served).toEqual({ new: 0, wrong: 1, done: 0 });
    });

    test('selectQuickStartUids any mode orders wrong first then oldest-seen done', () => {
        const res = selectQuickStartUids({
            candidateUids: [1, 2, 3],
            ledgerByQuestionId: {
                '1': { lastCorrect: true, timesSeen: 1, lastSeenAt: new Date('2026-11-29T10:00:00Z') },
                '2': { lastCorrect: true, timesSeen: 1, lastSeenAt: new Date('2026-11-25T10:00:00Z') },
                '3': { lastCorrect: false, timesSeen: 2, lastSeenAt: new Date('2026-11-30T10:00:00Z') },
            },
            count: 3,
            freshness: 'any',
        });
        expect(res.selectedUids).toEqual([3, 2, 1]);
        expect(res.round).toBe(2);
    });

    test('computeRoundNumber computes min(timesSeen) + 1', () => {
        expect(computeRoundNumber([1, 2], {})).toBe(1);
        expect(computeRoundNumber([1, 2], { '1': { timesSeen: 2 }, '2': { timesSeen: 1 } })).toBe(2);
        expect(computeRoundNumber([1, 2], { '1': { timesSeen: 3 }, '2': { timesSeen: 2 } })).toBe(3);
    });

    test('selectMixedDifficultyUids splits 50/35/15 and fills shortages across tiers', () => {
        const res = selectMixedDifficultyUids({
            tiers: {
                easy: [1, 2, 3, 4, 5],
                medium: [11, 12],
                hard: [21, 22, 23, 24],
            },
            ledgerByQuestionId: {},
            count: 10,
            freshness: 'fresh',
        });
        expect(res.selectedUids).toHaveLength(10);
        expect(new Set(res.selectedUids).size).toBe(10);
    });

    test('buildSeenBulkOps skips unanswered, increments timesWrong only when wrong, and builds idempotent upserts', () => {
        const ops = buildSeenBulkOps(
            'user1',
            'Physics',
            [
                { questionId: '101', selectedIndex: null, isCorrect: false },
                { questionId: '102', selectedIndex: -1, isCorrect: false },
                { questionId: '103', selectedIndex: 1, isCorrect: true },
                { questionId: '104', selectedIndex: 2, isCorrect: false },
            ],
            new Date('2026-11-30T12:00:00Z')
        );
        expect(ops).toHaveLength(2);
        expect(ops[0].updateOne.filter).toEqual({ userId: 'user1', subject: 'physics', questionId: '103' });
        expect(ops[0].updateOne.update.$inc).toEqual({ timesSeen: 1 });
        expect(ops[0].updateOne.update.$set.lastCorrect).toBe(true);
        expect(ops[0].updateOne.upsert).toBe(true);

        expect(ops[1].updateOne.filter).toEqual({ userId: 'user1', subject: 'physics', questionId: '104' });
        expect(ops[1].updateOne.update.$inc).toEqual({ timesSeen: 1, timesWrong: 1 });
        expect(ops[1].updateOne.update.$set.lastCorrect).toBe(false);
    });
});

describe('evaluateCurriculumStreak', () => {
    const day1 = new Date('2026-11-28T10:00:00+05:30');
    const day2 = new Date('2026-11-29T10:00:00+05:30');
    const day3 = new Date('2026-11-30T10:00:00+05:30');

    test('ignores runs with < 5 answered questions', () => {
        const res = evaluateCurriculumStreak({ currentStreak: 2, longestStreak: 2 }, 4, day1);
        expect(res.updated).toBe(false);
        expect(res.currentStreak).toBe(2);
    });

    test('increments streak on consecutive IST day and awards freeze at 7', () => {
        const res = evaluateCurriculumStreak(
            { currentStreak: 6, longestStreak: 6, streakFreezes: 0, lastStudyDate: day2 },
            5,
            day3
        );
        expect(res.updated).toBe(true);
        expect(res.currentStreak).toBe(7);
        expect(res.streakFreezes).toBe(1);
        expect(res.milestoneStreak).toBe(7);
        expect(res.streakIncreased).toBe(true);
    });

    test('consumes freeze on 1-day gap', () => {
        const res = evaluateCurriculumStreak(
            { currentStreak: 5, longestStreak: 5, streakFreezes: 1, lastStudyDate: day1 },
            6,
            day3
        );
        expect(res.updated).toBe(true);
        expect(res.currentStreak).toBe(5);
        expect(res.streakFreezes).toBe(0);
        expect(res.freezeConsumed).toBe(true);
    });
});
