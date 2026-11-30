const { buildPracticeSets } = require('../../src/utils/practiceSets');

const makeSub = (subTopic, count, startUid = 1) => ({
    subTopic,
    uids: Array.from({ length: count }, (_, i) => startUid + i),
    hidden_uids: [],
    video: null,
    notes: null,
});

describe('buildPracticeSets', () => {
    it('returns [] for empty or all-empty input', () => {
        expect(buildPracticeSets([])).toEqual([]);
        expect(buildPracticeSets(undefined)).toEqual([]);
        expect(buildPracticeSets([makeSub('Empty 1', 0), { subTopic: 'No Uids' }])).toEqual([]);
    });

    it('keeps a single big (>= 12 Qs) sub-topic untouched with its original name', () => {
        const input = [makeSub('Algae', 15, 100)];
        const out = buildPracticeSets(input);

        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({
            subTopic: 'Algae',
            kind: 'single',
            micro_topics: ['Algae'],
        });
        expect(out[0].uids).toEqual(input[0].uids);
    });

    it('packs 10 sub-topics x 3 Qs into ~21-Q sets with no pack > 28 and no uid lost/duplicated', () => {
        const input = Array.from({ length: 10 }, (_, i) =>
            makeSub(`Set ${i + 1}`, 3, i * 10 + 1)
        );
        const out = buildPracticeSets(input);

        expect(out).toHaveLength(2);
        expect(out[0].kind).toBe('pack');
        expect(out[0].subTopic).toBe('Practice Set 1');
        expect(out[0].uids).toHaveLength(21);
        expect(out[1].kind).toBe('pack');
        expect(out[1].subTopic).toBe('Practice Set 2');
        expect(out[1].uids).toHaveLength(9);

        out.forEach((item) => {
            expect(item.uids.length).toBeLessThanOrEqual(28);
        });

        const inputUids = input.flatMap((s) => s.uids);
        const outputUids = out.flatMap((s) => s.uids);
        expect(outputUids).toEqual(inputUids);
    });

    it('keeps a lone small sub-topic between two big ones as single with original name', () => {
        const input = [
            makeSub('Big Topic A', 14, 1),
            makeSub('Lone Small', 4, 100),
            makeSub('Big Topic B', 12, 200),
        ];
        const out = buildPracticeSets(input);

        expect(out).toHaveLength(3);
        expect(out.map((s) => s.kind)).toEqual(['single', 'single', 'single']);
        expect(out[1].subTopic).toBe('Lone Small');
        expect(out[1].micro_topics).toEqual(['Lone Small']);
    });

    it('merges a tail < 8 Qs into the previous pack when merged size <= 32', () => {
        const input = [
            ...Array.from({ length: 7 }, (_, i) => makeSub(`Micro ${i + 1}`, 3, i * 10 + 1)),
            makeSub('Tail 1', 2, 100),
            makeSub('Tail 2', 2, 200),
        ];
        const out = buildPracticeSets(input);

        expect(out).toHaveLength(1);
        expect(out[0].kind).toBe('pack');
        expect(out[0].uids).toHaveLength(25);
        expect(out[0].uids.length).toBeLessThanOrEqual(32);
    });

    it('orders PYQ-style (>= 80% year prefix) newest-year-first with year range title', () => {
        const input = [
            makeSub('2019 NEET - Q1', 4, 1),
            makeSub('2021 NEET - Q2', 5, 10),
            makeSub('2024 NEET - Q3', 6, 20),
            makeSub('2020 NEET - Q4', 5, 30),
            makeSub('2022 NEET - Q5', 4, 40),
        ];
        const out = buildPracticeSets(input);

        expect(out).toHaveLength(1);
        expect(out[0].kind).toBe('pack');
        expect(out[0].subTopic).toBe('PYQ Set 1 (2024–2019)');
        expect(out[0].micro_topics[0]).toBe('2024 NEET - Q3');
        expect(out[0].micro_topics[out[0].micro_topics.length - 1]).toBe('2019 NEET - Q1');
    });

    it('preserves original subTopic name on single units for progress safety', () => {
        const input = [
            makeSub('Introduction and Growth', 22, 1),
            makeSub('Special Case', 5, 100),
        ];
        const out = buildPracticeSets(input);

        expect(out[0].kind).toBe('single');
        expect(out[0].subTopic).toBe('Introduction and Growth');
        expect(out[1].kind).toBe('single');
        expect(out[1].subTopic).toBe('Special Case');
    });
});
