const axios = require('axios');
const ImportedCurriculum = require('../models/ImportedCurriculum');
const ImportedQuestion = require('../models/ImportedQuestion');
const ImportedSubtopicAttempt = require('../models/ImportedSubtopicAttempt');
const ImportedChallenge = require('../models/Challenge');
const ImportedCurriculumQuizRun = require('../models/ImportedCurriculumQuizRun');
const ToppersResourceLog = require('../models/ToppersResourceLog');
const ToppersResourceReaction = require('../models/ToppersResourceReaction');
const UserQuestion = require('../models/UserQuestion');
const User = require('../models/User');
const QbankSeenQuestion = require('../models/QbankSeenQuestion');
const { getQbankFlags } = require('../config/featureFlags');
const { evaluateCurriculumStreak } = require('../utils/streakHelper');
const {
    normalizeExamName,
    parseSubTopicPyqMeta,
    isQuestionPyq,
    resolvePyqExam,
    resolvePyqYear,
    computeDifficultyCounts,
    computeDifficultyBreakdown,
    isLedgerRowWrong,
    selectQuickStartUids,
    selectMixedDifficultyUids,
    buildSeenBulkOps,
    shuffleArray,
    pickSpreadUids,
} = require('../utils/qbankEngagement');
const {
    getPreferredLanguage,
    mapImportedQuestionsForLanguage,
} = require('../utils/languagePreference');
const { buildPracticeSets } = require('../utils/practiceSets');
const {
    getSourcePriority,
    compareSources,
    isBookmarkTopic,
    topicStats,
    docStats,
} = require('../utils/qbankSourceMeta');

const CHAPTERS_CACHE_TTL_MS = 10 * 60 * 1000;
const chaptersCache = new Map();
const difficultyCache = new Map();
const pyqFacetsCache = new Map();
const quickPoolCache = new Map();

const VALID_SUBJECTS = ['biology', 'chemistry', 'physics'];
const RUN_EXPIRY_HOURS = 24;

const makeProgressKey = (topic, subTopic) => `${String(topic)}|||${String(subTopic)}`;
const nowUtc = () => new Date();
const addHours = (date, hours) => new Date(date.getTime() + hours * 60 * 60 * 1000);
const optionIndexToKey = (index) => String.fromCharCode(65 + Number(index));
const getUserId = (req) => req.user?.id || (req.user?._id ? req.user._id.toString() : null);

const sanitizeAnswers = (rawAnswers = [], total = 0) => {
    const targetLength = Math.max(0, Number(total) || 0);
    const answers = Array.isArray(rawAnswers) ? rawAnswers : [];
    const normalized = [];
    for (let i = 0; i < targetLength; i += 1) {
        const value = answers[i];
        if (value === null || value === undefined) {
            normalized.push(-1);
            continue;
        }
        if (typeof value === 'string' && value.trim() === '') {
            normalized.push(-1);
            continue;
        }
        const idx = Number(value);
        normalized.push(Number.isInteger(idx) && idx >= 0 ? idx : -1);
    }
    return normalized;
};

const sanitizeTimes = (rawTimes = [], total = 0) => {
    const targetLength = Math.max(0, Number(total) || 0);
    const times = Array.isArray(rawTimes) ? rawTimes : [];
    const normalized = [];
    for (let i = 0; i < targetLength; i += 1) {
        const value = Number(times[i]);
        normalized.push(Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    }
    return normalized;
};

const countAttempted = (answers = []) => answers.filter((a) => Number(a) >= 0).length;

const enrollQuestionsInNeuronZ = async (userId, uids = [], answers = [], sourceInfo = {}) => {
    const answeredUids = [];
    for (let idx = 0; idx < uids.length; idx += 1) {
        const answer = Number(answers[idx]);
        if (!Number.isInteger(answer) || answer < 0) continue;
        const uid = uids[idx];
        if (uid === null || uid === undefined) continue;
        answeredUids.push(String(uid));
    }

    if (answeredUids.length === 0) return { enrolled: 0, existing: 0 };
    return UserQuestion.bulkEnroll(userId, answeredUids, sourceInfo);
};

const serializeRun = (runDoc) => {
    const run = runDoc?.toObject ? runDoc.toObject() : runDoc;
    if (!run) return null;
    return {
        runId: String(run._id),
        subject: run.subject,
        chapterId: run.chapterId,
        topic: run.topic,
        subTopic: run.subTopic,
        mode: run.mode,
        status: run.status,
        uids: run.uids || [],
        currentIndex: Number(run.currentIndex || 0),
        answers: Array.isArray(run.answers) ? run.answers.map((a) => (Number(a) >= 0 ? Number(a) : null)) : [],
        questionTimes: Array.isArray(run.questionTimes) ? run.questionTimes.map((t) => Number(t) || 0) : [],
        attemptedQuestions: Number(run.attemptedQuestions || 0),
        elapsedSeconds: Number(run.elapsedSeconds || 0),
        remainingSeconds: run.remainingSeconds === null || run.remainingSeconds === undefined
            ? null
            : Number(run.remainingSeconds),
        resumeCount: Number(run.resumeCount || 0),
        maxResumes: Number(run.maxResumes || 0),
        resumeRemaining: Math.max(0, Number(run.maxResumes || 0) - Number(run.resumeCount || 0)),
        startedAt: run.startedAt || null,
        lastActivityAt: run.lastActivityAt || null,
        expiresAt: run.expiresAt || null,
        submittedAt: run.submittedAt || null,
        abandonedAt: run.abandonedAt || null,
        correctAnswers: Number(run.correctAnswers || 0),
        totalQuestions: Number(run.totalQuestions || (run.uids || []).length || 0),
        percentage: Number(run.percentage || 0),
        isQuickRun: Boolean(run.isQuickRun),
        quickMeta: run.quickMeta || null,
    };
};

const expireStaleRuns = async (userId) => {
    const filter = {
        status: 'in_progress',
        expiresAt: { $lt: nowUtc() },
    };
    if (userId) filter.userId = userId;
    await ImportedCurriculumQuizRun.updateMany(filter, {
        $set: {
            status: 'expired',
            lastActivityAt: nowUtc(),
        },
    });
};

const getImportedQuestionsByUIDs = async (uids = [], subject = null) => {
    const uidList = Array.isArray(uids) ? uids.map((u) => String(u)).filter(Boolean) : [];
    if (uidList.length === 0) return [];

    const query = { questionId: { $in: uidList }, isActive: true };
    if (subject) {
        query.subject = String(subject).toLowerCase();
    }

    const questionDocs = await ImportedQuestion.find(query).lean();

    // Key by "subject|questionId" to avoid collisions when the same questionId
    // exists across multiple subjects (the unique index is on subject+questionId+language).
    const normalizedSubject = subject ? String(subject).toLowerCase() : null;
    const questionMap = {};
    questionDocs.forEach((q) => {
        const subKey = String(q.subject || '').toLowerCase();
        const mapKey = normalizedSubject ? String(q.questionId) : `${subKey}|${String(q.questionId)}`;
        const prev = questionMap[mapKey];
        // en/hi twins share questionId — keep the en doc (hi is only a fallback)
        if (!prev || (prev.language === 'hi' && q.language !== 'hi')) {
            questionMap[mapKey] = q;
        }
    });

    return uidList
        .map((uid) => {
            const mapKey = normalizedSubject ? uid : (() => {
                // Without a subject filter, find the first match
                const matchKey = Object.keys(questionMap).find((k) => k.endsWith(`|${uid}`));
                return matchKey;
            })();
            return mapKey ? questionMap[mapKey] : undefined;
        })
        .filter(Boolean);
};

const fetchQuestionMetaByUIDs = async (subject, uids = [], extraFields = {}) => {
    const uidList = [...new Set(uids.map((u) => String(u)).filter(Boolean))];
    if (uidList.length === 0) return {};

    const docs = await ImportedQuestion.find(
        { subject: String(subject).toLowerCase(), questionId: { $in: uidList }, isActive: true },
        { questionId: 1, type: 1, difficulty: 1, language: 1, ...extraFields }
    ).lean();

    const byId = {};
    docs.forEach((doc) => {
        const key = String(doc.questionId);
        const prev = byId[key];
        if (!prev || (prev.language === 'hi' && doc.language !== 'hi')) {
            byId[key] = doc;
        }
    });
    return byId;
};

const isImportedAnswerCorrect = (question, selectedIndex) => {
    if (!question || !Number.isInteger(selectedIndex) || selectedIndex < 0) return false;

    const selectedKey = optionIndexToKey(selectedIndex);
    const correctOption = String(question.correct_option || '').trim().toUpperCase();
    if (['A', 'B', 'C', 'D'].includes(correctOption)) {
        return selectedKey === correctOption;
    }

    const selectedText = String(question.options?.[selectedKey] || '').trim().toLowerCase();
    const correctText = String(question.correct_answer || '').trim().toLowerCase();
    if (!selectedText || !correctText) return false;
    return selectedText === correctText;
};

const evaluateRunScore = (questions = [], answers = []) => {
    let correctAnswers = 0;
    const evaluated = questions.map((question, index) => {
        const selectedIndex = Number(answers[index]);
        const normalized = Number.isInteger(selectedIndex) && selectedIndex >= 0 ? selectedIndex : -1;
        const isCorrect = isImportedAnswerCorrect(question, normalized);
        if (isCorrect) correctAnswers += 1;
        return {
            questionId: String(question.questionId),
            selectedIndex: normalized >= 0 ? normalized : null,
            isCorrect,
        };
    });

    const totalQuestions = questions.length;
    const percentage = totalQuestions > 0 ? Math.round((correctAnswers / totalQuestions) * 100) : 0;
    return { correctAnswers, totalQuestions, percentage, evaluated };
};

exports.getSubjectList = async (req, res) => {
    try {
        res.json({
            success: true,
            data: ['biology', 'chemistry', 'physics'],
        });
    } catch (err) {
        console.error('getSubjectList error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};

exports.getSmartStrip = async (req, res) => {
    try {
        const normalizedSubject = String(req.params.subject || '').toLowerCase();
        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        const userId = getUserId(req);
        await expireStaleRuns(userId);

        const userDoc = await User.findById(userId, { gamification: 1 }).lean();
        const streak = {
            currentStreak: Number(userDoc?.gamification?.currentStreak || 0),
            longestStreak: Number(userDoc?.gamification?.longestStreak || 0),
            streakFreezes: Number(userDoc?.gamification?.streakFreezes || 0),
        };
        const flags = getQbankFlags();
        const now = nowUtc();

        if (flags.qb_resume_strip) {
            const activeRun = await ImportedCurriculumQuizRun.findOne({
                userId,
                subject: normalizedSubject,
                status: 'in_progress',
                expiresAt: { $gt: now },
                attemptedQuestions: { $gt: 0 },
            })
                .sort({ lastActivityAt: -1 })
                .lean();

            if (activeRun) {
                return res.json({
                    success: true,
                    data: {
                        type: 'resume',
                        payload: {
                            runId: String(activeRun._id),
                            title: activeRun.subTopic,
                            topic: activeRun.topic,
                            chapterId: activeRun.chapterId,
                            attempted: Number(activeRun.attemptedQuestions || 0),
                            total: Number(activeRun.totalQuestions || (activeRun.uids || []).length || 0),
                        },
                        streak,
                        flags,
                    },
                });
            }
        }

        if (flags.qb_weak_fix) {
            const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
            const recentRuns = await ImportedCurriculumQuizRun.find(
                {
                    userId,
                    subject: normalizedSubject,
                    status: 'submitted',
                    isQuickRun: { $ne: true },
                    chapterId: { $ne: '__quick__' },
                    submittedAt: { $gte: fourteenDaysAgo },
                },
                { chapterId: 1, topic: 1, subTopic: 1, percentage: 1, submittedAt: 1 }
            )
                .sort({ submittedAt: -1 })
                .lean();

            const latestBySet = new Map();
            recentRuns.forEach((r) => {
                const k = `${r.chapterId}|||${r.topic}|||${r.subTopic}`;
                if (!latestBySet.has(k)) latestBySet.set(k, r);
            });

            const weakSets = [...latestBySet.values()]
                .filter((r) => Number(r.percentage || 0) < 50)
                .sort((a, b) => Number(a.percentage) - Number(b.percentage) || new Date(b.submittedAt) - new Date(a.submittedAt));

            if (weakSets.length > 0) {
                const topWeak = weakSets[0];
                return res.json({
                    success: true,
                    data: {
                        type: 'weak_fix',
                        payload: {
                            chapterId: topWeak.chapterId,
                            topic: topWeak.topic,
                            subTopic: topWeak.subTopic,
                            percentage: Number(topWeak.percentage || 0),
                            count: 10,
                        },
                        streak,
                        flags,
                    },
                });
            }
        }

        if (flags.qb_warmup) {
            const [submittedRunCount, attemptCount] = await Promise.all([
                ImportedCurriculumQuizRun.countDocuments({ userId, subject: normalizedSubject, status: 'submitted' }),
                ImportedSubtopicAttempt.countDocuments({ userId, subject: normalizedSubject }),
            ]);

            if (submittedRunCount === 0 && attemptCount === 0) {
                const hasQuestion = await ImportedQuestion.exists({
                    subject: normalizedSubject,
                    isActive: true,
                    type: 'mcq',
                });
                if (hasQuestion) {
                    return res.json({
                        success: true,
                        data: {
                            type: 'warmup',
                            payload: { count: 10, minutes: 8 },
                            streak,
                            flags,
                        },
                    });
                }
            }
        }

        return res.json({
            success: true,
            data: { type: null, payload: null, streak, flags },
        });
    } catch (err) {
        console.error('getSmartStrip error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};

const fetchLedgerMap = async (userId, normalizedSubject, uids = []) => {
    const idList = [...new Set((uids || []).map((u) => String(u)).filter(Boolean))];
    if (!userId || idList.length === 0) return {};
    const rows = await QbankSeenQuestion.find(
        { userId, subject: normalizedSubject, questionId: { $in: idList } },
        { questionId: 1, timesSeen: 1, timesWrong: 1, lastCorrect: 1, lastSeenAt: 1 }
    ).lean();
    const map = {};
    rows.forEach((row) => {
        map[String(row.questionId)] = row;
    });
    return map;
};

const fetchInProgressUidSet = async (userId, normalizedSubject, now = nowUtc()) => {
    if (!userId) return new Set();
    const activeRuns = await ImportedCurriculumQuizRun.find(
        {
            userId,
            subject: normalizedSubject,
            status: 'in_progress',
            expiresAt: { $gt: now },
        },
        { uids: 1 }
    ).lean();
    const set = new Set();
    activeRuns.forEach((r) => {
        (r.uids || []).forEach((u) => set.add(String(u)));
    });
    return set;
};

const loadCurriculumDocsForPool = async (normalizedSubject, chapterId = null) => {
    const docQuery = { subject: normalizedSubject, isHidden: { $ne: true } };
    if (chapterId && chapterId !== '__quick__') {
        docQuery._id = chapterId;
    }
    const docs = await ImportedCurriculum.find(
        docQuery,
        { _id: 1, order: 1, 'topics.topic': 1, 'topics.sub_topics.subTopic': 1, 'topics.sub_topics.uids': 1 }
    ).lean();
    docs.sort(compareSources(normalizedSubject));
    return docs;
};

const buildPyqPoolCached = async (normalizedSubject, chapterId = null, topic = null) => {
    const cacheKey = `${normalizedSubject}|${chapterId || '*'}|${topic || '*'}|pyq`;
    const cached = quickPoolCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }

    const [docs, pyqFlagDocs] = await Promise.all([
        loadCurriculumDocsForPool(normalizedSubject, chapterId),
        ImportedQuestion.find(
            { subject: normalizedSubject, isPYQ: true, type: 'mcq', isActive: true },
            { questionId: 1, isPYQ: 1, pyqYear: 1, pyqExam: 1, difficulty: 1, language: 1, type: 1 }
        ).lean(),
    ]);
    const uidToSubTopic = new Map();
    const yearSubTopicUids = [];

    docs.forEach((doc) => {
        (doc.topics || []).forEach((t) => {
            if (isBookmarkTopic(t.topic)) return;
            if (topic && normalizeChapterMatchKey(t.topic) !== normalizeChapterMatchKey(topic)) return;
            (t.sub_topics || []).forEach((st) => {
                const subTopicName = st.subTopic || '';
                const parsed = parseSubTopicPyqMeta(subTopicName);
                (st.uids || []).forEach((u) => {
                    const key = String(u);
                    if (!uidToSubTopic.has(key)) {
                        uidToSubTopic.set(key, subTopicName);
                        if (parsed.year) yearSubTopicUids.push(key);
                    }
                });
            });
        });
    });

    const byId = {};
    const mergeDocs = (questionDocs = []) => {
        questionDocs.forEach((doc) => {
            const key = String(doc.questionId);
            if (!uidToSubTopic.has(key)) return;
            const prev = byId[key];
            if (!prev || (prev.language === 'hi' && doc.language !== 'hi')) {
                byId[key] = doc;
            }
        });
    };

    mergeDocs(pyqFlagDocs);

    const missingYearUids = yearSubTopicUids.filter((id) => !byId[id]);
    if (missingYearUids.length > 0) {
        const yearDocs = await ImportedQuestion.find(
            { subject: normalizedSubject, questionId: { $in: missingYearUids }, type: 'mcq', isActive: true },
            { questionId: 1, isPYQ: 1, pyqYear: 1, pyqExam: 1, difficulty: 1, language: 1, type: 1 }
        ).lean();
        mergeDocs(yearDocs);
    }

    const items = [];
    Object.entries(byId).forEach(([uid, q]) => {
        if (q.type !== 'mcq') return;
        const subTopicName = uidToSubTopic.get(uid) || '';
        if (!isQuestionPyq(q, subTopicName)) return;
        const numUid = Number(uid);
        if (!Number.isFinite(numUid)) return;
        items.push({
            questionId: uid,
            uid: numUid,
            exam: resolvePyqExam(q, subTopicName),
            year: resolvePyqYear(q, subTopicName),
            difficulty: q.difficulty || 'medium',
        });
    });

    const data = {
        resolvedChapterId: docs[0]?._id || '__quick__',
        items,
    };
    quickPoolCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + CHAPTERS_CACHE_TTL_MS,
    });
    return data;
};

const buildTopicPoolCached = async (normalizedSubject, chapterId = null, topic = null, kindKey = 'difficulty') => {
    const cacheKey = `${normalizedSubject}|${chapterId || '*'}|${topic || '*'}|${kindKey}`;
    const cached = quickPoolCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }

    const docs = await loadCurriculumDocsForPool(normalizedSubject, chapterId);
    const topicUids = [];
    const seen = new Set();
    let resolvedChapterId = chapterId || docs[0]?._id || '__quick__';

    docs.forEach((doc) => {
        (doc.topics || []).forEach((t) => {
            if (isBookmarkTopic(t.topic)) return;
            if (topic && t.topic.toLowerCase() !== String(topic).toLowerCase()) return;
            if (!resolvedChapterId || resolvedChapterId === '__quick__') resolvedChapterId = doc._id;
            (t.sub_topics || []).forEach((st) => {
                (st.uids || []).forEach((u) => {
                    const key = String(u);
                    const num = Number(u);
                    if (Number.isFinite(num) && !seen.has(key)) {
                        seen.add(key);
                        topicUids.push(num);
                    }
                });
            });
        });
    });

    const metaById = await fetchQuestionMetaByUIDs(normalizedSubject, topicUids);
    const items = [];
    topicUids.forEach((uid) => {
        const q = metaById[String(uid)];
        if (!q || q.type !== 'mcq') return;
        const diff = q.difficulty === 'easy' ? 'easy' : q.difficulty === 'hard' ? 'hard' : 'medium';
        items.push({
            questionId: String(uid),
            uid,
            difficulty: diff,
        });
    });

    const data = { resolvedChapterId, items };
    quickPoolCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + CHAPTERS_CACHE_TTL_MS,
    });
    return data;
};

const buildWarmupPoolCached = async (normalizedSubject, chapterId = null) => {
    const cacheKey = `${normalizedSubject}|${chapterId || '*'}|*|warmup`;
    const cached = quickPoolCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }

    const docs = await loadCurriculumDocsForPool(normalizedSubject, chapterId);
    const topDocs = docs.slice(0, 3);
    const resolvedChapterId = topDocs[0]?._id || chapterId || '__quick__';
    const topicBucketsRaw = [];
    topDocs.forEach((doc) => {
        (doc.topics || []).forEach((t) => {
            if (isBookmarkTopic(t.topic)) return;
            const u = (t.sub_topics || []).flatMap((st) => st.uids || []);
            if (u.length > 0) topicBucketsRaw.push(u.map(Number).filter(Number.isFinite));
        });
    });

    const candidateUids = [...new Set(topicBucketsRaw.flat())];
    const metaById = await fetchQuestionMetaByUIDs(normalizedSubject, candidateUids);
    const easyBuckets = topicBucketsRaw
        .map((b) => b.filter((uid) => metaById[String(uid)]?.type === 'mcq' && metaById[String(uid)]?.difficulty === 'easy'))
        .filter((b) => b.length > 0);
    const fallbackBuckets = topicBucketsRaw
        .map((b) =>
            b.filter((uid) => {
                const q = metaById[String(uid)];
                return q?.type === 'mcq' && (q.difficulty === 'easy' || q.difficulty === 'medium' || !q.difficulty);
            })
        )
        .filter((b) => b.length > 0);

    const data = { resolvedChapterId, easyBuckets, fallbackBuckets };
    quickPoolCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + CHAPTERS_CACHE_TTL_MS,
    });
    return data;
};

exports.getPyqFacets = async (req, res) => {
    try {
        const normalizedSubject = String(req.params.subject || '').toLowerCase();
        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        const examFilter = req.query?.exam ? normalizeExamName(req.query.exam) : null;
        const userId = getUserId(req);

        let globalEntry = pyqFacetsCache.get(normalizedSubject);
        let poolItems;
        if (globalEntry && globalEntry.expiresAt > Date.now()) {
            poolItems = globalEntry.items;
        } else {
            const { items } = await buildPyqPoolCached(normalizedSubject, null, null);
            poolItems = items;
            pyqFacetsCache.set(normalizedSubject, {
                items: poolItems,
                expiresAt: Date.now() + CHAPTERS_CACHE_TTL_MS,
            });
        }
        // Optional chapter scope: a source doc (chapterId) and/or a chapter/topic name (merged chapters).
        const scopeChapterId = req.query?.chapterId && req.query.chapterId !== '__quick__' ? String(req.query.chapterId) : null;
        const scopeTopic = req.query?.topic ? String(req.query.topic) : null;
        if (scopeChapterId || scopeTopic) {
            const scoped = await buildPyqPoolCached(normalizedSubject, scopeChapterId, scopeTopic);
            poolItems = scoped.items;
        }

        const ledgerMap = await fetchLedgerMap(
            userId,
            normalizedSubject,
            poolItems.map((i) => i.questionId)
        );

        const examStats = new Map();
        const yearStats = new Map();
        const yearsByExamMap = new Map(); // exam -> Map(year -> stats), so the client never refetches on exam change
        const summary = { total: 0, new: 0, wrong: 0 };

        poolItems.forEach((item) => {
            const row = ledgerMap[item.questionId];
            const isNew = !row;
            const isWrong = isLedgerRowWrong(row);

            if (item.exam) {
                const prev = examStats.get(item.exam) || { count: 0, new: 0, wrong: 0 };
                prev.count += 1;
                if (isNew) prev.new += 1;
                if (isWrong) prev.wrong += 1;
                examStats.set(item.exam, prev);
            }

            if (item.exam && item.year) {
                const perExam = yearsByExamMap.get(item.exam) || new Map();
                const prevE = perExam.get(item.year) || { count: 0, new: 0, wrong: 0 };
                prevE.count += 1;
                if (isNew) prevE.new += 1;
                if (isWrong) prevE.wrong += 1;
                perExam.set(item.year, prevE);
                yearsByExamMap.set(item.exam, perExam);
            }

            if (examFilter && (!item.exam || item.exam.toUpperCase() !== examFilter.toUpperCase())) {
                return;
            }

            summary.total += 1;
            if (isNew) summary.new += 1;
            if (isWrong) summary.wrong += 1;

            if (item.year) {
                const prevY = yearStats.get(item.year) || { count: 0, new: 0, wrong: 0 };
                prevY.count += 1;
                if (isNew) prevY.new += 1;
                if (isWrong) prevY.wrong += 1;
                yearStats.set(item.year, prevY);
            }
        });

        const exams = [...examStats.entries()]
            .map(([name, s]) => ({ name, count: s.count, new: s.new, wrong: s.wrong }))
            .sort((a, b) => b.count - a.count);
        const years = [...yearStats.entries()]
            .map(([year, s]) => ({ year, count: s.count, new: s.new, wrong: s.wrong }))
            .sort((a, b) => b.year - a.year);

        const yearsByExam = {};
        yearsByExamMap.forEach((perExam, exam) => {
            yearsByExam[exam] = [...perExam.entries()]
                .map(([year, st]) => ({ year, count: st.count, new: st.new, wrong: st.wrong }))
                .sort((a, b) => b.year - a.year);
        });

        return res.json({ success: true, data: { exams, years, yearsByExam, summary } });
    } catch (err) {
        console.error('getPyqFacets error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};

exports.quickStartCurriculumRun = async (req, res) => {
    try {
        const {
            subject,
            kind,
            count,
            chapterId,
            topic,
            filters = {},
            freshness,
        } = req.body || {};

        const normalizedSubject = String(subject || '').toLowerCase();
        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        const VALID_KINDS = ['warmup', 'weak_fix', 'pyq', 'difficulty'];
        if (!VALID_KINDS.includes(kind)) {
            return res.status(400).json({
                success: false,
                error: `Invalid kind. Must be one of: ${VALID_KINDS.join(', ')}`,
            });
        }

        const normalizedFreshness = ['fresh', 'wrong', 'any'].includes(freshness) ? freshness : 'fresh';
        const COUNT_LIMITS = {
            warmup: { default: 10, max: 20 },
            weak_fix: { default: 10, max: 25 },
            pyq: { default: 30, max: 50 },
            difficulty: { default: 20, max: 50 },
        };
        const limits = COUNT_LIMITS[kind];
        const parsedCount = Number(count);
        const targetCount = Number.isFinite(parsedCount) && parsedCount > 0
            ? Math.min(limits.max, Math.max(1, Math.floor(parsedCount)))
            : limits.default;

        const normalizedQuickMeta = {
            kind,
            filters: {
                difficulty: filters?.difficulty ? String(filters.difficulty).toLowerCase() : null,
                pyqYear: filters?.pyqYear ? Number(filters.pyqYear) : null,
                pyqExam: filters?.pyqExam ? normalizeExamName(filters.pyqExam) : null,
                onlyPyq: Boolean(filters?.onlyPyq),
            },
            topic: topic ? String(topic) : null,
            chapterId: chapterId && chapterId !== '__quick__' ? String(chapterId) : null,
            count: targetCount,
            freshness: normalizedFreshness,
        };

        const userId = getUserId(req);
        const now = nowUtc();
        const sixtySecondsAgo = new Date(now.getTime() - 60 * 1000);

        const [, idempotentRun, inProgressUids] = await Promise.all([
            expireStaleRuns(userId),
            ImportedCurriculumQuizRun.findOne({
                userId,
                subject: normalizedSubject,
                isQuickRun: true,
                status: 'in_progress',
                attemptedQuestions: 0,
                startedAt: { $gte: sixtySecondsAgo },
                expiresAt: { $gt: now },
                'quickMeta.kind': kind,
                'quickMeta.topic': normalizedQuickMeta.topic,
                'quickMeta.chapterId': normalizedQuickMeta.chapterId,
                'quickMeta.freshness': normalizedFreshness,
                'quickMeta.filters.difficulty': normalizedQuickMeta.filters.difficulty,
                'quickMeta.filters.pyqYear': normalizedQuickMeta.filters.pyqYear,
                'quickMeta.filters.pyqExam': normalizedQuickMeta.filters.pyqExam,
            }),
            fetchInProgressUidSet(userId, normalizedSubject, now),
        ]);

        if (idempotentRun) {
            const questions = mapImportedQuestionsForLanguage(
                await getImportedQuestionsByUIDs(idempotentRun.uids || [], idempotentRun.subject),
                getPreferredLanguage(req)
            );
            return res.status(200).json({
                success: true,
                data: {
                    resumed: true,
                    exhausted: false,
                    run: serializeRun(idempotentRun),
                    questions,
                    pool: null,
                    round: 1,
                },
            });
        }

        let selection = {
            selectedUids: [],
            pool: {
                total: 0,
                new: 0,
                wrong: 0,
                done: 0,
                served: { new: 0, wrong: 0, done: 0 },
                freshness: normalizedFreshness,
                exhausted: false,
            },
            round: 1,
        };
        let resolvedChapterId = normalizedQuickMeta.chapterId || '__quick__';
        let resolvedTopic = normalizedQuickMeta.topic || 'Quick Practice';
        let resolvedSubTopic = 'Quick Practice';

        if (kind === 'warmup') {
            const warmupPool = await buildWarmupPoolCached(normalizedSubject, normalizedQuickMeta.chapterId);
            resolvedChapterId = warmupPool.resolvedChapterId;
            const buckets = warmupPool.easyBuckets.flat().length >= targetCount
                ? warmupPool.easyBuckets
                : warmupPool.fallbackBuckets;
            const candidateUids = buckets.flat();
            const ledgerMap = await fetchLedgerMap(userId, normalizedSubject, candidateUids);
            selection = selectQuickStartUids({
                candidateUids,
                ledgerByQuestionId: ledgerMap,
                count: targetCount,
                freshness: normalizedFreshness,
                excludeUids: inProgressUids,
                now,
            });
            if (normalizedFreshness === 'fresh' && selection.pool.new >= targetCount) {
                const newBuckets = buckets
                    .slice(0, 3)
                    .map((b) => b.filter((uid) => !inProgressUids.has(String(uid)) && !ledgerMap[String(uid)]))
                    .filter((b) => b.length > 0);
                if (newBuckets.length > 1) {
                    const spread = pickSpreadUids(newBuckets, targetCount);
                    if (spread.length > 0) {
                        selection.selectedUids = spread;
                        selection.pool.served = { new: spread.length, wrong: 0, done: 0 };
                    }
                }
            }
            resolvedTopic = 'Quick Practice';
            resolvedSubTopic = 'Quick warm-up';
        } else if (kind === 'weak_fix') {
            const topicPool = await buildTopicPoolCached(
                normalizedSubject,
                normalizedQuickMeta.chapterId,
                normalizedQuickMeta.topic,
                'weak_fix'
            );
            resolvedChapterId = topicPool.resolvedChapterId;
            const topicUids = topicPool.items.map((i) => i.uid);
            const topicUidSet = new Set(topicUids);

            const ledgerMap = await fetchLedgerMap(userId, normalizedSubject, topicUids);
            const cooldownMs = 24 * 60 * 60 * 1000;
            const ledgerWrongPastCooldown = topicUids.filter((uid) => {
                if (inProgressUids.has(String(uid))) return false;
                const row = ledgerMap[String(uid)];
                if (!isLedgerRowWrong(row)) return false;
                const ts = row.lastSeenAt ? new Date(row.lastSeenAt).getTime() : 0;
                return !ts || now.getTime() - ts > cooldownMs;
            });

            let fallbackWrong = [];
            let fallbackTopicName = null;
            if (ledgerWrongPastCooldown.length === 0) {
                const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
                const runQuery = {
                    userId,
                    subject: normalizedSubject,
                    status: 'submitted',
                    submittedAt: { $gte: fourteenDaysAgo },
                };
                if (normalizedQuickMeta.topic) runQuery.topic = normalizedQuickMeta.topic;
                const weakRuns = await ImportedCurriculumQuizRun.find(
                    runQuery,
                    { wrongUids: 1, topic: 1 }
                )
                    .sort({ percentage: 1, submittedAt: -1 })
                    .limit(5)
                    .lean();
                fallbackTopicName = weakRuns[0]?.topic || null;
                const seenW = new Set();
                weakRuns.forEach((r) => {
                    (r.wrongUids || []).forEach((u) => {
                        const num = Number(u);
                        if (Number.isFinite(num) && !seenW.has(num) && !inProgressUids.has(String(num))) {
                            if (topicUidSet.size === 0 || topicUidSet.has(num)) {
                                seenW.add(num);
                                fallbackWrong.push(num);
                            }
                        }
                    });
                });
            }

            const wrongRetryCandidates = ledgerWrongPastCooldown.length > 0 ? ledgerWrongPastCooldown : fallbackWrong;
            const retryUids = shuffleArray(wrongRetryCandidates).slice(0, Math.min(5, targetCount));
            const retryExclude = new Set([...inProgressUids, ...retryUids.map(String)]);
            const remainingTarget = targetCount - retryUids.length;

            let fillSelection = {
                selectedUids: [],
                pool: { total: topicUids.length, new: 0, wrong: 0, done: 0, served: { new: 0, wrong: 0, done: 0 }, freshness: normalizedFreshness, exhausted: false },
                round: 1,
            };
            if (remainingTarget > 0) {
                const nonHardUids = topicPool.items.filter((i) => i.difficulty !== 'hard').map((i) => i.uid);
                const fillPool = nonHardUids.length >= remainingTarget ? nonHardUids : topicUids;
                fillSelection = selectQuickStartUids({
                    candidateUids: fillPool,
                    ledgerByQuestionId: ledgerMap,
                    count: remainingTarget,
                    freshness: normalizedFreshness,
                    excludeUids: retryExclude,
                    now,
                });
                if (fillSelection.selectedUids.length === 0 && fillSelection.pool.total > 0) {
                    fillSelection = selectQuickStartUids({
                        candidateUids: fillPool,
                        ledgerByQuestionId: ledgerMap,
                        count: remainingTarget,
                        freshness: 'any',
                        excludeUids: retryExclude,
                        now,
                    });
                }
            }

            const combinedUids = [...retryUids, ...fillSelection.selectedUids];
            const fullPoolStats = selectQuickStartUids({
                candidateUids: topicUids,
                ledgerByQuestionId: ledgerMap,
                count: targetCount,
                freshness: normalizedFreshness,
                excludeUids: inProgressUids,
                now,
            });

            selection = {
                selectedUids: combinedUids,
                pool: {
                    ...fullPoolStats.pool,
                    served: {
                        new: fillSelection.pool.served.new,
                        wrong: retryUids.length + fillSelection.pool.served.wrong,
                        done: fillSelection.pool.served.done,
                    },
                    exhausted: combinedUids.length === 0 && fullPoolStats.pool.exhausted,
                },
                round: fullPoolStats.round,
            };
            resolvedTopic = normalizedQuickMeta.topic || fallbackTopicName || 'Quick Practice';
            resolvedSubTopic = normalizedQuickMeta.topic ? `Fix: ${normalizedQuickMeta.topic}` : 'Fix weak topics';
        } else if (kind === 'pyq') {
            const pyqPool = await buildPyqPoolCached(
                normalizedSubject,
                normalizedQuickMeta.chapterId,
                normalizedQuickMeta.topic
            );
            resolvedChapterId = pyqPool.resolvedChapterId;

            const filterExam = normalizedQuickMeta.filters.pyqExam
                ? normalizedQuickMeta.filters.pyqExam.toUpperCase()
                : null;
            const filterYear = normalizedQuickMeta.filters.pyqYear;

            const matchingUids = pyqPool.items
                .filter((item) => {
                    if (filterExam && (!item.exam || item.exam.toUpperCase() !== filterExam)) return false;
                    if (filterYear && item.year !== filterYear) return false;
                    return true;
                })
                .map((item) => item.uid);

            const ledgerMap = await fetchLedgerMap(userId, normalizedSubject, matchingUids);
            selection = selectQuickStartUids({
                candidateUids: matchingUids,
                ledgerByQuestionId: ledgerMap,
                count: targetCount,
                freshness: normalizedFreshness,
                excludeUids: inProgressUids,
                now,
            });

            const titleParts = [normalizedQuickMeta.filters.pyqExam, filterYear, 'PYQs'].filter(Boolean).join(' ');
            resolvedSubTopic = normalizedQuickMeta.topic ? `${titleParts} · ${normalizedQuickMeta.topic}` : titleParts;
        } else if (kind === 'difficulty') {
            const topicPool = await buildTopicPoolCached(
                normalizedSubject,
                normalizedQuickMeta.chapterId,
                normalizedQuickMeta.topic,
                'difficulty'
            );
            resolvedChapterId = topicPool.resolvedChapterId;
            const tier = normalizedQuickMeta.filters.difficulty || 'medium';

            if (tier === 'mixed') {
                const tiers = { easy: [], medium: [], hard: [] };
                topicPool.items.forEach((item) => {
                    tiers[item.difficulty].push(item.uid);
                });
                const ledgerMap = await fetchLedgerMap(
                    userId,
                    normalizedSubject,
                    topicPool.items.map((i) => i.uid)
                );
                selection = selectMixedDifficultyUids({
                    tiers,
                    ledgerByQuestionId: ledgerMap,
                    count: targetCount,
                    freshness: normalizedFreshness,
                    excludeUids: inProgressUids,
                    now,
                });
            } else {
                const matchingUids = topicPool.items
                    .filter((item) => item.difficulty === tier)
                    .map((item) => item.uid);
                const ledgerMap = await fetchLedgerMap(userId, normalizedSubject, matchingUids);
                selection = selectQuickStartUids({
                    candidateUids: matchingUids,
                    ledgerByQuestionId: ledgerMap,
                    count: targetCount,
                    freshness: normalizedFreshness,
                    excludeUids: inProgressUids,
                    now,
                });
            }
            const tierLabel = tier.charAt(0).toUpperCase() + tier.slice(1);
            resolvedSubTopic = `${normalizedQuickMeta.topic || normalizedQuickMeta.chapterId || 'Practice'} · ${tierLabel}`;
        }

        if (selection.pool.total === 0 || (normalizedFreshness === 'wrong' && selection.selectedUids.length === 0)) {
            const filterSummary = [
                normalizedQuickMeta.filters.pyqExam,
                normalizedQuickMeta.filters.pyqYear,
                normalizedQuickMeta.filters.difficulty,
                normalizedQuickMeta.topic,
            ]
                .filter(Boolean)
                .join(' ');
            return res.status(404).json({
                success: false,
                code: 'NO_MATCH',
                error: filterSummary
                    ? `No matching questions found for ${filterSummary} in ${normalizedSubject}.`
                    : 'No matching questions found for this selection.',
                pool: selection.pool,
            });
        }

        if (normalizedFreshness === 'fresh' && selection.pool.new === 0 && selection.selectedUids.length === 0) {
            return res.status(200).json({
                success: true,
                data: {
                    resumed: false,
                    exhausted: true,
                    run: null,
                    questions: [],
                    pool: selection.pool,
                    round: selection.round,
                },
            });
        }

        if (selection.selectedUids.length === 0) {
            return res.status(404).json({
                success: false,
                code: 'NO_MATCH',
                error: 'No matching questions found for this selection.',
                pool: selection.pool,
            });
        }

        const totalQuestions = selection.selectedUids.length;
        const run = await ImportedCurriculumQuizRun.create({
            userId,
            subject: normalizedSubject,
            chapterId: String(resolvedChapterId),
            topic: String(resolvedTopic),
            subTopic: String(resolvedSubTopic),
            mode: 'test',
            uids: selection.selectedUids,
            status: 'in_progress',
            isQuickRun: true,
            quickMeta: normalizedQuickMeta,
            currentIndex: 0,
            answers: sanitizeAnswers([], totalQuestions),
            questionTimes: sanitizeTimes([], totalQuestions),
            attemptedQuestions: 0,
            elapsedSeconds: 0,
            remainingSeconds: totalQuestions * 90,
            resumeCount: 0,
            maxResumes: 1,
            totalQuestions,
            startedAt: now,
            lastActivityAt: now,
            expiresAt: addHours(now, RUN_EXPIRY_HOURS),
        });

        const questions = mapImportedQuestionsForLanguage(
            await getImportedQuestionsByUIDs(run.uids || [], run.subject),
            getPreferredLanguage(req)
        );

        return res.status(200).json({
            success: true,
            data: {
                resumed: false,
                exhausted: selection.pool.exhausted,
                run: serializeRun(run),
                questions,
                pool: selection.pool,
                round: selection.round,
            },
        });
    } catch (err) {
        console.error('quickStartCurriculumRun error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};

exports.getAllChapters = async (req, res) => {
    try {
        const normalizedSubject = String(req.params.subject || '').toLowerCase();
        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        const cached = chaptersCache.get(normalizedSubject);
        if (cached && cached.expiresAt > Date.now()) {
            return res.json({ success: true, count: cached.data.length, data: cached.data });
        }

        const rawChapters = await ImportedCurriculum.find(
            { subject: normalizedSubject, isHidden: { $ne: true } },
            {
                _id: 1,
                subject: 1,
                type: 1,
                isHidden: 1,
                order: 1,
                toppersEssentials: 1,
                'topics.topic': 1,
                'topics.sub_topics.uids': 1,
            }
        ).sort({ order: 1 }).lean();

        rawChapters.sort(compareSources(normalizedSubject));

        const chapters = rawChapters.map((doc, index) => {
            const { question_count, topic_count } = docStats(doc.topics || []);
            const { topics: _ignoredTopics, ...rest } = doc;
            return {
                ...rest,
                rawOrder: doc.order,
                order: index,
                question_count,
                topic_count,
            };
        });

        chaptersCache.set(normalizedSubject, {
            data: chapters,
            expiresAt: Date.now() + CHAPTERS_CACHE_TTL_MS,
        });

        res.json({ success: true, count: chapters.length, data: chapters });
    } catch (err) {
        console.error('getAllChapters error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



const formatChapterDisplayTitle = (value = '') =>
    String(value || '')
        .replace(/\bWITH\s+VIDEOS?\b/gi, '')
        .replace(/\bLECTURE\s+VIDEOS?\b/gi, 'LECTURE')
        .replace(/\bVIDEOS?\b/gi, '')
        .replace(/\bPYQ\s+PYQ\b/gi, 'PYQ')
        .replace(/\s+/g, ' ')
        .trim();

const normalizeChapterMatchKey = (value = '') =>
    String(value || '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/prpoerties|promerties/g, 'properties')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word))
        .join(' ');

exports.getChapterQbank = async (req, res) => {
    try {
        const { subject } = req.params;
        const normalizedSubject = String(subject || '').toLowerCase();
        const chapterName = String(req.query.chapterName || '').trim();

        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        if (!chapterName) {
            return res.status(400).json({
                success: false,
                error: 'chapterName query parameter is required',
            });
        }

        const targetKey = normalizeChapterMatchKey(chapterName);
        if (!targetKey) {
            return res.json({ success: true, chapterName, data: [] });
        }

        const docs = await ImportedCurriculum.find(
            { subject: normalizedSubject, isHidden: { $ne: true } },
            { _id: 1, order: 1, 'topics.topic': 1, 'topics.sub_topics.subTopic': 1, 'topics.sub_topics.uids': 1 }
        ).sort({ order: 1 }).lean();

        docs.sort(compareSources(normalizedSubject));

        const matches = [];
        for (const doc of docs) {
            for (const t of doc.topics || []) {
                if (normalizeChapterMatchKey(t.topic) === targetKey) {
                    const stats = topicStats(t);
                    if (stats.question_count === 0) continue;
                    matches.push({
                        curriculumChapterId: doc._id,
                        topic: t.topic,
                        displayTitle: formatChapterDisplayTitle(doc._id),
                        sub_topics: (t.sub_topics || []).map((st) => ({ subTopic: st.subTopic })),
                        ...stats,
                        source_priority: getSourcePriority(normalizedSubject, doc._id),
                    });
                }
            }
        }

        const nonBookmarkMatches = matches.filter((m) => !m.is_bookmark);
        const summary = {
            source_count: nonBookmarkMatches.length,
            question_count: nonBookmarkMatches.reduce((sum, m) => sum + m.question_count, 0),
        };

        res.json({ success: true, chapterName, summary, data: matches });
    } catch (err) {
        console.error('getChapterQbank error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.getTopicsByChapter = async (req, res) => {
    try {
        const { subject, chapterId } = req.params;

        const chapter = await ImportedCurriculum.findOne(
            { _id: chapterId, subject: subject.toLowerCase() },
            { 'topics.topic': 1, 'topics.sub_topics.subTopic': 1, 'topics.sub_topics.uids': 1, toppersEssentials: 1 }
        ).lean();

        if (!chapter) {
            return res.status(404).json({ success: false, error: 'Chapter not found' });
        }

        const rawTopics = chapter.topics || [];
        const normalizedSubject = String(subject || '').toLowerCase();
        const userId = getUserId(req);
        const diffCacheKey = `${normalizedSubject}|${chapterId}`;
        let topicDiffMap = difficultyCache.get(diffCacheKey);
        if (!topicDiffMap || topicDiffMap.expiresAt <= Date.now()) {
            const allChapterUids = rawTopics.flatMap((t) =>
                (t.sub_topics || []).flatMap((st) => st.uids || [])
            );
            const metaById = await fetchQuestionMetaByUIDs(normalizedSubject, allChapterUids);
            const countsMap = {};
            rawTopics.forEach((t) => {
                const tUids = (t.sub_topics || []).flatMap((st) => st.uids || []);
                countsMap[t.topic] = computeDifficultyCounts(tUids, metaById);
            });
            topicDiffMap = { countsMap, metaById, allChapterUids, expiresAt: Date.now() + CHAPTERS_CACHE_TTL_MS };
            difficultyCache.set(diffCacheKey, topicDiffMap);
        }

        const ledgerMap = await fetchLedgerMap(userId, normalizedSubject, topicDiffMap.allChapterUids || []);

        const { question_count, topic_count } = docStats(rawTopics);
        const mappedTopics = rawTopics
            .map((t, idx) => {
                const tUids = (t.sub_topics || []).flatMap((st) => st.uids || []);
                const breakdown = topicDiffMap.metaById
                    ? computeDifficultyBreakdown(tUids, topicDiffMap.metaById, ledgerMap)
                    : { total: topicDiffMap.countsMap[t.topic] || { easy: 0, medium: 0, hard: 0 }, new: { easy: 0, medium: 0, hard: 0 }, wrong: { easy: 0, medium: 0, hard: 0 } };
                return {
                    idx,
                    topic: t.topic,
                    sub_topics: (t.sub_topics || []).map((st) => ({ subTopic: st.subTopic })),
                    // Null difficulty is counted under 'medium'
                    difficulty_counts: topicDiffMap.countsMap[t.topic] || breakdown.total,
                    difficulty_new: breakdown.new,
                    difficulty_wrong: breakdown.wrong,
                    ...topicStats(t),
                };
            })
            .sort((a, b) => Number(a.is_bookmark) - Number(b.is_bookmark) || a.idx - b.idx)
            .map(({ idx: _idx, ...rest }) => rest);

        res.json({
            success: true,
            chapterId,
            toppersEssentials: chapter.toppersEssentials,
            question_count,
            topic_count,
            data: mappedTopics,
        });
    } catch (err) {
        console.error('getTopicsByChapter error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.getSubTopics = async (req, res) => {
    try {
        const { subject, chapterId } = req.params;
        const topicName = req.query.topic;
        const view = String(req.query.view || '').toLowerCase();
        const normalizedSubject = String(subject || '').toLowerCase();

        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        const chapter = await ImportedCurriculum.findOne({ _id: chapterId, subject: normalizedSubject }).lean();
        if (!chapter) {
            return res.status(404).json({ success: false, error: 'Chapter not found' });
        }

        let topics = chapter.topics;
        if (topicName) {
            topics = topics.filter((t) => t.topic.toLowerCase() === String(topicName).toLowerCase());
            if (topics.length === 0) {
                return res.status(404).json({ success: false, error: 'Topic not found' });
            }
        }

        const userId = getUserId(req);
        await expireStaleRuns(userId);

        const attempts = await ImportedSubtopicAttempt.find(
            {
                userId,
                subject: normalizedSubject,
                chapterId: String(chapterId),
            },
            { topic: 1, subTopic: 1, percentage: 1, attemptedAt: 1 }
        ).sort({ attemptedAt: -1 }).lean();

        const progressMap = {};
        attempts.forEach((attempt) => {
            const key = makeProgressKey(attempt.topic, attempt.subTopic);
            if (!progressMap[key]) {
                progressMap[key] = {
                    hasTaken: true,
                    attempts: 0,
                    bestScore: 0,
                    lastScore: Number(attempt.percentage || 0),
                    lastAttemptAt: attempt.attemptedAt || null,
                };
            }
            progressMap[key].attempts += 1;
            progressMap[key].bestScore = Math.max(
                Number(progressMap[key].bestScore || 0),
                Number(attempt.percentage || 0)
            );
        });

        const activeRuns = await ImportedCurriculumQuizRun.find(
            {
                userId,
                subject: normalizedSubject,
                chapterId: String(chapterId),
                status: 'in_progress',
            },
            {
                topic: 1,
                subTopic: 1,
                mode: 1,
                attemptedQuestions: 1,
                totalQuestions: 1,
                lastActivityAt: 1,
                expiresAt: 1,
                resumeCount: 1,
                maxResumes: 1,
                uids: 1,
            }
        ).lean();

        const activeRunMap = {};
        activeRuns.forEach((run) => {
            const key = makeProgressKey(run.topic, run.subTopic);
            if (!activeRunMap[key]) {
                activeRunMap[key] = { practice: null, test: null };
            }
            activeRunMap[key][run.mode === 'test' ? 'test' : 'practice'] = {
                runId: String(run._id),
                mode: run.mode,
                attemptedQuestions: Number(run.attemptedQuestions || 0),
                totalQuestions: Number(run.totalQuestions || (run.uids || []).length || 0),
                lastActivityAt: run.lastActivityAt || null,
                expiresAt: run.expiresAt || null,
                resumeRemaining: Math.max(0, Number(run.maxResumes || 0) - Number(run.resumeCount || 0)),
            };
        });

        const topicUnits = topics.map((t) => ({
            topic: t.topic,
            units: view === 'sets' ? buildPracticeSets(t.sub_topics) : t.sub_topics,
        }));

        const allUids = [
            ...new Set(
                topicUnits.flatMap((t) =>
                    t.units.flatMap((st) => (Array.isArray(st.uids) ? st.uids : []))
                )
            ),
        ].map(String);
        const [metaById, ledgerMap] = await Promise.all([
            fetchQuestionMetaByUIDs(normalizedSubject, allUids),
            fetchLedgerMap(userId, normalizedSubject, allUids),
        ]);
        const typeById = {};
        Object.entries(metaById).forEach(([key, doc]) => {
            typeById[key] = doc.type || 'mcq';
        });

        const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

        const result = topicUnits.map(({ topic, units }) => {
            const topicUids = units.flatMap((st) => (Array.isArray(st.uids) ? st.uids : []));
            const difficultyBreakdown = computeDifficultyBreakdown(topicUids, metaById, ledgerMap);
            return {
                topic,
                // Null difficulty is counted under 'medium'
                difficulty_counts: difficultyBreakdown.total,
                difficulty_new: difficultyBreakdown.new,
                difficulty_wrong: difficultyBreakdown.wrong,
                sub_topics: units.map((st) => {
                    const progress = progressMap[makeProgressKey(topic, st.subTopic)] || {
                        hasTaken: false,
                        attempts: 0,
                        bestScore: 0,
                        lastScore: 0,
                        lastAttemptAt: null,
                    };
                    const activeRunsByMode = activeRunMap[makeProgressKey(topic, st.subTopic)] || { practice: null, test: null };
                    const activeRun = activeRunsByMode.test || activeRunsByMode.practice || null;
                    const microTopics = st.micro_topics || [st.subTopic];
                    let mcqCount = 0;
                    let flashcardCount = 0;
                    let otherCount = 0;
                    (st.uids || []).forEach((uid) => {
                        const qType = typeById[String(uid)];
                        if (!qType) return;
                        if (qType === 'mcq') mcqCount += 1;
                        else if (qType === 'flashcard') flashcardCount += 1;
                        else otherCount += 1;
                    });
                    const isWeak = Boolean(
                        progress.hasTaken &&
                        Number(progress.lastScore || 0) < 50 &&
                        progress.lastAttemptAt &&
                        new Date(progress.lastAttemptAt) >= fourteenDaysAgo
                    );

                    return {
                        subTopic: st.subTopic,
                        uid_count: st.uids.length,
                        hidden_uid_count: (st.hidden_uids || []).length,
                        uids: st.uids,
                        hidden_uids: st.hidden_uids,
                        video: st.video,
                        notes: st.notes,
                        kind: st.kind || 'single',
                        micro_topics: microTopics,
                        micro_count: microTopics.length,
                        mcq_count: mcqCount,
                        flashcard_count: flashcardCount,
                        other_count: otherCount,
                        weak: isWeak,
                        progress: {
                            hasTaken: Boolean(progress.hasTaken),
                            attempts: Number(progress.attempts || 0),
                            bestScore: Number(progress.bestScore || 0),
                            lastScore: Number(progress.lastScore || 0),
                            lastAttemptAt: progress.lastAttemptAt || null,
                            completed: Number(progress.bestScore || 0) >= 60,
                        },
                        activeRun,
                        activeRuns: activeRunsByMode,
                    };
                }),
            };
        });

        res.json({ success: true, chapterId, toppersEssentials: chapter.toppersEssentials, data: result });
    } catch (err) {
        console.error('getSubTopics error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.startCurriculumRun = async (req, res) => {
    try {
        const {
            subject,
            chapterId,
            topic,
            subTopic,
            mode = 'practice',
            uids = [],
            excludeTypes = [],
        } = req.body || {};

        const normalizedSubject = String(subject || '').toLowerCase();
        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({ success: false, error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}` });
        }

        const normalizedChapterId = String(chapterId || '').trim();
        const normalizedTopic = String(topic || '').trim();
        const normalizedSubTopic = String(subTopic || '').trim();
        const normalizedMode = mode === 'test' ? 'test' : 'practice';
        let uidList = Array.isArray(uids) ? uids.map((u) => Number(u)).filter(Number.isFinite) : [];

        if (!normalizedChapterId || !normalizedTopic || !normalizedSubTopic) {
            return res.status(400).json({ success: false, error: 'chapterId, topic and subTopic are required' });
        }
        if (uidList.length === 0) {
            return res.status(400).json({ success: false, error: 'uids are required to start a run' });
        }

        if (Array.isArray(excludeTypes) && excludeTypes.length > 0) {
            const excludedSet = new Set(excludeTypes.map((t) => String(t).toLowerCase()));
            const metaById = await fetchQuestionMetaByUIDs(normalizedSubject, uidList);
            uidList = uidList.filter((uid) => {
                const qType = String(metaById[String(uid)]?.type || 'mcq').toLowerCase();
                return !excludedSet.has(qType);
            });
            if (uidList.length === 0) {
                return res.status(400).json({ success: false, error: 'No eligible questions found after filtering' });
            }
        }

        const userId = getUserId(req);
        await expireStaleRuns(userId);

        let existing = await ImportedCurriculumQuizRun.findOne({
            userId,
            subject: normalizedSubject,
            chapterId: normalizedChapterId,
            topic: normalizedTopic,
            subTopic: normalizedSubTopic,
            mode: normalizedMode,
            status: 'in_progress',
        });

        const now = nowUtc();
        let resumed = false;

        if (existing) {
            if (normalizedMode === 'test' && Number(existing.attemptedQuestions || 0) > 0) {
                if (Number(existing.resumeCount || 0) >= Number(existing.maxResumes || 0)) {
                    existing.status = 'abandoned';
                    existing.abandonedAt = now;
                    existing.lastActivityAt = now;
                    await existing.save();
                    existing = null;
                } else {
                    existing.resumeCount = Number(existing.resumeCount || 0) + 1;
                    existing.lastActivityAt = now;
                    existing.expiresAt = addHours(now, RUN_EXPIRY_HOURS);
                    await existing.save();
                    resumed = true;
                }
            } else {
                existing.lastActivityAt = now;
                existing.expiresAt = addHours(now, RUN_EXPIRY_HOURS);
                await existing.save();
                resumed = Number(existing.attemptedQuestions || 0) > 0;
            }
        }

        const totalQuestions = uidList.length;
        let run = existing;
        if (!run) {
            run = await ImportedCurriculumQuizRun.create({
                userId,
                subject: normalizedSubject,
                chapterId: normalizedChapterId,
                topic: normalizedTopic,
                subTopic: normalizedSubTopic,
                mode: normalizedMode,
                uids: uidList,
                status: 'in_progress',
                currentIndex: 0,
                answers: sanitizeAnswers([], totalQuestions),
                questionTimes: sanitizeTimes([], totalQuestions),
                attemptedQuestions: 0,
                elapsedSeconds: 0,
                remainingSeconds: normalizedMode === 'test' ? totalQuestions * 90 : null,
                resumeCount: 0,
                maxResumes: normalizedMode === 'test' ? 1 : 999,
                totalQuestions,
                startedAt: now,
                lastActivityAt: now,
                expiresAt: addHours(now, RUN_EXPIRY_HOURS),
            });
        }

        const questions = mapImportedQuestionsForLanguage(
            await getImportedQuestionsByUIDs(run.uids || [], run.subject),
            getPreferredLanguage(req)
        );
        res.status(200).json({
            success: true,
            data: {
                resumed,
                run: serializeRun(run),
                questions,
            },
        });
    } catch (err) {
        console.error('startCurriculumRun error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.getCurriculumRun = async (req, res) => {
    try {
        const userId = getUserId(req);
        await expireStaleRuns(userId);
        const run = await ImportedCurriculumQuizRun.findOne({
            _id: req.params.runId,
            userId,
        });
        if (!run) {
            return res.status(404).json({ success: false, error: 'Run not found' });
        }

        const questions = mapImportedQuestionsForLanguage(
            await getImportedQuestionsByUIDs(run.uids || [], run.subject),
            getPreferredLanguage(req)
        );
        res.status(200).json({
            success: true,
            data: {
                run: serializeRun(run),
                questions,
            },
        });
    } catch (err) {
        console.error('getCurriculumRun error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.updateCurriculumRunProgress = async (req, res) => {
    try {
        const userId = getUserId(req);
        await expireStaleRuns(userId);
        const run = await ImportedCurriculumQuizRun.findOne({
            _id: req.params.runId,
            userId,
            status: 'in_progress',
        });
        if (!run) {
            return res.status(404).json({ success: false, error: 'Active run not found' });
        }

        const total = Number(run.totalQuestions || (run.uids || []).length || 0);
        if (total <= 0) {
            return res.status(400).json({ success: false, error: 'Run has no questions' });
        }

        if (req.body.answers !== undefined) {
            run.answers = sanitizeAnswers(req.body.answers, total);
            run.attemptedQuestions = countAttempted(run.answers);
        }
        if (req.body.questionTimes !== undefined) {
            run.questionTimes = sanitizeTimes(req.body.questionTimes, total);
        }
        if (req.body.currentIndex !== undefined) {
            const idx = Number(req.body.currentIndex);
            run.currentIndex = Number.isFinite(idx) ? Math.max(0, Math.min(total - 1, Math.floor(idx))) : run.currentIndex;
        }
        if (req.body.elapsedSeconds !== undefined) {
            const elapsed = Number(req.body.elapsedSeconds);
            run.elapsedSeconds = Number.isFinite(elapsed) && elapsed > 0 ? Math.floor(elapsed) : 0;
        }
        if (run.mode === 'test' && req.body.remainingSeconds !== undefined) {
            const remaining = Number(req.body.remainingSeconds);
            run.remainingSeconds = Number.isFinite(remaining) ? Math.max(0, Math.floor(remaining)) : run.remainingSeconds;
        }

        run.lastActivityAt = nowUtc();
        run.expiresAt = addHours(run.lastActivityAt, RUN_EXPIRY_HOURS);
        await run.save();

        res.status(200).json({ success: true, data: { run: serializeRun(run) } });
    } catch (err) {
        console.error('updateCurriculumRunProgress error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.abandonCurriculumRun = async (req, res) => {
    try {
        const userId = getUserId(req);
        await expireStaleRuns(userId);
        const run = await ImportedCurriculumQuizRun.findOne({
            _id: req.params.runId,
            userId,
            status: 'in_progress',
        });
        if (!run) {
            return res.status(404).json({ success: false, error: 'Active run not found' });
        }

        run.status = 'abandoned';
        run.abandonedAt = nowUtc();
        run.lastActivityAt = nowUtc();
        await run.save();

        res.status(200).json({ success: true, data: { run: serializeRun(run) } });
    } catch (err) {
        console.error('abandonCurriculumRun error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.submitCurriculumRun = async (req, res) => {
    try {
        const userId = getUserId(req);
        await expireStaleRuns(userId);
        const run = await ImportedCurriculumQuizRun.findOne({
            _id: req.params.runId,
            userId,
            status: 'in_progress',
        });
        if (!run) {
            return res.status(404).json({ success: false, error: 'Active run not found' });
        }

        const total = Number(run.totalQuestions || (run.uids || []).length || 0);
        if (total <= 0) {
            return res.status(400).json({ success: false, error: 'Run has no questions' });
        }

        if (req.body.answers !== undefined) {
            run.answers = sanitizeAnswers(req.body.answers, total);
        }
        if (req.body.questionTimes !== undefined) {
            run.questionTimes = sanitizeTimes(req.body.questionTimes, total);
        }
        run.attemptedQuestions = countAttempted(run.answers);

        if (req.body.elapsedSeconds !== undefined) {
            const elapsed = Number(req.body.elapsedSeconds);
            run.elapsedSeconds = Number.isFinite(elapsed) && elapsed > 0 ? Math.floor(elapsed) : run.elapsedSeconds;
        }
        if (run.mode === 'test' && req.body.remainingSeconds !== undefined) {
            const remaining = Number(req.body.remainingSeconds);
            run.remainingSeconds = Number.isFinite(remaining) ? Math.max(0, Math.floor(remaining)) : run.remainingSeconds;
        }

        const questions = await getImportedQuestionsByUIDs(run.uids || [], run.subject);
        const score = evaluateRunScore(questions, run.answers || []);
        const wrongUids = score.evaluated
            .filter((item) => !item.isCorrect)
            .map((item) => Number(item.questionId))
            .filter(Number.isFinite);

        run.correctAnswers = score.correctAnswers;
        run.totalQuestions = score.totalQuestions;
        run.percentage = score.percentage;
        run.wrongUids = wrongUids;
        run.status = 'submitted';
        run.submittedAt = nowUtc();
        run.lastActivityAt = nowUtc();
        await run.save();

        await ImportedSubtopicAttempt.create({
            userId,
            subject: run.subject,
            chapterId: run.chapterId,
            topic: run.topic,
            subTopic: run.subTopic,
            mode: run.mode,
            totalQuestions: score.totalQuestions,
            correctAnswers: score.correctAnswers,
            percentage: score.percentage,
            timeTaken: Number(run.elapsedSeconds || 0),
            uids: run.uids || [],
            attemptedAt: run.submittedAt,
        });

        let streakInfo = null;
        try {
            const userDoc = await User.findById(userId).select('gamification').lean();
            if (userDoc) {
                const evalRes = evaluateCurriculumStreak(userDoc.gamification || {}, run.attemptedQuestions, run.submittedAt);
                const setOps = {};
                if (evalRes.updated) {
                    setOps['gamification.currentStreak'] = evalRes.currentStreak;
                    setOps['gamification.longestStreak'] = evalRes.longestStreak;
                    setOps['gamification.streakFreezes'] = evalRes.streakFreezes;
                    setOps['gamification.lastStudyDate'] = evalRes.lastStudyDate;
                }
                if (Object.keys(setOps).length) await User.updateOne({ _id: userId }, { $set: setOps });
                streakInfo = {
                    currentStreak: evalRes.currentStreak,
                    longestStreak: evalRes.longestStreak,
                    streakFreezes: evalRes.streakFreezes,
                    streakIncreased: evalRes.streakIncreased,
                    freezeConsumed: evalRes.freezeConsumed,
                    milestoneStreak: evalRes.milestoneStreak,
                };
            }
        } catch (streakErr) {
            console.warn('[submitCurriculumRun] Streak update failed (non-blocking):', streakErr.message);
        }

        let milestone = null;
        try {
            let chapterCompleted = false;
            if (!run.isQuickRun && run.chapterId !== '__quick__') {
                const chapterDoc = await ImportedCurriculum.findOne(
                    { _id: run.chapterId, subject: run.subject },
                    { 'topics.topic': 1, 'topics.sub_topics.subTopic': 1, 'topics.sub_topics.uids': 1 }
                ).lean();
                if (chapterDoc) {
                    const expectedSets = [];
                    (chapterDoc.topics || []).forEach((t) => {
                        if (isBookmarkTopic(t.topic)) return;
                        buildPracticeSets(t.sub_topics || []).forEach((s) => {
                            expectedSets.push(makeProgressKey(t.topic, s.subTopic));
                        });
                    });
                    if (expectedSets.length > 0) {
                        const chapterAttempts = await ImportedSubtopicAttempt.find(
                            { userId, subject: run.subject, chapterId: run.chapterId },
                            { topic: 1, subTopic: 1, percentage: 1 }
                        ).lean();
                        const bestMap = {};
                        chapterAttempts.forEach((a) => {
                            const k = makeProgressKey(a.topic, a.subTopic);
                            bestMap[k] = Math.max(bestMap[k] || 0, Number(a.percentage || 0));
                        });
                        chapterCompleted = expectedSets.every((k) => (bestMap[k] || 0) >= 60);
                    }
                }
            }

            if (chapterCompleted) {
                milestone = { type: 'chapter_complete', label: 'Chapter complete 🎉', shareable: true };
            } else if (streakInfo?.milestoneStreak) {
                milestone = {
                    type: 'streak_milestone',
                    label: `${streakInfo.milestoneStreak}-day streak!`,
                    value: streakInfo.milestoneStreak,
                    shareable: true,
                };
            } else if (score.percentage >= 90) {
                milestone = { type: 'top_score', label: 'Top score!', shareable: true };
            } else {
                const totalCompletedCount = await ImportedSubtopicAttempt.countDocuments({ userId });
                if (totalCompletedCount <= 1) {
                    milestone = { type: 'first_set', label: 'First set done', shareable: false };
                }
            }
        } catch (milestoneErr) {
            console.warn('[submitCurriculumRun] Milestone eval failed (non-blocking):', milestoneErr.message);
        }

        try {
            await enrollQuestionsInNeuronZ(userId, run.uids || [], run.answers || [], {
                subject: run.subject,
                chapterId: run.chapterId,
                topic: run.topic,
                subTopic: run.subTopic,
            });
        } catch (enrollErr) {
            console.warn('[submitCurriculumRun] NeuronZ enroll failed (non-blocking):', enrollErr.message);
        }

        try {
            const seenOps = buildSeenBulkOps(userId, run.subject, score.evaluated, run.submittedAt);
            if (seenOps.length > 0) {
                await QbankSeenQuestion.bulkWrite(seenOps, { ordered: false });
            }
        } catch (seenErr) {
            console.warn('[submitCurriculumRun] QbankSeen write failed (non-blocking):', seenErr.message);
        }

        const UserActivityService = require('../services/userActivityService');
        await UserActivityService.logActivity(userId, 'curriculum_topic_completed', {
            subject: run.subject,
            chapterId: run.chapterId,
            topic: run.topic,
            subTopic: run.subTopic,
            percentage: score.percentage,
            correctAnswers: score.correctAnswers,
            totalQuestions: score.totalQuestions
        });

        res.status(200).json({
            success: true,
            data: {
                run: serializeRun(run),
                wrongUids,
                isQuickRun: Boolean(run.isQuickRun),
                streak: streakInfo,
                milestone,
                summary: {
                    score: score.correctAnswers,
                    total: score.totalQuestions,
                    percentage: score.percentage,
                    subject: run.subject,
                    topic: run.subTopic,
                    chapterLabel: run.chapterId,
                    attemptedAt: run.submittedAt,
                },
            },
        });
    } catch (err) {
        console.error('submitCurriculumRun error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.trackSubTopicAttempt = async (req, res) => {
    try {
        const {
            subject,
            chapterId,
            topic,
            subTopic,
            mode = 'practice',
            totalQuestions,
            correctAnswers,
            timeTaken = 0,
            uids = [],
        } = req.body || {};

        const normalizedSubject = String(subject || '').toLowerCase();
        if (!VALID_SUBJECTS.includes(normalizedSubject)) {
            return res.status(400).json({
                success: false,
                error: `Invalid subject. Must be one of: ${VALID_SUBJECTS.join(', ')}`,
            });
        }

        const normalizedChapterId = String(chapterId || '').trim();
        const normalizedTopic = String(topic || '').trim();
        const normalizedSubTopic = String(subTopic || '').trim();
        if (!normalizedChapterId || !normalizedTopic || !normalizedSubTopic) {
            return res.status(400).json({
                success: false,
                error: 'chapterId, topic and subTopic are required',
            });
        }

        const total = Number(totalQuestions);
        const correct = Number(correctAnswers);
        if (!Number.isFinite(total) || total < 1) {
            return res.status(400).json({ success: false, error: 'totalQuestions must be >= 1' });
        }

        if (!Number.isFinite(correct) || correct < 0 || correct > total) {
            return res.status(400).json({ success: false, error: 'correctAnswers must be between 0 and totalQuestions' });
        }

        const percentage = Math.round((correct / total) * 100);

        const userId = getUserId(req);
        const attempt = await ImportedSubtopicAttempt.create({
            userId,
            subject: normalizedSubject,
            chapterId: normalizedChapterId,
            topic: normalizedTopic,
            subTopic: normalizedSubTopic,
            mode: mode === 'test' ? 'test' : 'practice',
            totalQuestions: total,
            correctAnswers: correct,
            percentage,
            timeTaken: Math.max(0, Number(timeTaken) || 0),
            uids: Array.isArray(uids) ? uids.map(Number).filter(Number.isFinite) : [],
            attemptedAt: new Date(),
        });

        // Ensure curriculum attempts also feed NeuronZ enrollment.
        try {
            const normalizedUids = Array.isArray(uids) ? uids.map(Number).filter(Number.isFinite) : [];
            const syntheticAnswers = normalizedUids.map(() => 0); // mark as attempted for enroll path
            await enrollQuestionsInNeuronZ(userId, normalizedUids, syntheticAnswers, {
                subject: normalizedSubject,
                chapterId: normalizedChapterId,
                topic: normalizedTopic,
                subTopic: normalizedSubTopic,
            });
        } catch (enrollErr) {
            console.warn('[trackSubTopicAttempt] NeuronZ enroll failed (non-blocking):', enrollErr.message);
        }

        res.status(201).json({
            success: true,
            data: {
                id: attempt._id,
                subject: attempt.subject,
                chapterId: attempt.chapterId,
                topic: attempt.topic,
                subTopic: attempt.subTopic,
                mode: attempt.mode,
                totalQuestions: attempt.totalQuestions,
                correctAnswers: attempt.correctAnswers,
                percentage: attempt.percentage,
                attemptedAt: attempt.attemptedAt,
                completed: attempt.percentage >= 60,
            },
        });
    } catch (err) {
        console.error('trackSubTopicAttempt error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



exports.getQuestionsByUIDs = async (req, res) => {
    try {
        const { uids, subject, page = 1, limit = 20 } = req.query;

        if (!subject) {
            return res.status(400).json({
                success: false,
                error: 'Subject parameter is required (Physics, Chemistry, Botany, Zoology)'
            });
        }

        if (!uids) {
            return res.status(400).json({ success: false, error: 'Question UIDs array required' });
        }

        const uidList = String(uids)
            .split(',')
            .map((u) => u.trim())
            .filter(Boolean);

        if (uidList.length === 0) {
            return res.status(400).json({ success: false, error: 'No valid uids provided' });
        }

        const pageNum = Math.max(1, parseInt(page, 10));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10)));
        const skip = (pageNum - 1) * limitNum;
        const paginatedUIDs = uidList.slice(skip, skip + limitNum);

        const questions = await ImportedQuestion.find({
            questionId: { $in: paginatedUIDs.map(String) },
            subject: String(subject).toLowerCase(),
            isActive: true,
        }).lean();

        const questionMap = {};
        questions.forEach((q) => {
            const key = String(q.questionId);
            const prev = questionMap[key];
            if (!prev || (prev.language === 'hi' && q.language !== 'hi')) {
                questionMap[key] = q;
            }
        });
        const ordered = paginatedUIDs.map((uid) => questionMap[String(uid)] || null).filter(Boolean);

        res.json({
            success: true,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total: uidList.length,
                totalPages: Math.ceil(uidList.length / limitNum),
            },
            data: mapImportedQuestionsForLanguage(ordered, getPreferredLanguage(req)),
        });
    } catch (err) {
        console.error('getQuestionsByUIDs error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



// @desc  Log a Toppers Corner resource view
// @route POST /api/v1/curriculum/log-resource
// @access Private
exports.logResource = async (req, res) => {
    try {
        const { chapterId, subject, resourceType, durationSeconds } = req.body;

        if (!chapterId || !resourceType) {
            return res.status(400).json({ success: false, error: 'chapterId and resourceType are required' });
        }

        const validTypes = ['video', 'audio', 'slides', 'mindmap', 'report', 'infographic', 'flashcards'];
        if (!validTypes.includes(resourceType)) {
            return res.status(400).json({ success: false, error: 'Invalid resourceType' });
        }

        await ToppersResourceLog.create({
            userId: req.user._id,
            chapterId,
            subject: subject || undefined,
            resourceType,
            durationSeconds: Math.max(0, Number(durationSeconds) || 0),
            viewedAt: new Date(),
        });

        res.status(201).json({ success: true });
    } catch (err) {
        console.error('logResource error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



// @desc  Toggle like/dislike for a Toppers Corner resource
// @route POST /api/v1/curriculum/toggle-reaction
// @access Private
exports.toggleResourceReaction = async (req, res) => {
    try {
        const { chapterId, resourceType, reaction } = req.body;

        if (!chapterId || !resourceType || !reaction) {
            return res.status(400).json({ success: false, error: 'chapterId, resourceType, and reaction are required' });
        }

        const validTypes = ['video', 'audio', 'slides', 'infographic', 'report', 'mindmap', 'flashcards'];
        if (!validTypes.includes(resourceType)) {
            return res.status(400).json({ success: false, error: 'Invalid resourceType' });
        }

        const validReactions = ['like', 'dislike', 'none'];
        if (!validReactions.includes(reaction)) {
            return res.status(400).json({ success: false, error: 'Invalid reaction' });
        }

        await ToppersResourceReaction.findOneAndUpdate(
            { userId: req.user._id, chapterId, resourceType },
            { reaction },
            { upsert: true, new: true }
        );

        res.status(200).json({ success: true });
    } catch (err) {
        console.error('toggleResourceReaction error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};



// @desc  Get aggregated reactions and current user's reactions for a chapter
// @route GET /api/v1/curriculum/reactions/:chapterId
// @access Private
exports.getResourceReactions = async (req, res) => {
    try {
        const { chapterId } = req.params;

        // Aggregate total likes and dislikes for the chapter
        const aggregated = await ToppersResourceReaction.aggregate([
            { $match: { chapterId } },
            {
                $group: {
                    _id: '$resourceType',
                    likes: { $sum: { $cond: [{ $eq: ['$reaction', 'like'] }, 1, 0] } },
                    dislikes: { $sum: { $cond: [{ $eq: ['$reaction', 'dislike'] }, 1, 0] } }
                }
            }
        ]);

        // Get the current user's reactions
        const userReactionsDoc = await ToppersResourceReaction.find({
            userId: req.user._id,
            chapterId
        }).lean();

        // Format response
        const reactions = {};

        aggregated.forEach(agg => {
            reactions[agg._id] = {
                likes: agg.likes,
                dislikes: agg.dislikes,
                userReaction: 'none'
            };
        });

        userReactionsDoc.forEach(ur => {
            if (!reactions[ur.resourceType]) {
                reactions[ur.resourceType] = { likes: 0, dislikes: 0, userReaction: 'none' };
            }
            reactions[ur.resourceType].userReaction = ur.reaction;
        });

        res.json({ success: true, data: reactions });

    } catch (err) {
        console.error('getResourceReactions error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};


/**
 * @desc    Proxy to Memoneet API for image fallback (fixes CORS)
 * @route   GET /api/v1/curriculum/image-fallback/:subject/:questionId
 * @access  Private
 */
exports.getQuestionImageFallback = async (req, res) => {
    try {
        const { subject, questionId } = req.params;
        
        const response = await axios.post('https://memoneet.xyz/api/get-question-images', {
            subject: subject.toLowerCase(),
            uid: String(questionId)
        }, { timeout: 10000 });

        const data = response.data;
        const imageUrl = Array.isArray(data.question) ? data.question[0] : null;
        
        res.status(200).json({
            success: true,
            imageUrl
        });
    } catch (error) {
        console.error('Image fallback proxy failed:', error.message);
        res.status(200).json({
            success: false,
            imageUrl: null
        });
    }
};
