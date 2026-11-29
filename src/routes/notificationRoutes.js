const express = require('express');
const rateLimit = require('express-rate-limit');
const { protect } = require('../middleware/auth');
const {
    getPreferences,
    updatePreferences,
    syncToken,
    unregisterToken,
    markOpened,
    sendTestPush
} = require('../controllers/notificationController');

const router = express.Router();

const tokenSyncLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: {
        success: false,
        message: 'Too many requests. Please wait a few minutes and try again.'
    },
    standardHeaders: true,
    legacyHeaders: false
});

const preferencesLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: {
        success: false,
        message: 'Too many requests. Please wait a few minutes and try again.'
    },
    standardHeaders: true,
    legacyHeaders: false
});

router.use(protect);

router.get('/preferences', getPreferences);
router.patch('/preferences', preferencesLimiter, updatePreferences);
router.post('/tokens/sync', tokenSyncLimiter, syncToken);
router.post('/tokens/unregister', unregisterToken);
router.post('/:logId/opened', markOpened);
router.post('/test-push', sendTestPush);

module.exports = router;
