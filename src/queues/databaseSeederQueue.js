const { Queue } = require('bullmq');
const redisClient = require('../config/redis');

const SEEDER_QUEUE_NAME = 'database-seeder';

const databaseSeederQueue = new Queue(SEEDER_QUEUE_NAME, {
  connection: redisClient,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 10000,
    },
    removeOnComplete: 10,
    removeOnFail: 50,
  },
});

async function initSeederSchedule() {
  await databaseSeederQueue.upsertJobScheduler(
    'nightly-seed-generation',
    { pattern: '0 2 * * *' },
    {
      name: 'generate-nightly-seed',
      data: { trigger: 'CRON_NIGHTLY' },
    }
  );
}

async function addSeedGenerationJob(data = {}) {
  return databaseSeederQueue.add('generate-seed-on-demand', data);
}

module.exports = {
  databaseSeederQueue,
  initSeederSchedule,
  addSeedGenerationJob,
  SEEDER_QUEUE_NAME,
};
