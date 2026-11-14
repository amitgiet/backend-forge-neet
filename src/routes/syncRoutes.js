const express = require('express');
const router = express.Router();
const syncController = require('../controllers/syncController');
const { protect } = require('../middleware/auth');

router.get('/seed-manifest', syncController.getSeedManifest);
router.post('/push', protect, syncController.pushSync);
router.get('/pull', protect, syncController.pullSync);

module.exports = router;
