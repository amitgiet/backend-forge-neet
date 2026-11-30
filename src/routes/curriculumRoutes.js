const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { protect } = require('../middleware/auth');
const {
    getSubjectList,
    getAllChapters,
    getChapterQbank,
    getTopicsByChapter,
    getSubTopics,
    getQuestionsByUIDs,
    trackSubTopicAttempt,
    startCurriculumRun,
    quickStartCurriculumRun,
    getCurriculumRun,
    updateCurriculumRunProgress,
    abandonCurriculumRun,
    submitCurriculumRun,
    getSmartStrip,
    getPyqFacets,
    logResource,
    toggleResourceReaction,
    getResourceReactions,
    getQuestionImageFallback,
} = require('../controllers/curriculumController');

const qbankEngagementLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id || req.user?._id ? String(req.user.id || req.user._id) : req.ip),
    message: { success: false, error: 'Too many requests. Please wait a moment.' },
});

// All curriculum routes require authentication
router.use(protect);

// List available subjects
router.get('/subjects', getSubjectList);

// Curriculum quiz run lifecycle
router.post('/runs/start', startCurriculumRun);
router.post('/runs/quick-start', qbankEngagementLimiter, quickStartCurriculumRun);
router.get('/runs/:runId', getCurriculumRun);
router.put('/runs/:runId/progress', updateCurriculumRunProgress);
router.post('/runs/:runId/abandon', abandonCurriculumRun);
router.post('/runs/:runId/submit', submitCurriculumRun);

// Smart strip & PYQ facets
router.get('/:subject/smart-strip', qbankEngagementLimiter, getSmartStrip);
router.get('/:subject/pyq-facets', qbankEngagementLimiter, getPyqFacets);

// List all chapters for a subject
router.get('/:subject/chapters', getAllChapters);

// Resolve Q-Bank topics for a chapter across all visible curriculum buckets
router.get('/:subject/chapter-qbank', getChapterQbank);

// Get topics (without UIDs) for a specific chapter
router.get('/:subject/chapters/:chapterId/topics', getTopicsByChapter);

// Get sub-topics (with UIDs) for a specific chapter; optional ?topic= filter
router.get('/:subject/chapters/:chapterId/subtopics', getSubTopics);

// Fetch actual questions by UID list: ?uids=10101,10102&subject=physics&page=1&limit=20
router.get('/questions', getQuestionsByUIDs);
router.get('/questions/by-uids', getQuestionsByUIDs);

// Track imported curriculum quiz attempt per sub-topic
router.post('/attempts', trackSubTopicAttempt);

// Log Toppers Corner resource view/engagement
router.post('/log-resource', logResource);

// Resource reactions for Toppers Corner
router.post('/toggle-reaction', toggleResourceReaction);
router.get('/reactions/:chapterId', getResourceReactions);
router.get('/image-fallback/:subject/:questionId', getQuestionImageFallback);

module.exports = router;
