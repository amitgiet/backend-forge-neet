const { buildPracticeSets } = require('./practiceSets');

// Display priority of curriculum "source" docs, per subject. First matching regex wins; lower index = shown first.
// Unmatched docs go after all matched ones (original DB order kept as tie-break). Biology is already well-ordered -> empty.
const SOURCE_PRIORITY = {
    physics: [/CONCEPT BUILDING/i, /NCERT BOOKS BACK/i, /PYQ/i, /EXA?MPLAR/i, /FORMULA/i, /BASIC MATHEMATICS/i, /SPECIAL QUESTION/i],
    chemistry: [/^INORGANIC$/i, /^ORGANIC$/i, /^PHYSICAL$/i, /^ADVANCED QUESTIONS$/i, /ASSERTION/i, /NTA PYQS?/i, /FORMULAE/i, /NAMED REACTIONS/i],
    biology: [],
};

const isBookmarkTopic = (topicName) => /bookmark/i.test(String(topicName || ''));

const getSourcePriority = (subject, docId) => {
    const list = SOURCE_PRIORITY[String(subject || '').toLowerCase()] || [];
    const idx = list.findIndex((re) => re.test(String(docId || '')));
    return idx === -1 ? 99 : idx;
};

// Stable sort: priority tier first, then original DB order.
const compareSources = (subject) => (a, b) =>
    getSourcePriority(subject, a._id ?? a.curriculumChapterId) - getSourcePriority(subject, b._id ?? b.curriculumChapterId)
    || (a.order ?? 999) - (b.order ?? 999);

// topic = { topic, sub_topics: [{ subTopic, uids }] }  (uids must be loaded)
const topicStats = (topic) => {
    const subs = (topic.sub_topics || []).filter((s) => (s.uids || []).length > 0);
    return {
        question_count: subs.reduce((n, s) => n + s.uids.length, 0),
        sub_topic_count: subs.length,
        set_count: buildPracticeSets(subs).length,
        is_bookmark: isBookmarkTopic(topic.topic),
    };
};

// Sum over real (non-bookmark) topics only.
const docStats = (topics = []) => {
    let question_count = 0;
    let topic_count = 0;
    topics.forEach((t) => {
        if (isBookmarkTopic(t.topic)) return;
        const st = topicStats(t);
        if (st.question_count === 0) return;
        question_count += st.question_count;
        topic_count += 1;
    });
    return { question_count, topic_count };
};

module.exports = { getSourcePriority, compareSources, isBookmarkTopic, topicStats, docStats };
