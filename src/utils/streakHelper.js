const moment = require('moment-timezone');

const IST_TZ = 'Asia/Kolkata';
const STREAK_MILESTONES = [3, 7, 14, 30];

const getISTDateString = (date = new Date()) =>
    moment(date).tz(IST_TZ).format('YYYY-MM-DD');

// minAnswered: Q-Bank runs need >=5 answered questions to count as a study day; legacy callers (login, NeuronZ) pass 0.
const evaluateCurriculumStreak = (gamification = {}, answeredCount = 0, now = new Date(), minAnswered = 5) => {
    const currentStreak = Number(gamification.currentStreak || 0);
    const longestStreak = Number(gamification.longestStreak || 0);
    const streakFreezes = Number(gamification.streakFreezes || 0);
    const lastStudyDate = gamification.lastStudyDate || null;

    if (Number(answeredCount) < minAnswered) {
        return {
            updated: false,
            currentStreak,
            longestStreak,
            streakFreezes,
            streakIncreased: false,
            freezeConsumed: false,
            milestoneStreak: null,
        };
    }

    const nowIST = moment(now).tz(IST_TZ);
    const todayStr = nowIST.format('YYYY-MM-DD');
    const yesterdayStr = nowIST.clone().subtract(1, 'day').format('YYYY-MM-DD');
    const twoDaysAgoStr = nowIST.clone().subtract(2, 'days').format('YYYY-MM-DD');
    const lastStr = lastStudyDate ? getISTDateString(lastStudyDate) : null;

    let nextStreak = currentStreak;
    let nextFreezes = streakFreezes;
    let streakIncreased = false;
    let freezeConsumed = false;

    if (!lastStr) {
        nextStreak = 1;
        streakIncreased = true;
    } else if (lastStr === todayStr) {
        return {
            updated: false,
            currentStreak: Math.max(currentStreak, 1),
            longestStreak: Math.max(longestStreak, currentStreak, 1),
            streakFreezes,
            streakIncreased: false,
            freezeConsumed: false,
            milestoneStreak: null,
        };
    } else if (lastStr === yesterdayStr) {
        nextStreak = currentStreak + 1;
        streakIncreased = true;
        if (nextStreak > 0 && nextStreak % 7 === 0 && nextFreezes < 2) {
            nextFreezes += 1;
        }
    } else if (lastStr === twoDaysAgoStr && streakFreezes > 0) {
        nextFreezes -= 1;
        nextStreak = Math.max(currentStreak, 1);
        freezeConsumed = true;
    } else {
        nextStreak = 1;
        streakIncreased = currentStreak === 0;
    }

    const nextLongest = Math.max(longestStreak, nextStreak);
    const milestoneStreak =
        streakIncreased && STREAK_MILESTONES.includes(nextStreak) ? nextStreak : null;

    return {
        updated: true,
        currentStreak: nextStreak,
        longestStreak: nextLongest,
        streakFreezes: nextFreezes,
        lastStudyDate: now,
        streakIncreased,
        freezeConsumed,
        milestoneStreak,
    };
};

module.exports = {
    IST_TZ,
    STREAK_MILESTONES,
    getISTDateString,
    evaluateCurriculumStreak,
};
