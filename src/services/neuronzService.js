const UserQuestion = require('../models/UserQuestion');
const ImportedQuestion = require('../models/ImportedQuestion');
const UserLine = require('../models/UserLine');
const NCERTLine = require('../models/NCERTLine');
const Chapter = require('../models/Chapter');
const User = require('../models/User');
const ImportedSubtopicAttempt = require('../models/ImportedSubtopicAttempt');
const mongoose = require('mongoose');

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toUserObjectId = (userId) =>
    mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;

const normalizeQuizItems = (quizzes = []) =>
    quizzes
        .filter((q) => q && q.question && Array.isArray(q.options) && q.options.length > 0)
        .map((q) => ({
            question: String(q.question),
            options: q.options.map((opt) => String(opt)),
            correctAnswer: Number.isFinite(Number(q.correctAnswer)) ? Number(q.correctAnswer) : 0,
            explanation: String(q.explanation || ''),
        }));

const buildFallbackMicroQuizzes = (line) => {
    const snippet = String(line?.ncertText || '').trim();
    const subjectLabel = String(line?.subject || 'NCERT').toUpperCase();
    const classNum = line?.class || 11;
    const chapterNum = line?.chapter || 1;
    const primaryTag = Array.isArray(line?.conceptTags) && line.conceptTags[0]
        ? String(line.conceptTags[0])
        : `Class ${classNum} Chapter ${chapterNum}`;

    return [
        {
            question: `Which NCERT statement accurately describes ${primaryTag} (${subjectLabel})?`,
            options: [
                snippet,
                `${primaryTag} is unrelated to ${subjectLabel} Class ${classNum} NCERT curriculum.`,
                `None of the properties of ${primaryTag} apply under standard conditions.`,
                `${primaryTag} is excluded from NCERT Class ${classNum} Chapter ${chapterNum}.`,
            ],
            correctAnswer: 0,
            explanation: `Directly stated in NCERT (${subjectLabel}, Class ${classNum}, Chapter ${chapterNum}): "${snippet}"`,
        },
        {
            question: `Concept verification: According to NCERT Class ${classNum} Chapter ${chapterNum}, "${snippet}"`,
            options: [
                'This statement is directly supported by NCERT.',
                'This statement contradicts fundamental NCERT concepts.',
                'This applies only outside standard scientific systems.',
                'This statement is not part of the NCERT syllabus.',
            ],
            correctAnswer: 0,
            explanation: `Verified against NCERT (${subjectLabel}, Class ${classNum}, Chapter ${chapterNum}).`,
        },
    ];
};

/**
 * NeuronZ Spaced Repetition Service (Question-Based)
 *
 * Level intervals (hours):
 *  L1: 24h   L2: 72h (3d)   L3: 120h (5d)   L4: 168h (7d)
 *  L5: 240h (10d)   L6: 360h (15d)   L7: 720h (30d - MASTERED)
 *
 * Entry: user submits a curriculum quiz → answered questions enroll at L1, due after 24h.
 * Correct answer in NeuronZ review → advance 1 level.
 * Wrong answer → stay at same level (no drop).
 */
class NeuronzService {
    static LEVEL_INTERVALS = [0, 24, 72, 120, 168, 240, 360, 720];

    static LEVEL_NAMES = {
        1: 'Temporary Memory',
        2: 'Short Term Memory (Encoding Stage)',
        3: 'Repeating Short Memory (Neurons Formation)',
        4: 'Arriving Long Term (Connecting Neurons)',
        5: 'Retaining Long Term (Hippocampus Processing)',
        6: 'Permanent Stage (Cerebral Cortex Storing)',
        7: 'Mastered 🔒',
    };

    static async backfillFromCurriculumAttemptsIfEmpty(userId) {
        const trackedCount = await UserQuestion.countDocuments({ userId: new mongoose.Types.ObjectId(userId) });
        if (trackedCount > 0) return;

        const attempts = await ImportedSubtopicAttempt.find(
            { userId: new mongoose.Types.ObjectId(userId) },
            { subject: 1, chapterId: 1, topic: 1, subTopic: 1, uids: 1 }
        )
            .sort({ attemptedAt: -1 })
            .limit(100)
            .lean();

        for (const attempt of attempts) {
            const uids = Array.isArray(attempt.uids) ? attempt.uids.map((u) => String(u)).filter(Boolean) : [];
            if (uids.length === 0) continue;

            await UserQuestion.bulkEnroll(userId, uids, {
                subject: attempt.subject || null,
                chapterId: attempt.chapterId || null,
                topic: attempt.topic || null,
                subTopic: attempt.subTopic || null,
            });
        }
    }

    /**
     * Get all questions due today, grouped by level (L1–L7).
     * A question is "due" when nextRevision <= end of today.
     */
    static async getDueQuestions(userId) {
        await this.backfillFromCurriculumAttemptsIfEmpty(userId);

        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        const dueUserQuestions = await UserQuestion.find({
            userId: new mongoose.Types.ObjectId(userId),
            level: { $gte: 1, $lte: 7 },
            $or: [
                { nextRevision: { $lte: endOfToday } },
                { level: 1, totalAttempts: 0 }
            ]
        }).sort({ level: 1, nextRevision: 1 }).lean();

        // Group by level
        const byLevel = { L1: [], L2: [], L3: [], L4: [], L5: [], L6: [], L7: [] };
        for (const uq of dueUserQuestions) {
            const key = `L${uq.level}`;
            if (byLevel[key]) byLevel[key].push(uq);
        }

        // Count totals at each level (not just due ones) — for dashboard display
        const levelCounts = await UserQuestion.aggregate([
            { $match: { userId: new mongoose.Types.ObjectId(userId) } },
            { $group: { _id: '$level', total: { $sum: 1 }, mastered: { $sum: { $cond: ['$isMastered', 1, 0] } } } },
        ]);

        const totalByLevel = {};
        for (const entry of levelCounts) {
            totalByLevel[`L${entry._id}`] = { total: entry.total, mastered: entry.mastered };
        }

        const masteredTotal = await UserQuestion.countDocuments({ userId, isMastered: true });
        const allTotal = await UserQuestion.countDocuments({ userId });

        return {
            total: dueUserQuestions.length,
            byLevel,
            totalByLevel,
            masteredTotal,
            allTotal,
        };
    }

    /**
     * Get full question documents for a specific level (for the quiz player).
     * Returns questions that are due (nextRevision <= now) for this level.
     */
    static async getLevelQuestions(userId, level, limit = null) {
        await this.backfillFromCurriculumAttemptsIfEmpty(userId);

        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        let query = UserQuestion.find({
            userId: new mongoose.Types.ObjectId(userId),
            level: Number(level),
            $or: [
                { nextRevision: { $lte: endOfToday } },
                { level: 1, totalAttempts: 0 }
            ]
        }).sort({ nextRevision: 1 });

        if (Number.isFinite(limit) && Number(limit) > 0) {
            query = query.limit(Number(limit));
        }

        const userQuestions = await query.lean();

        if (userQuestions.length === 0) return { questions: [], userQuestions: [] };

        const questionIds = userQuestions.map((uq) => String(uq.questionId));
        const questionDocs = await ImportedQuestion.find({ questionId: { $in: questionIds } }).lean();
        const questionMap = {};
        questionDocs.forEach((q) => { questionMap[String(q.questionId)] = q; });

        // Merge and return in the order of userQuestions
        const questions = userQuestions
            .map((uq) => {
                const q = questionMap[String(uq.questionId)];
                if (!q) return null;
                return {
                    ...q,
                    userQuestionId: String(uq._id),
                    currentLevel: uq.level,
                    streak: uq.streak,
                };
            })
            .filter(Boolean);

        return { questions, userQuestions };
    }

    /**
     * Process a NeuronZ review answer for a single question.
     * wasCorrect = true  → advance level, schedule next revision
     * wasCorrect = false → stay same level, schedule next revision from now
     */
    static async processQuestionAnswer(userId, questionId, wasCorrect, timeSpent = 0) {
        let userQuestion = await UserQuestion.findOne({
            userId: new mongoose.Types.ObjectId(userId),
            questionId: String(questionId),
        });

        if (!userQuestion) {
            throw new Error(`Question ${questionId} not enrolled in NeuronZ for this user`);
        }

        const levelBefore = userQuestion.level;
        userQuestion.updateLevel(wasCorrect, timeSpent);
        await userQuestion.save();

        // Update user daily progress
        await this.updateUserDailyProgress(userId, wasCorrect ? 1 : 0, 1);

        return {
            questionId: String(questionId),
            wasCorrect,
            levelBefore,
            levelAfter: userQuestion.level,
            nextRevision: userQuestion.nextRevision,
            streak: userQuestion.streak,
            isMastered: userQuestion.isMastered,
        };
    }

    /**
     * Get user statistics across all NeuronZ levels.
     */
    static async getUserStats(userId) {
        const stats = await UserQuestion.aggregate([
            { $match: { userId: new mongoose.Types.ObjectId(userId) } },
            {
                $group: {
                    _id: '$level',
                    count: { $sum: 1 },
                    avgStreak: { $avg: '$streak' },
                    totalCorrect: { $sum: '$correctAttempts' },
                    totalAttempts: { $sum: '$totalAttempts' },
                },
            },
            { $sort: { _id: 1 } },
        ]);

        const masteredCount = await UserQuestion.countDocuments({ userId, isMastered: true });
        const dueCount = await UserQuestion.countDocuments({
            userId,
            $or: [
                { nextRevision: { $lte: new Date() } },
                { level: 1, totalAttempts: 0 }
            ]
        });

        return {
            levelDistribution: stats,
            masteredQuestions: masteredCount,
            dueToday: dueCount,
            totalQuestions: await UserQuestion.countDocuments({ userId }),
        };
    }

    /**
     * Get summary of tracked topics (for Dashboard & Revision).
     * Aggregates UserQuestions and UserLines to show due counts and L1-L7 distribution.
     */
    static async getTopicSummary(userId) {
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        // 1. Group UserQuestions by Topic
        const questionSummary = await UserQuestion.aggregate([
            { $match: { userId: new mongoose.Types.ObjectId(userId) } },
            {
                $lookup: {
                    from: 'importedquestions',
                    localField: 'questionId',
                    foreignField: 'questionId',
                    as: 'qData'
                }
            },
            { $unwind: '$qData' },
            {
                $group: {
                    _id: '$qData.topic',
                    topicId: { $first: '$qData.topic' },
                    subject: { $first: '$qData.subject' },
                    totalTracked: { $sum: 1 },
                    dueNow: {
                        $sum: {
                            $cond: [
                                {
                                    $or: [
                                        { $lte: ['$nextRevision', endOfToday] },
                                        { $and: [{ $eq: ['$level', 1] }, { $eq: ['$totalAttempts', 0] }] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    L1: { $sum: { $cond: [{ $eq: ['$level', 1] }, 1, 0] } },
                    L2: { $sum: { $cond: [{ $eq: ['$level', 2] }, 1, 0] } },
                    L3: { $sum: { $cond: [{ $eq: ['$level', 3] }, 1, 0] } },
                    L4: { $sum: { $cond: [{ $eq: ['$level', 4] }, 1, 0] } },
                    L5: { $sum: { $cond: [{ $eq: ['$level', 5] }, 1, 0] } },
                    L6: { $sum: { $cond: [{ $eq: ['$level', 6] }, 1, 0] } },
                    L7: { $sum: { $cond: [{ $eq: ['$level', 7] }, 1, 0] } },
                }
            }
        ]);

        // 2. Group UserLines by Chapter
        const lineSummary = await UserLine.aggregate([
            { $match: { userId: new mongoose.Types.ObjectId(userId) } },
            {
                $lookup: {
                    from: 'ncertlines',
                    localField: 'lineId',
                    foreignField: 'lineId',
                    as: 'nData'
                }
            },
            { $unwind: '$nData' },
            {
                $group: {
                    _id: {
                        subject: '$nData.subject',
                        class: '$nData.class',
                        chapter: '$nData.chapter'
                    },
                    totalTracked: { $sum: 1 },
                    dueNow: {
                        $sum: {
                            $cond: [
                                {
                                    $or: [
                                        { $lte: ['$nextRevision', endOfToday] },
                                        { $and: [{ $eq: ['$level', 1] }, { $eq: ['$totalAttempts', 0] }] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    L1: { $sum: { $cond: [{ $eq: ['$level', 1] }, 1, 0] } },
                    L2: { $sum: { $cond: [{ $eq: ['$level', 2] }, 1, 0] } },
                    L3: { $sum: { $cond: [{ $eq: ['$level', 3] }, 1, 0] } },
                    L4: { $sum: { $cond: [{ $eq: ['$level', 4] }, 1, 0] } },
                    L5: { $sum: { $cond: [{ $eq: ['$level', 5] }, 1, 0] } },
                    L6: { $sum: { $cond: [{ $eq: ['$level', 6] }, 1, 0] } },
                    L7: { $sum: { $cond: [{ $eq: ['$level', 7] }, 1, 0] } },
                }
            }
        ]);

        // Resolve Chapter Names for Lines
        const mergedTopics = [];

        for (const t of questionSummary) {
            mergedTopics.push({
                topicId: String(t.topicId || 'Unknown'),
                topic: String(t.topicId || 'Multiple Topics'),
                subject: String(t.subject || 'mixed').toLowerCase(),
                totalTracked: t.totalTracked,
                dueNow: t.dueNow,
                byLevel: { L1: t.L1, L2: t.L2, L3: t.L3, L4: t.L4, L5: t.L5, L6: t.L6, L7: t.L7 },
                masteryPercent: t.totalTracked > 0 ? Math.round((t.L7 / t.totalTracked) * 100) : 0,
                lastActivityAt: null
            });
        }

        for (const l of lineSummary) {
            const { subject, class: cls, chapter: chNum } = l._id;
            // Fetch real chapter name if possible
            const chapterDoc = await Chapter.findOne({
                subject: String(subject).toLowerCase(),
                'ncert.class': cls,
                'ncert.chapterNumber': chNum
            }).lean();

            const chapterName = chapterDoc?.name?.en || `Ch ${chNum} (${cls})`;

            mergedTopics.push({
                topicId: `NCERT-${subject}-${cls}-${chNum}`,
                topic: `[Lines] ${chapterName}`,
                subject: String(subject || 'mixed').toLowerCase(),
                totalTracked: l.totalTracked,
                dueNow: l.dueNow,
                byLevel: { L1: l.L1, L2: l.L2, L3: l.L3, L4: l.L4, L5: l.L5, L6: l.L6, L7: l.L7 },
                masteryPercent: l.totalTracked > 0 ? Math.round((l.L7 / l.totalTracked) * 100) : 0,
                lastActivityAt: null
            });
        }

        // Sort descending by dueNow
        mergedTopics.sort((a, b) => b.dueNow - a.dueNow || b.totalTracked - a.totalTracked);

        return { topics: mergedTopics };
    }

    /**
     * Get mastery progress summary for dashboard.
     */
    static async getMasteryProgress(userId) {
        const progress = await UserQuestion.aggregate([
            { $match: { userId: new mongoose.Types.ObjectId(userId) } },
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    mastered: { $sum: { $cond: [{ $eq: ['$level', 7] }, 1, 0] } },
                    avgLevel: { $avg: '$level' },
                },
            },
        ]);

        const result = progress[0] || { total: 0, mastered: 0, avgLevel: 1 };
        return {
            totalQuestions: result.total,
            masteredQuestions: result.mastered,
            masteryPercentage: result.total > 0 ? Math.round((result.mastered / result.total) * 100) : 0,
            averageLevel: Math.round(result.avgLevel * 10) / 10,
        };
    }

    /**
     * Update user's overall daily progress stats.
     */
    static async updateUserDailyProgress(userId, correctAnswers, totalQuestions) {
        try {
            const user = await User.findById(userId);
            if (!user) return;
            if (typeof user.updateStreak === 'function') user.updateStreak();
            user.analytics.totalQuestionsAttempted += totalQuestions;
            user.analytics.totalQuestionsCorrect += correctAnswers;
            if (typeof user.calculateOverallAccuracy === 'function') {
                user.analytics.overallAccuracy = user.calculateOverallAccuracy();
            }
            await user.save();
        } catch (err) {
            console.warn('[NeuronzService] updateUserDailyProgress failed:', err.message);
        }
    }

    static _buildTopicFilters(subject, topic) {
        const normalizedSubject = String(subject || '').trim().toLowerCase();
        const trimmedTopic = String(topic || '').trim();
        const topicRegex = new RegExp(escapeRegex(trimmedTopic), 'i');

        return {
            lineFilter: {
                subject: normalizedSubject,
                isActive: true,
                $or: [
                    { conceptTags: topicRegex },
                    { ncertText: topicRegex },
                ],
            },
            questionFilter: {
                subject: normalizedSubject,
                isActive: true,
                $or: [
                    { topic: topicRegex },
                    { subTopic: topicRegex },
                    { source: topicRegex },
                    { tags: topicRegex },
                ],
            },
        };
    }

    static async _enrollLinesAndQuestions(userId, lines = [], questions = []) {
        const userObjId = toUserObjectId(userId);
        const nextRevision = new Date(Date.now() + 24 * 3600000);

        if (lines.length > 0) {
            const lineOps = lines.map((line) => {
                const resolvedLineId = String(line.lineId || line._id);
                return {
                    updateOne: {
                        filter: { userId: userObjId, lineId: resolvedLineId },
                        update: {
                            $setOnInsert: {
                                userId: userObjId,
                                lineId: resolvedLineId,
                                level: 1,
                                nextRevision,
                                totalSessions: 0,
                                totalQuizzesSolved: 0,
                                totalCorrectAnswers: 0,
                                overallAccuracy: 0,
                                streak: 0,
                                isMastered: false,
                            },
                        },
                        upsert: true,
                    },
                };
            });
            await UserLine.bulkWrite(lineOps, { ordered: false });
        }

        if (questions.length > 0) {
            const questionOps = questions.map((q) => ({
                updateOne: {
                    filter: { userId: userObjId, questionId: String(q.questionId) },
                    update: {
                        $setOnInsert: {
                            userId: userObjId,
                            questionId: String(q.questionId),
                            source: {
                                subject: q.subject || null,
                                chapterId: q.chapterId || null,
                                topic: q.topic || null,
                                subTopic: q.subTopic || null,
                            },
                            level: 1,
                            nextRevision,
                            lastReviewed: null,
                            streak: 0,
                            totalAttempts: 0,
                            correctAttempts: 0,
                            isMastered: false,
                            userHistory: [],
                        },
                    },
                    upsert: true,
                },
            }));
            await UserQuestion.bulkWrite(questionOps, { ordered: false });
        }

        const lineCount = lines.length;
        const questionCount = questions.length;
        return {
            trackedCount: lineCount + questionCount,
            lineCount,
            questionCount,
        };
    }

    static async getTopicAvailability(subject, topic) {
        const trimmedSubject = String(subject || '').trim();
        const trimmedTopic = String(topic || '').trim();
        if (!trimmedSubject || !trimmedTopic) {
            return { available: false, mappedLineCount: 0 };
        }

        const { lineFilter, questionFilter } = this._buildTopicFilters(trimmedSubject, trimmedTopic);
        const [lineCount, questionCount] = await Promise.all([
            NCERTLine.countDocuments(lineFilter),
            ImportedQuestion.countDocuments(questionFilter),
        ]);

        const mappedLineCount = lineCount + questionCount;
        return {
            available: mappedLineCount > 0,
            mappedLineCount,
        };
    }

    static async trackBySubjectAndTopic(userId, subject, topic) {
        const trimmedSubject = String(subject || '').trim();
        const trimmedTopic = String(topic || '').trim();
        if (!trimmedSubject || !trimmedTopic) {
            return { trackedCount: 0, lineCount: 0, questionCount: 0 };
        }

        const { lineFilter, questionFilter } = this._buildTopicFilters(trimmedSubject, trimmedTopic);
        const [lines, questions] = await Promise.all([
            NCERTLine.find(lineFilter).select('_id lineId').lean(),
            ImportedQuestion.find(questionFilter).select('questionId subject chapterId topic subTopic').lean(),
        ]);

        return this._enrollLinesAndQuestions(userId, lines, questions);
    }

    static async trackChapter(userId, chapterIdentifier) {
        const identifier = String(chapterIdentifier || '').trim();
        if (!identifier) {
            return { trackedCount: 0, lineCount: 0, questionCount: 0 };
        }

        const orClauses = [{ chapterId: identifier.toLowerCase() }, { chapterId: identifier }];
        if (mongoose.Types.ObjectId.isValid(identifier)) {
            orClauses.push({ _id: new mongoose.Types.ObjectId(identifier) });
        }

        const chapter = await Chapter.findOne({ $or: orClauses }).lean();
        if (!chapter) {
            return { trackedCount: 0, lineCount: 0, questionCount: 0 };
        }

        const hasChapterNum = chapter.ncert?.chapterNumber !== undefined && chapter.ncert?.chapterNumber !== null;
        const lineFilter = hasChapterNum
            ? {
                subject: String(chapter.subject || '').toLowerCase(),
                chapter: chapter.ncert.chapterNumber,
                isActive: true,
                ...(chapter.ncert?.class !== undefined && chapter.ncert?.class !== null
                    ? { class: chapter.ncert.class }
                    : {}),
            }
            : null;

        const chapterIds = [chapter.chapterId, chapter._id ? String(chapter._id) : null].filter(Boolean);
        const [lines, questions] = await Promise.all([
            lineFilter ? NCERTLine.find(lineFilter).select('_id lineId').lean() : Promise.resolve([]),
            chapterIds.length > 0
                ? ImportedQuestion.find({ chapterId: { $in: chapterIds }, isActive: true })
                    .select('questionId subject chapterId topic subTopic')
                    .lean()
                : Promise.resolve([]),
        ]);

        return this._enrollLinesAndQuestions(userId, lines, questions);
    }

    static async generateMicroQuizzes(lineId) {
        const trimmedLineId = String(lineId || '').trim();
        if (!trimmedLineId) return null;

        const lineQuery = mongoose.Types.ObjectId.isValid(trimmedLineId)
            ? { $or: [{ _id: trimmedLineId }, { lineId: trimmedLineId }] }
            : { lineId: trimmedLineId };

        const line = await NCERTLine.findOne(lineQuery);
        if (!line) return null;

        if (Array.isArray(line.generatedQuizzes) && line.generatedQuizzes.length > 0) {
            return normalizeQuizItems(line.generatedQuizzes);
        }

        let generated = null;
        try {
            const GeminiService = require('./geminiService');
            const gemini = typeof GeminiService === 'function' ? new GeminiService() : GeminiService;
            if (gemini && typeof gemini.generateMicroQuizzes === 'function') {
                const aiQuizzes = await gemini.generateMicroQuizzes({
                    ncertText: line.ncertText,
                    subject: line.subject,
                    class: line.class,
                    chapter: line.chapter,
                });
                const normalized = Array.isArray(aiQuizzes) ? normalizeQuizItems(aiQuizzes) : [];
                if (normalized.length > 0) {
                    generated = normalized;
                }
            }
        } catch (err) {
            console.warn('[NeuronzService] Micro-quiz generation fallback:', err.message);
        }

        const quizzes = generated || buildFallbackMicroQuizzes(line);
        line.generatedQuizzes = quizzes;
        if (typeof line.save === 'function') {
            await line.save();
        }
        return quizzes;
    }

    /**
     * Ingests NCERT line reading session items into the NeuronZ queue.
     */
    static async processLineSession(userId, lineIdOrArray, sessionDataOrCorrect = {}, totalQuizzesArg, timeSpentArg) {
        const rawIds = Array.isArray(lineIdOrArray)
            ? lineIdOrArray.map((id) => String(id).trim()).filter(Boolean)
            : (lineIdOrArray ? [String(lineIdOrArray).trim()].filter(Boolean) : []);
        if (rawIds.length === 0) return { enrolled: 0, processedCount: 0, updatedLines: [] };

        const isPositional = typeof sessionDataOrCorrect === 'number';
        const sessionData = isPositional
            ? {}
            : (sessionDataOrCorrect && typeof sessionDataOrCorrect === 'object' ? sessionDataOrCorrect : {});

        const rawTotal = isPositional
            ? Number(totalQuizzesArg)
            : Number(
                sessionData.totalQuizzes !== undefined
                    ? sessionData.totalQuizzes
                    : (Array.isArray(sessionData.review) && sessionData.review.length > 0 ? sessionData.review.length : 4)
            );
        const totalQuizzes = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 4;

        const rawCorrect = isPositional ? sessionDataOrCorrect : Number(sessionData.correctAnswers ?? 0);
        const correctAnswers = Number.isFinite(rawCorrect)
            ? Math.max(0, Math.min(totalQuizzes, rawCorrect))
            : 0;

        const rawTime = isPositional ? Number(timeSpentArg ?? 0) : Number(sessionData.timeSpent ?? 0);
        const timeSpent = Number.isFinite(rawTime) && rawTime >= 0 ? rawTime : 0;

        const userObjId = toUserObjectId(userId);
        const updatedLines = [];
        for (const id of rawIds) {
            const userLine = await UserLine.createOrUpdate(userObjId, id, correctAnswers, totalQuizzes, timeSpent);
            if (userLine) updatedLines.push(userLine);
        }

        const bulkOps = rawIds.map((lineId) => {
            const qId = String(lineId).startsWith('line_') ? String(lineId) : `line_${lineId}`;
            return {
                updateOne: {
                    filter: { userId: userObjId, questionId: qId },
                    update: {
                        $setOnInsert: {
                            userId: userObjId,
                            questionId: qId,
                            level: 1,
                            nextRevision: new Date(Date.now() + 24 * 3600000),
                            source: sessionData.source || {},
                        },
                    },
                    upsert: true,
                },
            };
        });

        const result = await UserQuestion.bulkWrite(bulkOps, { ordered: false });
        await this.updateUserDailyProgress(userObjId, correctAnswers, totalQuizzes);

        const primaryLine = updatedLines[0] || null;
        return {
            enrolled: result?.upsertedCount || 0,
            processedCount: rawIds.length,
            level: primaryLine?.level ?? 1,
            nextRevision: primaryLine?.nextRevision ?? null,
            accuracy: Math.round((correctAnswers / totalQuizzes) * 100),
            updatedLines,
        };
    }

    /**
     * Assembles the high-efficiency "Daily 20 Blitz" session.
     */
    static async assembleDaily20Blitz(userId) {
        const now = new Date();

        // 1. 10 Urgent Decaying Items (Overdue or due now)
        const urgentItems = await UserQuestion.find({
            userId,
            nextRevision: { $lte: now },
            level: { $lt: 7 }
        })
            .sort({ nextRevision: 1 })
            .limit(10)
            .populate('questionId')
            .lean();

        // 2. 6 Reinforcement Items (Levels 2 to 4)
        const reinforceItems = await UserQuestion.find({
            userId,
            level: { $in: [2, 3, 4] },
            _id: { $nin: urgentItems.map(u => u._id) }
        })
            .limit(6)
            .populate('questionId')
            .lean();

        // 3. 4 Mastered Items for retention verification (Level 7 due or random)
        const masteredItems = await UserQuestion.find({
            userId,
            level: 7
        })
            .sort({ nextRevision: 1 })
            .limit(4)
            .populate('questionId')
            .lean();

        return {
            totalQuestions: urgentItems.length + reinforceItems.length + masteredItems.length,
            deck: [...urgentItems, ...reinforceItems, ...masteredItems]
        };
    }

    /**
     * Returns structured stats for the 7-level pyramid dashboard.
     */
    static async getDashboardStats(userId) {
        const intervalLabels = {
            1: 'After 24 hrs',
            2: 'After 3 days',
            3: 'After 5 days',
            4: 'After 7 days',
            5: 'After 10 days',
            6: 'After 15 days',
            7: 'After 30 days'
        };

        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        const allDocs = await UserQuestion.find({ userId }).lean();

        const levels = [];
        let totalDue = 0;
        let masteredCount = 0;

        for (let lvl = 1; lvl <= 7; lvl++) {
            const atLevel = allDocs.filter(d => d.level === lvl);
            const dueAtLevel = atLevel.filter(d => {
                if (d.level === 1 && d.totalAttempts === 0) return true;
                return d.nextRevision && new Date(d.nextRevision) <= endOfToday;
            });

            if (lvl === 7) {
                masteredCount = atLevel.length;
            }
            totalDue += dueAtLevel.length;

            levels.push({
                level: lvl,
                totalCount: atLevel.length,
                dueCount: dueAtLevel.length,
                intervalLabel: intervalLabels[lvl] || `Level ${lvl}`
            });
        }

        return {
            levels,
            totalDue,
            masteredCount,
            totalTracked: allDocs.length
        };
    }
}

module.exports = NeuronzService;

