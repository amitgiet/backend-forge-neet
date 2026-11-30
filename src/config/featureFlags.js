// Dev: on by default. Production: off unless the env var is explicitly set (dark launch).
const DEFAULT_ON = process.env.NODE_ENV !== 'production';

const parseFlag = (envKey, defaultVal = DEFAULT_ON) => {
    const raw = process.env[envKey];
    if (raw === undefined || raw === '') return defaultVal;
    return String(raw).toLowerCase() === 'true' || raw === '1';
};

const getQbankFlags = () => ({
    qb_warmup: parseFlag('QB_FLAG_WARMUP'),
    qb_resume_strip: parseFlag('QB_FLAG_RESUME_STRIP'),
    qb_weak_fix: parseFlag('QB_FLAG_WEAK_FIX'),
    qb_pyq_filter: parseFlag('QB_FLAG_PYQ_FILTER'),
    qb_difficulty: parseFlag('QB_FLAG_DIFFICULTY'),
    qb_streak: parseFlag('QB_FLAG_STREAK'),
    qb_celebrate: parseFlag('QB_FLAG_CELEBRATE'),
    qb_quiz_revise: parseFlag('QB_FLAG_QUIZ_REVISE'),
});

module.exports = { getQbankFlags };
