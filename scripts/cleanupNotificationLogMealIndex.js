require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const NotificationLog = require('../src/models/NotificationLog');

const cleanupNotificationLogMealIndex = async () => {
    await connectDB();

    const indexes = await NotificationLog.collection.indexes();
    const dropped = [];

    for (const idx of indexes) {
        if (idx.key && Object.prototype.hasOwnProperty.call(idx.key, 'mealType')) {
            await NotificationLog.collection.dropIndex(idx.name);
            dropped.push(idx.name);
        }
    }

    console.log(
        dropped.length > 0
            ? `Dropped legacy mealType indexes: ${dropped.join(', ')}`
            : 'No legacy mealType indexes found on notificationlogs.'
    );

    await mongoose.connection.close();
    return dropped;
};

if (require.main === module) {
    cleanupNotificationLogMealIndex()
        .then(() => process.exit(0))
        .catch(async (error) => {
            console.error('Failed to cleanup mealType index:', error);
            try {
                await mongoose.connection.close();
            } catch (_) {}
            process.exit(1);
        });
}

module.exports = { cleanupNotificationLogMealIndex };
