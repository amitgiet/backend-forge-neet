require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { MongoClient } = require('mongodb');

const MONGODB_URI = process.env.MONGODB_URI;
const BATCH_SIZE = 500;

const args = process.argv.slice(2);
const isApply = args.includes('--apply');
const isDryRun = args.includes('--dry-run');

if (!isApply && !isDryRun) {
    console.error('Usage: node scripts/backfillPYQMetadata.js [--dry-run | --apply]');
    process.exit(1);
}

if (!MONGODB_URI) {
    console.error('Error: MONGODB_URI missing in .env');
    process.exit(1);
}

const PRIMARY_REGEX = /(?:\[|\()?\s*(NEET(?:_UG)?|AIPMT|AIIMS|JIPMER)\s*[-–]?\s*(\d{4})(?:\s*\(?(?:Phase\s*)?(\d+)\)?)?\s*(?:\]|\))?/i;
const ALT_REGEX = /(?:\[|\()?\s*(NEET(?:_UG)?|AIPMT|AIIMS|JIPMER)\s*[-–]?(?:\s*(?:Phase|-)?\s*(I{1,2}|\d+))?\s*(?:\(?(?:Prelims|Mains)\)?[-–\s]*)?\s*(\d{4})(?:\s*\(?(?:Phase\s*)?(I{1,2}|\d+)\)?)?[^\]\)\n]*(?:\]|\))?/i;
const PYQ_SOURCE_REGEX = /Previous Year Questions|pyq/i;

function normalizeExam(val) {
    if (!val) return null;
    const upper = val.toUpperCase().replace(/\s+/g, '_');
    if (upper === 'NEETUG' || upper === 'NEET_UG') return 'NEET_UG';
    if (upper === 'NEET') return 'NEET';
    if (upper === 'AIPMT') return 'AIPMT';
    if (upper === 'AIIMS') return 'AIIMS';
    if (upper === 'JIPMER') return 'JIPMER';
    return null;
}

function extractPYQMetadata(questionText) {
    if (!questionText || typeof questionText !== 'string') return null;

    let exam = null;
    let year = null;
    let shift = null;

    const match = questionText.match(PRIMARY_REGEX);
    if (match) {
        exam = normalizeExam(match[1]);
        const parsedYear = parseInt(match[2], 10);
        if (parsedYear >= 1980 && parsedYear <= 2026) {
            year = parsedYear;
        }
        if (match[3] && (match[0].toLowerCase().includes('phase') || ['1', '2'].includes(match[3]))) {
            shift = `P${match[3]}`;
        }
    }

    if (!year) {
        const altMatch = questionText.match(ALT_REGEX);
        if (altMatch) {
            exam = normalizeExam(altMatch[1]);
            const parsedYear = parseInt(altMatch[3], 10);
            if (parsedYear >= 1980 && parsedYear <= 2026) {
                year = parsedYear;
                const rawShift = altMatch[2] || altMatch[4];
                if (rawShift) {
                    const norm = rawShift.toUpperCase();
                    if (norm === 'I' || norm === '1') shift = 'P1';
                    else if (norm === 'II' || norm === '2') shift = 'P2';
                }
            }
        }
    }

    if (!exam || !year) return null;

    return {
        exam,
        year,
        shift: shift || null,
        tag: `${exam} ${year}`,
    };
}

async function run() {
    const client = new MongoClient(MONGODB_URI);
    const startTime = Date.now();

    try {
        await client.connect();
        const db = client.db();
        const collection = db.collection('importedquestions');

        console.log(`Connected to MongoDB. Mode: ${isApply ? 'APPLY' : 'DRY RUN'}`);

        const cursor = collection.find(
            {
                $or: [
                    { question: { $regex: /(NEET|AIPMT|AIIMS|JIPMER)/i } },
                    { source: { $regex: PYQ_SOURCE_REGEX } },
                    { subTopic: { $regex: PYQ_SOURCE_REGEX } },
                ],
            },
            {
                projection: {
                    _id: 1,
                    question: 1,
                    source: 1,
                    subTopic: 1,
                },
            }
        );

        let scannedCount = 0;
        let matchedTextCount = 0;
        let matchedSourceCount = 0;
        let batch = [];
        let totalUpdated = 0;

        const examStats = {};
        const yearStats = {};
        const shiftStats = {};

        while (await cursor.hasNext()) {
            scannedCount++;
            const doc = await cursor.next();

            const textMetadata = extractPYQMetadata(doc.question);
            const isSourcePYQ = PYQ_SOURCE_REGEX.test(doc.source || '') || PYQ_SOURCE_REGEX.test(doc.subTopic || '');

            if (textMetadata) {
                matchedTextCount++;
                examStats[textMetadata.exam] = (examStats[textMetadata.exam] || 0) + 1;
                yearStats[textMetadata.year] = (yearStats[textMetadata.year] || 0) + 1;
                if (textMetadata.shift) {
                    shiftStats[textMetadata.shift] = (shiftStats[textMetadata.shift] || 0) + 1;
                }

                batch.push({
                    updateOne: {
                        filter: { _id: doc._id },
                        update: {
                            $set: {
                                isPYQ: true,
                                pyqYear: textMetadata.year,
                                pyqExam: textMetadata.exam,
                                pyqShift: textMetadata.shift,
                            },
                            $addToSet: {
                                tags: textMetadata.tag,
                            },
                        },
                    },
                });
            } else if (isSourcePYQ) {
                matchedSourceCount++;
                batch.push({
                    updateOne: {
                        filter: { _id: doc._id },
                        update: {
                            $set: {
                                isPYQ: true,
                                pyqYear: null,
                                pyqExam: null,
                                pyqShift: null,
                            },
                        },
                    },
                });
            }

            if (batch.length >= BATCH_SIZE) {
                if (isApply) {
                    const res = await collection.bulkWrite(batch, { ordered: false });
                    totalUpdated += (res.modifiedCount || res.matchedCount || 0);
                }
                batch = [];
            }
        }

        if (batch.length > 0) {
            if (isApply) {
                const res = await collection.bulkWrite(batch, { ordered: false });
                totalUpdated += (res.modifiedCount || res.matchedCount || 0);
            }
            batch = [];
        }

        const totalMatched = matchedTextCount + matchedSourceCount;

        console.log('\n--- Migration Summary ---');
        console.log(`Candidates Scanned: ${scannedCount}`);
        console.log(`Total PYQ Matched: ${totalMatched}`);
        console.log(`- Exact Text Regex Matches: ${matchedTextCount}`);
        console.log(`- Source/Subtopic Only Matches: ${matchedSourceCount}`);
        console.log('\nExam Distribution:', examStats);
        console.log('Shift Distribution:', shiftStats);

        const sortedYears = Object.keys(yearStats).map(Number).sort((a, b) => a - b);
        if (sortedYears.length > 0) {
            console.log(`Year Range: ${sortedYears[0]} to ${sortedYears[sortedYears.length - 1]}`);
        }

        if (isApply) {
            console.log(`\nSuccessfully applied updates to database. Documents updated: ${totalUpdated}`);

            console.log('\nEnsuring Compound Indexes...');
            await collection.createIndex({ topic: 1, isPYQ: 1, pyqYear: -1 }, { name: 'idx_pyq_topic_year' });
            console.log('✓ Index created: idx_pyq_topic_year');

            await collection.createIndex({ chapterId: 1, isPYQ: 1, pyqYear: -1 }, { name: 'idx_pyq_chapter_year' });
            console.log('✓ Index created: idx_pyq_chapter_year');

            await collection.createIndex({ subject: 1, isPYQ: 1, pyqYear: -1 }, { name: 'idx_pyq_subject_year' });
            console.log('✓ Index created: idx_pyq_subject_year');
        } else {
            console.log('\nDRY RUN complete. No database changes were made.');
        }

        const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
        console.log(`Elapsed Time: ${elapsedSec}s\n`);
    } finally {
        await client.close();
    }
}

run().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
});
