const User = require('../models/User');
const ImportedCurriculum = require('../models/ImportedCurriculum');
const { docStats } = require('../utils/qbankSourceMeta');


let questionBankTotalCache = { value: 92999, expiresAt: 0 };
const getQuestionBankTotal = async () => {
    if (questionBankTotalCache.expiresAt > Date.now()) return questionBankTotalCache.value;
    try {
        // Counting the whole collection on every /me call was slow; the number changes rarely, so cache it.
        const value = await ImportedQuestion.countDocuments({ isActive: { $ne: false } });
        questionBankTotalCache = { value, expiresAt: Date.now() + 30 * 60 * 1000 };
    } catch (_) {
        questionBankTotalCache.expiresAt = Date.now() + 60 * 1000;
    }
    return questionBankTotalCache.value;
};

let qbankTotalsCache = { data: null, expiresAt: 0 };
const getQbankTotals = async () => {
    if (qbankTotalsCache.data && qbankTotalsCache.expiresAt > Date.now()) return qbankTotalsCache.data;
    try {
        const docs = await ImportedCurriculum.find(
            { isHidden: { $ne: true } },
            { 'topics.topic': 1, 'topics.sub_topics.uids': 1 }
        ).lean();
        const totalQuestions = docs.reduce((n, d) => n + docStats(d.topics || []).question_count, 0);
        qbankTotalsCache = { data: { totalQuestions }, expiresAt: Date.now() + 10 * 60 * 1000 };
        return qbankTotalsCache.data;
    } catch (_) {
        return { totalQuestions: null };
    }
};
const Token = require('../models/Token');
const OtpVerification = require('../models/OtpVerification');
const fast2smsService = require('../services/sms/fast2sms.service');
const StudySession = require('../models/StudySession');
const TestAttempt = require('../models/TestAttempt');
const QuizMeta = require('../models/QuizMeta');
const ImportedCurriculumQuizRun = require('../models/ImportedCurriculumQuizRun');
const ImportedQuestion = require('../models/ImportedQuestion');
const Challenge = require('../models/Challenge');
const ErrorResponse = require('../utils/errorResponse');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { ensureReferralForUser } = require('../services/referral.service');

const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');

// Helper to generate numeric OTP
const generateOTP = () => {
    return Math.floor(100000 + Math.random() * 900000).toString();
};

const formatMinutes = (minutes) => {
    if (!minutes || minutes <= 0) return '0m';

    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;

    if (hours === 0) return `${remainingMinutes}m`;
    if (remainingMinutes === 0) return `${hours}h`;
    return `${hours}h ${remainingMinutes}m`;
};

const formatLocalDate = (dateValue) => {
    const d = new Date(dateValue);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

// @desc    Register user
// @route   POST /api/v1/auth/register
// @access  Public
exports.register = async (req, res, next) => {
    try {
        const {
            name,
            email,
            password,
            phone,
            primaryExam,
            targetYear,
            class: userClass,
            preferredLanguage,
            fcmToken,
            timezone,
            userAgent
        } = req.body;

        // Check if user exists
        const existingUser = await User.findOne({ email });
        if (existingUser) {
            return res.status(400).json({
                success: false,
                error: 'User already exists with this email'
            });
        }

        // OTP flow is temporarily disabled: allow optional phone at signup.
        const isPhoneVerified = false;

        // Create user
        const user = await User.create({
            name,
            email,
            password,
            phone,
            isPhoneVerified,
            primaryExam: primaryExam || 'NEET_UG',
            exams: [{
                examType: primaryExam || 'NEET_UG',
                targetYear: targetYear || new Date().getFullYear() + 1,
                isActive: true
            }],
            profile: {
                class: userClass || 12,
                preferredLanguage: preferredLanguage || 'en'
            }
        });

        if (fcmToken) {
            await Token.findOneAndUpdate(
                { fcmToken },
                { user: user._id, fcmToken, timezone: timezone || 'UTC', userAgent: userAgent || 'mobile_app' },
                { upsert: true, new: true }
            );
        }

        sendTokenResponse(user, 201, res);

    } catch (error) {
        next(error);
    }
};

// @desc    Login user
// @route   POST /api/v1/auth/login
// @access  Public
exports.login = async (req, res, next) => {
    try {
        const { email, password, fcmToken, timezone, userAgent } = req.body;

        // Validate email & password
        if (!email || !password) {
            return res.status(400).json({
                success: false,
                error: 'Please provide an email and password'
            });
        }

        // Check for user (include password field)
        const user = await User.findOne({ email }).select('+password');

        if (!user) {
            return res.status(401).json({
                success: false,
                error: 'Invalid credentials'
            });
        }

        // Check if password matches
        const isMatch = await user.matchPassword(password);

        if (!isMatch) {
            return res.status(401).json({
                success: false,
                error: 'Invalid credentials'
            });
        }

        // Update last login and streak
        user.lastLoginAt = new Date();
        user.updateStreak();
        await user.save({ validateBeforeSave: false });

        if (fcmToken) {
            await Token.findOneAndUpdate(
                { fcmToken },
                { user: user._id, fcmToken, timezone: timezone || 'UTC', userAgent: userAgent || 'mobile_app' },
                { upsert: true, new: true }
            );
        }

        sendTokenResponse(user, 200, res);

    } catch (error) {
        next(error);
    }
};

// @desc    Get current logged in user
// @route   GET /api/v1/auth/me
// @access  Private
exports.getMe = async (req, res, next) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }

        // Backfill referral code for legacy users who signed up before referral rollout.
        if (!user.referralCode) {
            await ensureReferralForUser(user);
        }

        // Fast path for the app-start auth check (AuthContext): just who the user is, no stats/aggregates.
        if (req.query?.lite === '1') {
            const liteUser = user.toObject();
            delete liteUser.password;
            return res.json({ success: true, data: liteUser });
        }

        const totalQuestionsInBank = await getQuestionBankTotal();

        // Questions actually reachable in the Q-Bank (visible curriculum, no bookmark duplicates) — the raw DB total above includes Hindi twins/unlinked imports.
        const qbankStats = await getQbankTotals();

        // Calculate real actual question attempts across test attempts and curriculum quiz runs
        const [testAgg, currAgg] = await Promise.all([
            TestAttempt.aggregate([
                { $match: { userId: user._id, status: { $in: ['submitted', 'COMPLETED'] } } },
                {
                    $group: {
                        _id: null,
                        attempted: { $sum: { $ifNull: ['$results.attempted', 0] } },
                        correct: { $sum: { $ifNull: ['$results.correct', 0] } }
                    }
                }
            ]),
            ImportedCurriculumQuizRun.aggregate([
                { $match: { userId: user._id, status: 'submitted' } },
                {
                    $group: {
                        _id: null,
                        attempted: { $sum: { $ifNull: ['$totalQuestions', 0] } },
                        correct: { $sum: { $ifNull: ['$correctAnswers', 0] } }
                    }
                }
            ])
        ]);

        const totalTestAttempted = testAgg[0]?.attempted || 0;
        const totalTestCorrect = testAgg[0]?.correct || 0;
        const totalCurrAttempted = currAgg[0]?.attempted || 0;
        const totalCurrCorrect = currAgg[0]?.correct || 0;

        const realTotalAttempted = Math.max(Number(user.analytics?.totalQuestionsAttempted || 0), totalTestAttempted + totalCurrAttempted);
        const realTotalCorrect = Math.max(Number(user.analytics?.totalQuestionsCorrect || 0), totalTestCorrect + totalCurrCorrect);
        const realOverallAccuracy = realTotalAttempted > 0 ? Math.round((realTotalCorrect / realTotalAttempted) * 100) : 0;

        if (user.analytics?.totalQuestionsAttempted !== realTotalAttempted) {
            user.analytics.totalQuestionsAttempted = realTotalAttempted;
            user.analytics.totalQuestionsCorrect = realTotalCorrect;
            user.analytics.overallAccuracy = realOverallAccuracy;
            await user.save().catch(() => {});
        }

        const userData = user.toObject();
        userData.totalQuestionsInBank = totalQuestionsInBank;
        userData.qbankStats = qbankStats;
        userData.analytics.totalQuestionsAttempted = realTotalAttempted;
        userData.analytics.totalQuestionsCorrect = realTotalCorrect;
        userData.analytics.overallAccuracy = realOverallAccuracy;

        res.status(200).json({
            success: true,
            data: userData
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Update user profile
// @route   PUT /api/v1/auth/profile
// @access  Private
exports.updateProfile = async (req, res, next) => {
    try {
        const fieldsToUpdate = {
            name: req.body.name,
            phone: req.body.phone,
            'profile.class': req.body.class,
            'profile.coachingInstitute': req.body.coachingInstitute,
            'profile.preferredLanguage': req.body.preferredLanguage,
            'profile.studyHoursPerDay': req.body.studyHoursPerDay,
            'profile.state': req.body.state,
            'profile.city': req.body.city,
            'profile.targetYear': req.body.profile?.targetYear,
            'profile.boardPercentage': req.body.profile?.boardPercentage,
            'profile.mockScore': req.body.profile?.mockScore,
            'profile.weakSubjects': req.body.profile?.weakSubjects,
            'profile.studyStyle': req.body.profile?.studyStyle
        };

        // Remove undefined fields
        Object.keys(fieldsToUpdate).forEach(key =>
            fieldsToUpdate[key] === undefined && delete fieldsToUpdate[key]
        );

        const user = await User.findByIdAndUpdate(
            req.user.id,
            fieldsToUpdate,
            {
                new: true,
                runValidators: true
            }
        );

        res.status(200).json({
            success: true,
            data: user
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Update onboarding progress
// @route   PUT /api/v1/auth/onboarding
// @access  Private
exports.updateOnboarding = async (req, res, next) => {
    try {
        const { step, completed, data } = req.body;

        const updateFields = {
            'onboarding.currentStep': step
        };

        if (completed) {
            updateFields['onboarding.completed'] = true;
            updateFields['onboarding.completedAt'] = new Date();
        }

        if (data) {
            Object.keys(data).forEach(key => {
                updateFields[`profile.${key}`] = data[key];
            });
        }

        const user = await User.findByIdAndUpdate(
            req.user.id,
            updateFields,
            { new: true, runValidators: true }
        );

        res.status(200).json({
            success: true,
            data: user
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Update password
// @route   PUT /api/v1/auth/password
// @access  Private
exports.updatePassword = async (req, res, next) => {
    try {
        const user = await User.findById(req.user.id).select('+password');

        // Check current password
        if (!(await user.matchPassword(req.body.currentPassword))) {
            return res.status(401).json({
                success: false,
                error: 'Password is incorrect'
            });
        }

        user.password = req.body.newPassword;
        await user.save();

        sendTokenResponse(user, 200, res);

    } catch (error) {
        next(error);
    }
};

// @desc    Logout user / clear cookie
// @route   GET|POST /api/v1/auth/logout
// @access  Private
exports.logout = async (req, res, next) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (userId) {
            await User.findByIdAndUpdate(userId, {
                $inc: { tokenVersion: 1 }
            });
        }

        const rawToken = typeof req.body?.fcmToken === 'string' ? req.body.fcmToken.trim() : '';
        if (rawToken && userId) {
            await Token.deleteOne({ user: userId, fcmToken: rawToken });
        }

        res.cookie('token', 'none', {
            expires: new Date(Date.now() + 10 * 1000),
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            path: '/'
        });

        res.status(200).json({
            success: true,
            message: 'Logged out from all sessions',
            data: {}
        });
    } catch (error) {
        next(error);
    }
};

exports.deleteAccount = async (req, res, next) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (!userId) {
            return res.status(401).json({ success: false, error: 'Not authorized' });
        }

        await Token.deleteMany({ user: userId });
        await User.findByIdAndDelete(userId);

        res.cookie('token', 'none', {
            expires: new Date(Date.now() + 10 * 1000),
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            path: '/'
        });

        res.status(200).json({
            success: true,
            message: 'Account deleted permanently',
            data: {}
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Add exam to user profile
// @route   POST /api/v1/auth/exams
// @access  Private
exports.addExam = async (req, res, next) => {
    try {
        const { examType, targetYear, targetScore } = req.body;

        const user = await User.findById(req.user.id);

        // Check if exam already exists
        const examExists = user.exams.find(e => e.examType === examType && e.isActive);
        if (examExists) {
            return res.status(400).json({
                success: false,
                error: 'Exam already added to your profile'
            });
        }

        user.exams.push({
            examType,
            targetYear,
            targetScore,
            isActive: true
        });

        await user.save();

        res.status(200).json({
            success: true,
            data: user
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Get user dashboard stats
// @route   GET /api/v1/auth/dashboard
// @access  Private
exports.getDashboard = async (req, res, next) => {
    try {
        const user = await User.findById(req.user.id);
        const StudyPlan = require('../models/StudyPlan');

        // Get recent test attempts
        const recentTests = await TestAttempt.find({
            userId: req.user.id,
            status: 'COMPLETED'
        })
            .sort({ submittedAt: -1 })
            .limit(5);

        // Get active study plan
        const activePlan = await StudyPlan.findOne({
            userId: req.user.id,
            status: 'ACTIVE'
        });

        // Calculate today's progress
        const todaysTasks = activePlan ? activePlan.getTodaysTasks() : null;

        // Get top 3 weaknesses
        const topWeaknesses = user.getTopWeaknesses(3);

        // Dashboard data
        const dashboard = {
            user: {
                name: user.name,
                level: user.gamification.level,
                totalXP: user.gamification.totalXP,
                coins: user.gamification.coins,
                currentStreak: user.gamification.currentStreak,
                longestStreak: user.gamification.longestStreak,
                subscription: user.subscription.plan
            },

            analytics: {
                predictedScore: user.analytics.predictedScore,
                overallAccuracy: user.analytics.overallAccuracy,
                totalStudyTime: user.analytics.totalStudyTime,
                totalMocksAttempted: user.analytics.totalMocksAttempted,
                weeklyProgress: {
                    goal: user.analytics.weeklyGoalHours,
                    completed: user.analytics.weeklyCompletedHours,
                    percentage: Math.round((user.analytics.weeklyCompletedHours / user.analytics.weeklyGoalHours) * 100)
                }
            },

            weaknesses: topWeaknesses,

            recentTests: recentTests.map(test => ({
                testId: test.testId,
                score: test.score.marksObtained,
                totalMarks: test.score.totalMarks,
                percentage: test.score.percentage,
                submittedAt: test.submittedAt
            })),

            todaysPlan: todaysTasks ? {
                totalTasks: todaysTasks.tasks.length,
                completedTasks: todaysTasks.tasks.filter(t => t.isCompleted).length,
                studyHours: todaysTasks.dailyGoal.studyHours,
                completedHours: todaysTasks.dailyGoal.completedHours
            } : null,

            studyPlan: activePlan ? {
                id: activePlan._id,
                title: activePlan.title,
                progress: activePlan.progress.overallProgress,
                isOnTrack: activePlan.isOnTrack()
            } : null
        };

        res.status(200).json({
            success: true,
            data: dashboard
        });

    } catch (error) {
        next(error);
    }
};

// @desc    Get today's progress stats for dashboard card
// @route   GET /api/v1/auth/today-progress
// @access  Private
exports.getTodayProgress = async (req, res, next) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.user._id)) {
            return res.status(200).json({
                success: true,
                data: {
                    date: formatLocalDate(new Date()),
                    studyTimeMinutes: 0,
                    questionsAttempted: 0,
                    correctAnswers: 0,
                    accuracy: 0,
                    formattedStudyTime: '0m',
                    chaptersCovered: 0,
                    subjectBreakdown: { biology: 0, chemistry: 0, physics: 0 },
                    resourcesViewedToday: 0,
                    topperStudyMinutes: 0,
                }
            });
        }

        const userId = new mongoose.Types.ObjectId(req.user._id);
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        // Try to load resource log model (will exist after Phase 2)
        let ToppersResourceLog;
        try { ToppersResourceLog = require('../models/ToppersResourceLog'); } catch (_) { }

        const [sessionAgg, testAgg, generatedQuizAgg, curriculumAgg, curriculumSubjectAgg, resourceAgg] = await Promise.all([
            StudySession.aggregate([
                {
                    $match: {
                        userId,
                        status: 'COMPLETED',
                        startTime: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        studyTimeMinutes: { $sum: { $ifNull: ['$duration', 0] } },
                        questionsAttempted: { $sum: { $ifNull: ['$questionsSolved', 0] } }
                    }
                }
            ]),
            TestAttempt.aggregate([
                {
                    $match: {
                        userId,
                        status: 'submitted',
                        submittedAt: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        questionsAttempted: { $sum: { $ifNull: ['$results.attempted', 0] } },
                        correctAnswers: { $sum: { $ifNull: ['$results.correct', 0] } },
                        studyTimeSeconds: { $sum: { $ifNull: ['$results.timeAnalysis.totalTime', 0] } }
                    }
                }
            ]),
            QuizMeta.aggregate([
                { $match: { ownerUserId: userId } },
                { $unwind: '$attempts' },
                {
                    $match: {
                        'attempts.userId': userId,
                        'attempts.attemptDate': { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        questionsAttempted: { $sum: { $ifNull: ['$attempts.totalQuestions', 0] } },
                        correctAnswers: { $sum: { $ifNull: ['$attempts.score', 0] } },
                        studyTimeSeconds: { $sum: { $ifNull: ['$attempts.timeTaken', 0] } }
                    }
                }
            ]),
            // Curriculum browser quiz runs – totals
            ImportedCurriculumQuizRun.aggregate([
                {
                    $match: {
                        userId,
                        status: 'submitted',
                        submittedAt: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        questionsAttempted: { $sum: { $ifNull: ['$totalQuestions', 0] } },
                        correctAnswers: { $sum: { $ifNull: ['$correctAnswers', 0] } },
                        elapsedSeconds: { $sum: { $ifNull: ['$elapsedSeconds', 0] } },
                        chaptersCovered: { $addToSet: '$chapterId' }
                    }
                }
            ]),
            // Curriculum browser quiz runs – per subject breakdown
            ImportedCurriculumQuizRun.aggregate([
                {
                    $match: {
                        userId,
                        status: 'submitted',
                        submittedAt: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: '$subject',
                        questionsAttempted: { $sum: { $ifNull: ['$totalQuestions', 0] } }
                    }
                }
            ]),
            // Toppers resource log (optional – only if model exists)
            ToppersResourceLog
                ? ToppersResourceLog.aggregate([
                    {
                        $match: {
                            userId,
                            viewedAt: { $gte: startOfDay, $lte: endOfDay }
                        }
                    },
                    {
                        $group: {
                            _id: null,
                            count: { $sum: 1 },
                            totalSeconds: { $sum: { $ifNull: ['$durationSeconds', 0] } }
                        }
                    }
                ])
                : Promise.resolve([]),
        ]);

        const sessionData = sessionAgg[0] || { studyTimeMinutes: 0, questionsAttempted: 0 };
        const testData = testAgg[0] || { questionsAttempted: 0, correctAnswers: 0, studyTimeSeconds: 0 };
        const generatedData = generatedQuizAgg[0] || { questionsAttempted: 0, correctAnswers: 0, studyTimeSeconds: 0 };
        const currData = curriculumAgg[0] || { questionsAttempted: 0, correctAnswers: 0, elapsedSeconds: 0, chaptersCovered: [] };
        const resourceData = resourceAgg[0] || { count: 0, totalSeconds: 0 };

        // Subject breakdown from curriculum runs
        const subjectBreakdown = { biology: 0, chemistry: 0, physics: 0 };
        curriculumSubjectAgg.forEach(s => {
            if (s._id && subjectBreakdown[s._id] !== undefined) {
                subjectBreakdown[s._id] = s.questionsAttempted;
            }
        });

        const studyTimeMinutes = Math.max(
            0,
            Math.round(
                Number(sessionData.studyTimeMinutes || 0) +
                Number(testData.studyTimeSeconds || 0) / 60 +
                Number(generatedData.studyTimeSeconds || 0) / 60 +
                Number(currData.elapsedSeconds || 0) / 60
            )
        );

        const questionsAttempted = Math.max(
            0,
            Number(sessionData.questionsAttempted || 0) +
            Number(testData.questionsAttempted || 0) +
            Number(generatedData.questionsAttempted || 0) +
            Number(currData.questionsAttempted || 0)
        );

        const correctAnswers = Math.max(
            0,
            Number(testData.correctAnswers || 0) +
            Number(generatedData.correctAnswers || 0) +
            Number(currData.correctAnswers || 0)
        );

        const accuracyBase =
            Number(testData.questionsAttempted || 0) +
            Number(generatedData.questionsAttempted || 0) +
            Number(currData.questionsAttempted || 0);
        const accuracy = accuracyBase > 0 ? Math.round((correctAnswers / accuracyBase) * 100) : 0;

        const topperStudyMinutes = Math.round(Number(resourceData.totalSeconds || 0) / 60);

        res.status(200).json({
            success: true,
            data: {
                date: formatLocalDate(startOfDay),
                studyTimeMinutes,
                questionsAttempted,
                correctAnswers,
                accuracy,
                formattedStudyTime: formatMinutes(studyTimeMinutes),
                chaptersCovered: (currData.chaptersCovered || []).length,
                subjectBreakdown,
                resourcesViewedToday: resourceData.count || 0,
                topperStudyMinutes,
            }
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Get dynamic daily performance stats for top hero card
// @route   GET /api/v1/auth/daily-performance
// @access  Private
exports.getDailyPerformance = async (req, res, next) => {
    try {
        if (!req.user || !mongoose.Types.ObjectId.isValid(req.user._id)) {
            return res.status(200).json({
                success: true,
                data: {
                    streak: 0,
                    practicedToday: 0,
                    correctToday: 0,
                    dailyTarget: 50,
                    accuracyToday: 0,
                    overallAccuracy: 0,
                    studyTimeMinutes: 0,
                    completionPercentage: 0,
                }
            });
        }

        const userId = new mongoose.Types.ObjectId(req.user._id);
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const user = await User.findById(userId).select('gamification analytics profile');

        let DailyChallengeAttempt;
        try { DailyChallengeAttempt = require('../models/DailyChallengeAttempt'); } catch (_) { }

        let NcertTopicQuizAttempt;
        try { NcertTopicQuizAttempt = require('../models/NcertTopicQuizAttempt'); } catch (_) { }

        const [sessionAgg, testAgg, generatedQuizAgg, curriculumAgg, dailyChallengeAgg, ncertTopicAgg] = await Promise.all([
            StudySession.aggregate([
                {
                    $match: {
                        userId,
                        status: 'COMPLETED',
                        startTime: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        studyTimeMinutes: { $sum: { $ifNull: ['$duration', 0] } },
                        questionsAttempted: { $sum: { $ifNull: ['$questionsSolved', 0] } }
                    }
                }
            ]),
            TestAttempt.aggregate([
                {
                    $match: {
                        userId,
                        status: 'submitted',
                        submittedAt: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        questionsAttempted: { $sum: { $ifNull: ['$results.attempted', 0] } },
                        correctAnswers: { $sum: { $ifNull: ['$results.correct', 0] } },
                        studyTimeSeconds: { $sum: { $ifNull: ['$results.timeAnalysis.totalTime', 0] } }
                    }
                }
            ]),
            QuizMeta.aggregate([
                { $match: { ownerUserId: userId } },
                { $unwind: '$attempts' },
                {
                    $match: {
                        'attempts.userId': userId,
                        'attempts.attemptDate': { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        questionsAttempted: { $sum: { $ifNull: ['$attempts.totalQuestions', 0] } },
                        correctAnswers: { $sum: { $ifNull: ['$attempts.score', 0] } },
                        studyTimeSeconds: { $sum: { $ifNull: ['$attempts.timeTaken', 0] } }
                    }
                }
            ]),
            ImportedCurriculumQuizRun.aggregate([
                {
                    $match: {
                        userId,
                        status: 'submitted',
                        submittedAt: { $gte: startOfDay, $lte: endOfDay }
                    }
                },
                {
                    $group: {
                        _id: null,
                        questionsAttempted: { $sum: { $ifNull: ['$totalQuestions', 0] } },
                        correctAnswers: { $sum: { $ifNull: ['$correctAnswers', 0] } },
                        elapsedSeconds: { $sum: { $ifNull: ['$elapsedSeconds', 0] } }
                    }
                }
            ]),
            DailyChallengeAttempt
                ? DailyChallengeAttempt.aggregate([
                    {
                        $match: {
                            userId,
                            createdAt: { $gte: startOfDay, $lte: endOfDay }
                        }
                    },
                    {
                        $group: {
                            _id: null,
                            questionsAttempted: { $sum: 10 },
                            correctAnswers: { $sum: { $round: [{ $multiply: [10, { $divide: [{ $ifNull: ['$accuracy', 0] }, 100] }] }, 0] } },
                            elapsedSeconds: { $sum: { $ifNull: ['$timeTakenSeconds', 0] } }
                        }
                    }
                ])
                : Promise.resolve([]),
            NcertTopicQuizAttempt
                ? NcertTopicQuizAttempt.aggregate([
                    {
                        $match: {
                            userId,
                            createdAt: { $gte: startOfDay, $lte: endOfDay }
                        }
                    },
                    {
                        $group: {
                            _id: null,
                            questionsAttempted: { $sum: { $ifNull: ['$totalQuestions', 0] } },
                            correctAnswers: { $sum: { $ifNull: ['$score', 0] } },
                            elapsedSeconds: { $sum: { $ifNull: ['$timeTakenSeconds', 0] } }
                        }
                    }
                ])
                : Promise.resolve([])
        ]);

        const sessionData = sessionAgg[0] || { studyTimeMinutes: 0, questionsAttempted: 0 };
        const testData = testAgg[0] || { questionsAttempted: 0, correctAnswers: 0, studyTimeSeconds: 0 };
        const generatedData = generatedQuizAgg[0] || { questionsAttempted: 0, correctAnswers: 0, studyTimeSeconds: 0 };
        const currData = curriculumAgg[0] || { questionsAttempted: 0, correctAnswers: 0, elapsedSeconds: 0 };
        const challengeData = dailyChallengeAgg[0] || { questionsAttempted: 0, correctAnswers: 0, elapsedSeconds: 0 };
        const ncertData = ncertTopicAgg[0] || { questionsAttempted: 0, correctAnswers: 0, elapsedSeconds: 0 };

        const practicedToday = Math.max(
            0,
            Number(sessionData.questionsAttempted || 0) +
            Number(testData.questionsAttempted || 0) +
            Number(generatedData.questionsAttempted || 0) +
            Number(currData.questionsAttempted || 0) +
            Number(challengeData.questionsAttempted || 0) +
            Number(ncertData.questionsAttempted || 0)
        );

        const correctToday = Math.max(
            0,
            Number(testData.correctAnswers || 0) +
            Number(generatedData.correctAnswers || 0) +
            Number(currData.correctAnswers || 0) +
            Number(challengeData.correctAnswers || 0) +
            Number(ncertData.correctAnswers || 0)
        );

        const accuracyBase =
            Number(testData.questionsAttempted || 0) +
            Number(generatedData.questionsAttempted || 0) +
            Number(currData.questionsAttempted || 0) +
            Number(challengeData.questionsAttempted || 0) +
            Number(ncertData.questionsAttempted || 0);

        const accuracyToday = accuracyBase > 0 ? Math.round((correctToday / accuracyBase) * 100) : 0;
        const overallAccuracy = Number(user?.analytics?.overallAccuracy || 0);
        const streak = Number(user?.gamification?.currentStreak || 0);

        const dailyTarget = 50;
        const completionPercentage = Math.min(100, Math.round((practicedToday / dailyTarget) * 100));

        const studyTimeMinutes = Math.max(
            0,
            Math.round(
                Number(sessionData.studyTimeMinutes || 0) +
                Number(testData.studyTimeSeconds || 0) / 60 +
                Number(generatedData.studyTimeSeconds || 0) / 60 +
                Number(currData.elapsedSeconds || 0) / 60 +
                Number(challengeData.elapsedSeconds || 0) / 60 +
                Number(ncertData.elapsedSeconds || 0) / 60
            )
        );

        res.status(200).json({
            success: true,
            data: {
                streak,
                practicedToday,
                correctToday,
                dailyTarget,
                accuracyToday,
                overallAccuracy,
                studyTimeMinutes,
                completionPercentage
            }
        });
    } catch (error) {
        next(error);
    }
};


// @desc    Get today's quest progress for dashboard card
// @route   GET /api/v1/auth/today-quest
// @access  Private
exports.getTodayQuest = async (req, res, next) => {
    try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const challenge = await Challenge.findOne({
            userId: req.user.id,
            isActive: true,
            status: 'active',
            startDate: { $lte: endOfDay },
            endDate: { $gte: startOfDay }
        }).sort({ createdAt: -1 });

        if (!challenge) {
            return res.status(200).json({
                success: true,
                data: {
                    hasQuest: false,
                    title: "Today's Quest",
                    xpReward: 0,
                    completedQuizzes: 0,
                    targetQuizzes: 0,
                    progressPercentage: 0,
                    stats: {
                        minutesStudied: 0,
                        questions: 0,
                        accuracy: 0
                    }
                }
            });
        }

        const scheduleByDate = challenge.dailySchedule.find((schedule) => {
            const d = new Date(schedule.date);
            d.setHours(0, 0, 0, 0);
            return d.getTime() === startOfDay.getTime() && schedule.isUnlocked;
        });

        const todaySchedule = scheduleByDate || challenge.dailySchedule.find(s => s.isUnlocked && !s.isCompleted);
        const quizzes = todaySchedule?.quizzes || [];
        const completedQuizzes = quizzes.filter(q => q.isCompleted);

        const targetQuizzes = Number(todaySchedule?.targetQuizzes || quizzes.length || 0);
        const completedCount = completedQuizzes.length;
        const progressPercentage = targetQuizzes > 0
            ? Math.round((completedCount / targetQuizzes) * 100)
            : 0;

        const minutesStudied = Math.round(
            completedQuizzes.reduce((sum, q) => sum + (Number(q.timeSpent || 0) / 60), 0)
        );

        const questions = completedQuizzes.reduce((sum, q) => {
            if (Array.isArray(q.questions) && q.questions.length > 0) {
                return sum + q.questions.length;
            }
            return sum + 4;
        }, 0);

        const accuracy = completedCount > 0
            ? Math.round(completedQuizzes.reduce((sum, q) => sum + Number(q.score || 0), 0) / completedCount)
            : 0;

        const xpReward = targetQuizzes * 30;

        res.status(200).json({
            success: true,
            data: {
                hasQuest: true,
                challengeId: challenge._id,
                title: challenge.title || "Today's Quest",
                xpReward,
                completedQuizzes: completedCount,
                targetQuizzes,
                progressPercentage,
                stats: {
                    minutesStudied: Math.max(0, minutesStudied),
                    questions: Math.max(0, questions),
                    accuracy: Math.max(0, accuracy)
                }
            }
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Send OTP for Login
// @route   POST /api/v1/auth/otp/send
// @access  Public
exports.sendOtp = async (req, res, next) => {
    try {
        const { phone } = req.body;

        if (!phone || !/^[6-9]\d{9}$/.test(phone)) {
            return res.status(400).json({
                success: false,
                error: 'Please enter a valid 10-digit mobile number'
            });
        }

        const existingOtp = await OtpVerification.findOne({ phone, expiresAt: { $gt: new Date() } });
        if (existingOtp && existingOtp.lastSentAt && (Date.now() - existingOtp.lastSentAt.getTime() < 30000)) {
            return res.status(429).json({
                success: false,
                error: 'Please wait 30 seconds before requesting a new OTP'
            });
        }

        const otp = crypto.randomInt(100000, 1000000).toString();
        const salt = await bcrypt.genSalt(10);
        const otpHash = await bcrypt.hash(otp, salt);

        await OtpVerification.findOneAndUpdate(
            { phone },
            {
                phone,
                otpHash,
                attempts: 0,
                isVerified: false,
                expiresAt: new Date(Date.now() + 5 * 60 * 1000),
                lastSentAt: new Date()
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        await fast2smsService.sendOtp(phone, otp);

        res.status(200).json({
            success: true,
            message: 'OTP sent successfully'
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Verify OTP and Login
// @route   POST /api/v1/auth/otp/verify
// @access  Public
exports.verifyOtpLogin = async (req, res, next) => {
    try {
        const { phone, otp, fcmToken, timezone, userAgent } = req.body;

        if (!phone || !otp) {
            return res.status(400).json({
                success: false,
                error: 'Please provide phone and OTP'
            });
        }

        const record = await OtpVerification.findOne({
            phone,
            expiresAt: { $gt: new Date() }
        });

        if (!record) {
            return res.status(400).json({
                success: false,
                error: 'Invalid or expired OTP'
            });
        }

        if (record.attempts >= 3) {
            await OtpVerification.deleteOne({ _id: record._id });
            return res.status(400).json({
                success: false,
                error: 'Too many invalid attempts. Please request a new OTP.'
            });
        }

        const isMatch = await bcrypt.compare(otp, record.otpHash);
        if (!isMatch) {
            const nextAttempts = record.attempts + 1;
            if (nextAttempts >= 3) {
                await OtpVerification.deleteOne({ _id: record._id });
                return res.status(400).json({
                    success: false,
                    error: 'Too many invalid attempts. Please request a new OTP.'
                });
            }
            await OtpVerification.updateOne({ _id: record._id }, { $inc: { attempts: 1 } });
            return res.status(400).json({
                success: false,
                error: 'Invalid OTP'
            });
        }

        await OtpVerification.deleteOne({ _id: record._id });

        let user = await User.findOne({ phone });
        if (!user) {
            user = await User.create({
                name: 'NEET Aspirant',
                phone,
                phoneVerifiedOnly: true,
                isPhoneVerified: true,
                primaryExam: 'NEET_UG',
                exams: [{
                    examType: 'NEET_UG',
                    targetYear: new Date().getFullYear() + 1,
                    isActive: true
                }],
                profile: {
                    class: 12,
                    preferredLanguage: 'en'
                }
            });
        } else {
            user.isPhoneVerified = true;
            user.lastLoginAt = new Date();
            user.updateStreak();
            await user.save({ validateBeforeSave: false });
        }

        if (fcmToken) {
            await Token.findOneAndUpdate(
                { fcmToken },
                { user: user._id, fcmToken, timezone: timezone || 'UTC', userAgent: userAgent || 'mobile_app' },
                { upsert: true, new: true }
            );
        }

        sendTokenResponse(user, 200, res);
    } catch (error) {
        next(error);
    }
};

// Helper function to get token from model, create cookie and send response
const sendTokenResponse = (user, statusCode, res) => {
    const token = user.getSignedJwtToken();

    const options = {
        expires: new Date(
            Date.now() + (process.env.JWT_COOKIE_EXPIRE || 30) * 24 * 60 * 60 * 1000
        ),
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/'
    };

    res
        .status(statusCode)
        .cookie('token', token, options)
        .json({
            success: true,
            token,
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                phone: user.phone,
                role: user.role || 'user',
                subscription: user.subscription?.plan || 'free',
                primaryExam: user.primaryExam,
                profile: {
                    preferredLanguage: user.profile?.preferredLanguage || 'en'
                },
                onboardingCompleted: user.onboarding?.completed || false,
                onboardingStep: user.onboarding?.currentStep || 1
            }
        });
};

// @desc    Google login user
// @route   POST /api/v1/auth/google
// @access  Public
exports.googleLogin = async (req, res, next) => {
    try {
        const { idToken, fcmToken, timezone, userAgent } = req.body;

        if (!idToken) {
            return res.status(400).json({ success: false, error: 'Please provide a Google ID token' });
        }

        const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
        const audience = [
            process.env.GOOGLE_CLIENT_ID,
            process.env.GOOGLE_CLIENT_ID_WEB,
            process.env.GOOGLE_CLIENT_ID_ANDROID,
            process.env.GOOGLE_CLIENT_ID_IOS
        ].filter(Boolean);

        let ticket;
        if (audience.length > 0) {
            ticket = await client.verifyIdToken({ idToken, audience });
        } else {
            ticket = await client.verifyIdToken({ idToken });
        }
        const payload = ticket.getPayload();

        const { email, name, picture, sub } = payload;

        let user = await User.findOne({
            $or: [
                { googleId: sub },
                ...(email ? [{ email }] : [])
            ]
        });

        if (!user) {
            user = await User.create({
                name: name || 'NEET Aspirant',
                email,
                avatar: picture,
                fromGoogle: true,
                googleId: sub,
                isEmailVerified: true,
                primaryExam: 'NEET_UG',
                exams: [{
                    examType: 'NEET_UG',
                    targetYear: new Date().getFullYear() + 1,
                    isActive: true
                }],
                profile: {
                    class: 12,
                    preferredLanguage: 'en'
                }
            });
        } else {
            user.fromGoogle = true;
            user.googleId = sub;
            user.isEmailVerified = true;
            if (picture && !user.avatar) user.avatar = picture;
            user.lastLoginAt = new Date();
            user.updateStreak();
            await user.save({ validateBeforeSave: false });
        }

        if (fcmToken) {
            await Token.findOneAndUpdate(
                { fcmToken },
                { user: user._id, fcmToken, timezone: timezone || 'UTC', userAgent: userAgent || 'mobile_app' },
                { upsert: true, new: true }
            );
        }

        sendTokenResponse(user, 200, res);
    } catch (error) {
        console.error('Google Sign-In Error:', error);
        return res.status(401).json({ success: false, error: 'Invalid Google token' });
    }
};
