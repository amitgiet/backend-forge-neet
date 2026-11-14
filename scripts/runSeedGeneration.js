require('dotenv').config();
const mongoose = require('mongoose');
const { generateSeedDatabase } = require('../src/workers/databaseSeederWorker');

async function main() {
  const args = process.argv.slice(2);
  const sample = args.includes('--sample');
  const force = args.includes('--force');

  console.log(`[SeedRunner] Starting seed generation (sample: ${sample}, force: ${force})...`);

  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error('MONGODB_URI not defined in environment variables');
  }

  await mongoose.connect(mongoUri);
  console.log('[SeedRunner] Connected to MongoDB');

  const startTime = Date.now();
  const manifest = await generateSeedDatabase({ sample, force });
  const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);

  console.log(`[SeedRunner] Generation completed in ${durationSec}s`);
  console.log('[SeedRunner] Generated Manifest:', JSON.stringify(manifest, null, 2));

  await mongoose.disconnect();
  console.log('[SeedRunner] Disconnected from MongoDB. Done.');
}

main().catch((err) => {
  console.error('[SeedRunner] Fatal error generating seed:', err);
  process.exit(1);
});
