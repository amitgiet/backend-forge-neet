const { Worker } = require('bullmq');
const redisClient = require('../config/redis');
const Token = require('../models/Token');
const NotificationService = require('../../services/notificationService');

const TRANSIENT_ERROR_CODES = new Set([
    'messaging/server-unavailable',
    'messaging/internal-error',
    'messaging/quota-exceeded'
]);

const PERMANENT_TOKEN_ERROR_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token'
]);

const processNotificationJob = async (job) => {
    const {
        userId,
        notificationType,
        title,
        body,
        userAgent = null,
        metadata = {}
    } = job.data || {};

    try {
        const result = await NotificationService.sendEventNotification(
            userId,
            notificationType,
            title,
            body,
            userAgent,
            metadata
        );

        if (result?.error) {
            const code = result.error.code;
            if (PERMANENT_TOKEN_ERROR_CODES.has(code)) {
                if (metadata?.fcmToken) {
                    await Token.deleteMany({ fcmToken: metadata.fcmToken });
                }
                return { ...result, pruned: true };
            }
            if (TRANSIENT_ERROR_CODES.has(code)) {
                throw result.error;
            }
        }

        return result;
    } catch (error) {
        const code = error?.code;
        if (PERMANENT_TOKEN_ERROR_CODES.has(code)) {
            const tokenToPrune = error.fcmToken || metadata?.fcmToken;
            if (tokenToPrune) {
                await Token.deleteMany({ fcmToken: tokenToPrune });
            }
            return { success: false, pruned: true, errorCode: code };
        }
        throw error;
    }
};

const notificationWorker = new Worker(
    'notification-dispatch',
    processNotificationJob,
    {
        connection: redisClient,
        concurrency: 10,
        limiter: {
            max: 500,
            duration: 1000
        }
    }
);

module.exports = {
    notificationWorker,
    processNotificationJob,
    TRANSIENT_ERROR_CODES,
    PERMANENT_TOKEN_ERROR_CODES
};
