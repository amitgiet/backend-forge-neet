const {
    getSourcePriority,
    compareSources,
    isBookmarkTopic,
    topicStats,
    docStats,
} = require('../../src/utils/qbankSourceMeta');

describe('qbankSourceMeta', () => {
    it('assigns expected priority tiers for physics and chemistry', () => {
        expect(getSourcePriority('physics', 'CLASS 11 CONCEPT BUILDING QUESTIONS')).toBe(0);
        expect(getSourcePriority('physics', 'CLASS 11 NCERT BOOKS BACK')).toBe(1);
        expect(getSourcePriority('physics', 'CLASS 11 PYQ WITH VIDEOS PYQ BASED SIMILAR QUESTIONS')).toBe(2);
        expect(getSourcePriority('physics', 'NCERT Examplar Physics')).toBe(3);
        expect(getSourcePriority('physics', 'REVISE PHYSICS FORMULA')).toBe(4);
        expect(getSourcePriority('physics', 'BASIC MATHEMATICS')).toBe(5);
        expect(getSourcePriority('physics', 'Special question')).toBe(6);

        expect(getSourcePriority('chemistry', 'INORGANIC')).toBe(0);
        expect(getSourcePriority('chemistry', 'ORGANIC')).toBe(1);
        expect(getSourcePriority('chemistry', 'PHYSICAL')).toBe(2);
        expect(getSourcePriority('chemistry', 'ADVANCED QUESTIONS')).toBe(3);
        expect(getSourcePriority('chemistry', 'ASSERTION AND REASONING CHEMISTRY')).toBe(4);
        expect(getSourcePriority('chemistry', 'NTA PYQS')).toBe(5);
    });

    it('puts unknown source ids last while preserving their original DB order', () => {
        const docs = [
            { _id: 'UNKNOWN Z', order: 5 },
            { _id: 'Special question', order: 0 },
            { _id: 'UNKNOWN A', order: 2 },
            { _id: 'CLASS 11 CONCEPT BUILDING QUESTIONS', order: 10 },
        ];
        const sorted = [...docs].sort(compareSources('physics'));
        expect(sorted.map((d) => d._id)).toEqual([
            'CLASS 11 CONCEPT BUILDING QUESTIONS',
            'Special question',
            'UNKNOWN A',
            'UNKNOWN Z',
        ]);
    });

    it('is stable for equal priority tiers using original order', () => {
        const docs = [
            { _id: 'CLASS 12 CONCEPT BUILDING QUESTIONS', order: 12 },
            { _id: 'CLASS 11 CONCEPT BUILDING QUESTIONS', order: 11 },
        ];
        const sorted = [...docs].sort(compareSources('physics'));
        expect(sorted.map((d) => d._id)).toEqual([
            'CLASS 11 CONCEPT BUILDING QUESTIONS',
            'CLASS 12 CONCEPT BUILDING QUESTIONS',
        ]);
    });

    it('docStats ignores Bookmarked Questions and empty topics', () => {
        const topics = [
            {
                topic: 'Thermodynamics',
                sub_topics: [
                    { subTopic: 'Set 1', uids: [1, 2, 3] },
                    { subTopic: 'Set 2', uids: [4, 5] },
                ],
            },
            {
                topic: 'Empty Topic',
                sub_topics: [{ subTopic: 'Empty Sub', uids: [] }],
            },
            {
                topic: 'Bookmarked Questions',
                sub_topics: [{ subTopic: 'B1', uids: [10, 11, 12, 13] }],
            },
        ];

        expect(docStats(topics)).toEqual({
            question_count: 5,
            topic_count: 1,
        });
        expect(isBookmarkTopic('Bookmarked Questions')).toBe(true);
        expect(topicStats(topics[0])).toEqual({
            question_count: 5,
            sub_topic_count: 2,
            set_count: 1,
            is_bookmark: false,
        });
    });
});
