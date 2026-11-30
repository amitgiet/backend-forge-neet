const { evaluateCurriculumStreak } = require('../../src/utils/streakHelper');

const at = (iso) => new Date(iso);

describe('evaluateCurriculumStreak', () => {
    test('first study day starts streak at 1', () => {
        const r = evaluateCurriculumStreak({}, 10, at('2026-11-30T10:00:00+05:30'));
        expect(r.currentStreak).toBe(1);
        expect(r.streakIncreased).toBe(true);
    });

    test('same IST day does not change streak', () => {
        const g = { currentStreak: 3, longestStreak: 3, lastStudyDate: at('2026-11-30T01:00:00+05:30') };
        const r = evaluateCurriculumStreak(g, 10, at('2026-11-30T23:00:00+05:30'));
        expect(r.updated).toBe(false);
        expect(r.currentStreak).toBe(3);
    });

    test('IST midnight boundary: 23:59 and 00:01 are different days', () => {
        const g = { currentStreak: 2, longestStreak: 2, lastStudyDate: at('2026-11-29T23:59:00+05:30') };
        const r = evaluateCurriculumStreak(g, 10, at('2026-11-30T00:01:00+05:30'));
        expect(r.currentStreak).toBe(3);
    });

    test('one missed day consumes a freeze', () => {
        const g = { currentStreak: 5, longestStreak: 5, streakFreezes: 1, lastStudyDate: at('2026-11-28T12:00:00+05:30') };
        const r = evaluateCurriculumStreak(g, 10, at('2026-11-30T12:00:00+05:30'));
        expect(r.freezeConsumed).toBe(true);
        expect(r.currentStreak).toBe(5);
        expect(r.streakFreezes).toBe(0);
    });

    test('long gap resets to 1', () => {
        const g = { currentStreak: 9, longestStreak: 9, lastStudyDate: at('2026-11-20T12:00:00+05:30') };
        expect(evaluateCurriculumStreak(g, 10, at('2026-11-30T12:00:00+05:30')).currentStreak).toBe(1);
    });

    test('7th consecutive day earns a freeze (cap 2)', () => {
        const g = { currentStreak: 6, longestStreak: 6, streakFreezes: 0, lastStudyDate: at('2026-11-29T12:00:00+05:30') };
        const r = evaluateCurriculumStreak(g, 10, at('2026-11-30T12:00:00+05:30'));
        expect(r.currentStreak).toBe(7);
        expect(r.streakFreezes).toBe(1);
        const capped = evaluateCurriculumStreak({ ...g, streakFreezes: 2 }, 10, at('2026-11-30T12:00:00+05:30'));
        expect(capped.streakFreezes).toBe(2);
    });

    test('Q-Bank needs 5 answered, legacy callers pass minAnswered 0', () => {
        expect(evaluateCurriculumStreak({}, 3, at('2026-11-30T10:00:00+05:30')).updated).toBe(false);
        expect(evaluateCurriculumStreak({}, 0, at('2026-11-30T10:00:00+05:30'), 0).updated).toBe(true);
    });
});
