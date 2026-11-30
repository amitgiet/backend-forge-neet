const PYQ_YEAR_RE = /^(19|20)\d{2}\b/;
const PYQ_EXAM_RE = /\b(NEET|AIPMT|JEE(?:\s*MAINS?)?|AIIMS|JIPMER)\b/i;

const normalizeExamName = (raw) => {
    if (!raw) return null;
    const upper = String(raw).trim().toUpperCase();
    if (upper === 'NEET_UG' || upper === 'NEET') return 'NEET';
    if (upper.startsWith('JEE')) return 'JEE Mains';
    return upper;
};

const parseSubTopicPyqMeta = (subTopicName = '') => {
    const text = String(subTopicName || '').trim();
    const yearMatch = text.match(PYQ_YEAR_RE);
    const examMatch = text.match(PYQ_EXAM_RE);
    return {
        year: yearMatch ? Number(yearMatch[0]) : null,
        exam: examMatch ? normalizeExamName(examMatch[1]) : null,
    };
};

const isQuestionPyq = (qDoc, subTopicName = '') => {
    if (!qDoc) return false;
    if (qDoc.isPYQ === true) return true;
    const meta = parseSubTopicPyqMeta(subTopicName);
    if (!meta.year) return false;
    if (meta.exam || qDoc.pyqExam) return true;
    return PYQ_EXAM_RE.test(String(qDoc.question || ''));
};

const resolvePyqExam = (qDoc, subTopicName = '') => {
    const meta = parseSubTopicPyqMeta(subTopicName);
    return normalizeExamName(qDoc?.pyqExam) || meta.exam || (qDoc?.isPYQ ? 'NEET' : null);
};

const resolvePyqYear = (qDoc, subTopicName = '') => {
    const meta = parseSubTopicPyqMeta(subTopicName);
    const y = Number(qDoc?.pyqYear || meta.year || 0);
    return Number.isInteger(y) && y >= 1980 && y <= 2030 ? y : null;
};

// Null or missing difficulty is treated as 'medium' and only 'mcq' questions are counted.
const computeDifficultyCounts = (uids = [], questionById = {}) => {
    const counts = { easy: 0, medium: 0, hard: 0 };
    const seen = new Set();
    for (const rawUid of uids) {
        const uid = String(rawUid);
        if (seen.has(uid)) continue;
        seen.add(uid);
        const q = questionById[uid];
        if (!q || q.type !== 'mcq') continue;
        const diff = q.difficulty || 'medium';
        if (diff === 'easy') counts.easy += 1;
        else if (diff === 'hard') counts.hard += 1;
        else counts.medium += 1;
    }
    return counts;
};

const isLedgerRowWrong = (row) =>
    Boolean(row && (row.lastCorrect === false || (row.lastCorrect === undefined && Number(row.timesWrong || 0) > 0)));

// Null or missing difficulty is treated as 'medium' and only 'mcq' questions are counted.
const computeDifficultyBreakdown = (uids = [], questionById = {}, ledgerByQuestionId = {}) => {
    const total = { easy: 0, medium: 0, hard: 0 };
    const unseen = { easy: 0, medium: 0, hard: 0 };
    const wrong = { easy: 0, medium: 0, hard: 0 };
    const seen = new Set();
    for (const rawUid of uids) {
        const uid = String(rawUid);
        if (seen.has(uid)) continue;
        seen.add(uid);
        const q = questionById[uid];
        if (!q || q.type !== 'mcq') continue;
        const diff = q.difficulty === 'easy' ? 'easy' : q.difficulty === 'hard' ? 'hard' : 'medium';
        total[diff] += 1;
        const row = ledgerByQuestionId[uid];
        if (!row) {
            unseen[diff] += 1;
        } else if (isLedgerRowWrong(row)) {
            wrong[diff] += 1;
        }
    }
    return { total, new: unseen, wrong };
};

const shuffleArray = (items = []) => {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
};

const sortOldestFirstShuffleTies = (items = []) => {
    const shuffled = shuffleArray(items);
    return shuffled.sort((a, b) => a.lastSeenAtMs - b.lastSeenAtMs);
};

const computeRoundNumber = (selectedUids = [], ledgerByQuestionId = {}) => {
    if (!Array.isArray(selectedUids) || selectedUids.length === 0) return 1;
    let minSeen = Infinity;
    for (const rawUid of selectedUids) {
        const row = ledgerByQuestionId[String(rawUid)];
        const seen = Number(row?.timesSeen || 0);
        if (seen < minSeen) minSeen = seen;
    }
    return Number.isFinite(minSeen) ? minSeen + 1 : 1;
};

const DEFAULT_WRONG_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const selectQuickStartUids = ({
    candidateUids = [],
    ledgerByQuestionId = {},
    count = 30,
    freshness = 'fresh',
    excludeUids = new Set(),
    now = new Date(),
    cooldownMs = DEFAULT_WRONG_COOLDOWN_MS,
} = {}) => {
    const normalizedFreshness = ['fresh', 'wrong', 'any'].includes(freshness) ? freshness : 'fresh';
    const targetCount = Math.max(1, Number(count) || 1);
    const excludeSet = new Set([...excludeUids].map(String));
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

    const deduped = [];
    const seenInput = new Set();
    for (const rawUid of candidateUids) {
        const key = String(rawUid);
        if (!key || seenInput.has(key) || excludeSet.has(key)) continue;
        const num = Number(rawUid);
        if (!Number.isFinite(num)) continue;
        seenInput.add(key);
        deduped.push(num);
    }

    const newBucket = [];
    const wrongBucket = [];
    const wrongEligibleBucket = [];
    const doneBucket = [];

    for (const uid of deduped) {
        const key = String(uid);
        const row = ledgerByQuestionId[key];
        if (!row) {
            newBucket.push({ uid, bucket: 'new', lastSeenAtMs: 0 });
            continue;
        }
        const lastSeenAtMs = row.lastSeenAt ? new Date(row.lastSeenAt).getTime() : 0;
        if (isLedgerRowWrong(row)) {
            const entry = { uid, bucket: 'wrong', lastSeenAtMs };
            wrongBucket.push(entry);
            if (!lastSeenAtMs || nowMs - lastSeenAtMs > cooldownMs) {
                wrongEligibleBucket.push(entry);
            }
        } else {
            doneBucket.push({ uid, bucket: 'done', lastSeenAtMs });
        }
    }

    let pickedEntries = [];
    if (normalizedFreshness === 'wrong') {
        pickedEntries = shuffleArray(wrongBucket).slice(0, targetCount);
    } else if (normalizedFreshness === 'any') {
        const ordered = [
            ...shuffleArray(newBucket),
            ...shuffleArray(wrongBucket),
            ...sortOldestFirstShuffleTies(doneBucket),
        ];
        pickedEntries = ordered.slice(0, targetCount);
    } else {
        if (newBucket.length > 0) {
            const ordered = [
                ...shuffleArray(newBucket),
                ...sortOldestFirstShuffleTies(wrongEligibleBucket),
                ...sortOldestFirstShuffleTies(doneBucket),
            ];
            pickedEntries = ordered.slice(0, targetCount);
        }
    }

    const served = { new: 0, wrong: 0, done: 0 };
    const selectedUids = [];
    const pickedSet = new Set();
    for (const entry of pickedEntries) {
        if (pickedSet.has(entry.uid)) continue;
        pickedSet.add(entry.uid);
        selectedUids.push(entry.uid);
        served[entry.bucket] += 1;
    }

    const pool = {
        total: deduped.length,
        new: newBucket.length,
        wrong: wrongBucket.length,
        done: doneBucket.length,
        served,
        freshness: normalizedFreshness,
        exhausted: newBucket.length === 0,
    };

    return {
        selectedUids,
        pool,
        round: computeRoundNumber(selectedUids, ledgerByQuestionId),
    };
};

const selectMixedDifficultyUids = ({
    tiers = { easy: [], medium: [], hard: [] },
    ledgerByQuestionId = {},
    count = 20,
    freshness = 'fresh',
    excludeUids = new Set(),
    now = new Date(),
    cooldownMs = DEFAULT_WRONG_COOLDOWN_MS,
} = {}) => {
    const targetCount = Math.max(1, Number(count) || 20);
    const quotas = {
        easy: Math.round(targetCount * 0.5),
        medium: Math.round(targetCount * 0.35),
    };
    quotas.hard = Math.max(0, targetCount - quotas.easy - quotas.medium);

    const usedUids = new Set([...excludeUids].map(String));
    const combinedUids = [];
    const combinedServed = { new: 0, wrong: 0, done: 0 };

    const tierKeys = ['easy', 'medium', 'hard'];
    for (const tierKey of tierKeys) {
        const tierTarget = quotas[tierKey];
        if (tierTarget <= 0) continue;
        const res = selectQuickStartUids({
            candidateUids: tiers[tierKey] || [],
            ledgerByQuestionId,
            count: tierTarget,
            freshness,
            excludeUids: usedUids,
            now,
            cooldownMs,
        });
        res.selectedUids.forEach((uid) => {
            usedUids.add(String(uid));
            combinedUids.push(uid);
        });
        combinedServed.new += res.pool.served.new;
        combinedServed.wrong += res.pool.served.wrong;
        combinedServed.done += res.pool.served.done;
    }

    if (combinedUids.length < targetCount) {
        const remaining = targetCount - combinedUids.length;
        const allTiers = [...(tiers.easy || []), ...(tiers.medium || []), ...(tiers.hard || [])];
        const fillRes = selectQuickStartUids({
            candidateUids: allTiers,
            ledgerByQuestionId,
            count: remaining,
            freshness,
            excludeUids: usedUids,
            now,
            cooldownMs,
        });
        fillRes.selectedUids.forEach((uid) => {
            usedUids.add(String(uid));
            combinedUids.push(uid);
        });
        combinedServed.new += fillRes.pool.served.new;
        combinedServed.wrong += fillRes.pool.served.wrong;
        combinedServed.done += fillRes.pool.served.done;
    }

    const fullPoolRes = selectQuickStartUids({
        candidateUids: [...(tiers.easy || []), ...(tiers.medium || []), ...(tiers.hard || [])],
        ledgerByQuestionId,
        count: targetCount,
        freshness,
        excludeUids,
        now,
        cooldownMs,
    });

    return {
        selectedUids: combinedUids,
        pool: {
            ...fullPoolRes.pool,
            served: combinedServed,
        },
        round: computeRoundNumber(combinedUids, ledgerByQuestionId),
    };
};

const buildSeenBulkOps = (userId, subject, evaluated = [], seenAt = new Date()) => {
    if (!userId || !subject || !Array.isArray(evaluated)) return [];
    const normalizedSubject = String(subject).toLowerCase();
    const ops = [];
    const seenIds = new Set();

    for (const item of evaluated) {
        if (!item || item.selectedIndex === null || item.selectedIndex === undefined) continue;
        const idx = Number(item.selectedIndex);
        if (!Number.isInteger(idx) || idx < 0) continue;
        const qId = String(item.questionId || '').trim();
        if (!qId || seenIds.has(qId)) continue;
        seenIds.add(qId);

        const isCorrect = Boolean(item.isCorrect);
        ops.push({
            updateOne: {
                filter: {
                    userId,
                    subject: normalizedSubject,
                    questionId: qId,
                },
                update: {
                    $inc: isCorrect ? { timesSeen: 1 } : { timesSeen: 1, timesWrong: 1 },
                    $set: {
                        lastCorrect: isCorrect,
                        lastSeenAt: seenAt,
                    },
                    $setOnInsert: isCorrect
                        ? { firstSeenAt: seenAt, timesWrong: 0 }
                        : { firstSeenAt: seenAt },
                },
                upsert: true,
            },
        });
    }

    return ops;
};

const pickSpreadUids = (buckets = [], targetCount = 10) => {
    const selected = [];
    const seen = new Set();
    const cleanBuckets = buckets
        .map((b) => shuffleArray(b))
        .filter((b) => b.length > 0);

    if (cleanBuckets.length === 0) return [];

    let idx = 0;
    while (selected.length < targetCount) {
        let addedInRound = false;
        for (const bucket of cleanBuckets) {
            if (selected.length >= targetCount) break;
            if (idx < bucket.length) {
                const uid = bucket[idx];
                if (!seen.has(uid)) {
                    seen.add(uid);
                    selected.push(uid);
                }
                addedInRound = true;
            }
        }
        if (!addedInRound) break;
        idx += 1;
    }

    return shuffleArray(selected);
};

module.exports = {
    normalizeExamName,
    parseSubTopicPyqMeta,
    isQuestionPyq,
    resolvePyqExam,
    resolvePyqYear,
    computeDifficultyCounts,
    computeDifficultyBreakdown,
    isLedgerRowWrong,
    computeRoundNumber,
    selectQuickStartUids,
    selectMixedDifficultyUids,
    buildSeenBulkOps,
    shuffleArray,
    pickSpreadUids,
};
