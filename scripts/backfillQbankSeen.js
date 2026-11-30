require('dotenv').config();
const mongoose = require('mongoose');
const ImportedCurriculumQuizRun = require('../src/models/ImportedCurriculumQuizRun');
const QbankSeenQuestion = require('../src/models/QbankSeenQuestion');

const BATCH_SIZE = 500;

async function main() {
    const apply = process.argv.includes('--apply');
    const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!mongoUri) {
        console.error('Missing database connection string in environment.');
        process.exit(1);
    }

    await mongoose.connect(mongoUri);
    try {
        const cursor = ImportedCurriculumQuizRun.find(
            { status: 'submitted' },
            { userId: 1, subject: 1, uids: 1, answers: 1, wrongUids: 1, submittedAt: 1, createdAt: 1 }
        )
            .sort({ submittedAt: 1, createdAt: 1 })
            .lean()
            .cursor();

        const ledgerMap = new Map();
        let runsScanned = 0;

        for await (const run of cursor) {
            runsScanned += 1;
            const userId = run.userId;
            const subject = String(run.subject || '').toLowerCase();
            if (!userId || !['biology', 'chemistry', 'physics'].includes(subject)) continue;

            const uids = Array.isArray(run.uids) ? run.uids : [];
            const answers = Array.isArray(run.answers) ? run.answers : [];
            const wrongSet = new Set((run.wrongUids || []).map((u) => String(u)));
            const seenAt = run.submittedAt || run.createdAt || new Date();

            for (let i = 0; i < uids.length; i += 1) {
                const ans = Number(answers[i]);
                if (!Number.isInteger(ans) || ans < 0) continue;
                const qId = String(uids[i]);
                if (!qId) continue;

                const key = `${String(userId)}|||${subject}|||${qId}`;
                const isCorrect = !wrongSet.has(qId);
                const existing = ledgerMap.get(key);
                if (!existing) {
                    ledgerMap.set(key, {
                        userId,
                        subject,
                        questionId: qId,
                        timesSeen: 1,
                        timesWrong: isCorrect ? 0 : 1,
                        lastCorrect: isCorrect,
                        firstSeenAt: seenAt,
                        lastSeenAt: seenAt,
                    });
                } else {
                    existing.timesSeen += 1;
                    if (!isCorrect) existing.timesWrong += 1;
                    existing.lastCorrect = isCorrect;
                    if (new Date(seenAt) < new Date(existing.firstSeenAt)) existing.firstSeenAt = seenAt;
                    if (new Date(seenAt) >= new Date(existing.lastSeenAt)) existing.lastSeenAt = seenAt;
                }
            }
        }

        const entries = [...ledgerMap.values()];
        console.log(
            JSON.stringify({
                mode: apply ? 'APPLY' : 'DRY-RUN',
                runsScanned,
                uniqueUserSubjectQuestionPairs: entries.length,
            })
        );

        if (!apply) {
            console.log('Dry-run complete. Pass --apply to write to QbankSeenQuestion.');
            return;
        }

        let upserted = 0;
        let modified = 0;
        for (let i = 0; i < entries.length; i += BATCH_SIZE) {
            const batch = entries.slice(i, i + BATCH_SIZE).map((entry) => ({
                updateOne: {
                    filter: {
                        userId: entry.userId,
                        subject: entry.subject,
                        questionId: entry.questionId,
                    },
                    update: {
                        $set: {
                            timesSeen: entry.timesSeen,
                            timesWrong: entry.timesWrong,
                            lastCorrect: entry.lastCorrect,
                            firstSeenAt: entry.firstSeenAt,
                            lastSeenAt: entry.lastSeenAt,
                        },
                    },
                    upsert: true,
                },
            }));
            const result = await QbankSeenQuestion.bulkWrite(batch, { ordered: false });
            upserted += Number(result.upsertedCount || 0);
            modified += Number(result.modifiedCount || 0);
        }

        console.log(JSON.stringify({ mode: 'APPLY', upserted, modified }));
    } finally {
        await mongoose.disconnect();
    }
}

main().catch((err) => {
    console.error('backfillQbankSeen error:', err.message);
    process.exit(1);
});
