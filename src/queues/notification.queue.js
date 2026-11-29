const { Queue } = require('bullmq');
const redisClient = require('../config/redis');

const notificationQueue = new Queue('notification-dispatch', {
    connection: redisClient,
    defaultJobOptions: {
        attempts: 3,
        backoff: {
            type: 'exponential',
            delay: 5000
        },
        removeOnComplete: 500,
        removeOnFail: 1000
    }
});

module.exports = notificationQueue;
