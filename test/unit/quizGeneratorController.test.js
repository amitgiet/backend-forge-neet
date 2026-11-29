jest.mock('../../src/services/quizGeneratorService', () => ({
  generateQuizForTopic: jest.fn(),
  getQuizById: jest.fn(),
  getUserQuizzes: jest.fn(),
  submitQuizAttempt: jest.fn(),
  deleteQuiz: jest.fn()
}));

jest.mock('../../src/models/QuizMeta', () => ({
  findById: jest.fn()
}));

const quizGeneratorController = require('../../src/controllers/quizGeneratorController');
const QuizGeneratorService = require('../../src/services/quizGeneratorService');
const QuizMeta = require('../../src/models/QuizMeta');

describe('quizGeneratorController Ownership & Attempt Hydration', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      params: { quizId: 'quiz123' },
      user: { _id: 'studentA' }
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn()
    };
    next = jest.fn();
  });

  describe('getQuiz', () => {
    test('returns 200 with quiz data when requested by the quiz owner', async () => {
      const mockQuiz = {
        _id: 'quiz123',
        ownerUserId: 'studentA',
        topic: 'Cell Cycle',
        questions: [{ question: 'Q1?', options: ['A', 'B', 'C', 'D'], correctAnswer: 1 }]
      };
      QuizGeneratorService.getQuizById.mockResolvedValue(mockQuiz);

      await quizGeneratorController.getQuiz(req, res, next);

      expect(QuizGeneratorService.getQuizById).toHaveBeenCalledWith('quiz123');
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: mockQuiz
      });
    });

    test('returns 403 when Student B requests Student A quiz', async () => {
      req.user = { _id: 'studentB' };
      QuizGeneratorService.getQuizById.mockResolvedValue({
        _id: 'quiz123',
        ownerUserId: 'studentA',
        topic: 'Cell Cycle'
      });

      await quizGeneratorController.getQuiz(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          message: 'Not authorized to access this quiz'
        })
      );
    });

    test('returns 403 when quiz has no ownerUserId', async () => {
      QuizGeneratorService.getQuizById.mockResolvedValue({
        _id: 'quiz123',
        topic: 'Legacy Quiz'
      });

      await quizGeneratorController.getQuiz(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          message: 'Not authorized to access this quiz'
        })
      );
    });

    test('returns 404 when quizId does not exist', async () => {
      QuizGeneratorService.getQuizById.mockRejectedValue(new Error('Failed to fetch quiz: Quiz not found'));

      await quizGeneratorController.getQuiz(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 404
        })
      );
    });
  });

  describe('getQuizStats', () => {
    test('returns 200 with sorted attempts containing score, percentage, timeTaken, and wrongQuestionIndexes', async () => {
      const olderAttempt = {
        userId: 'studentA',
        attemptDate: '2026-11-20T10:00:00.000Z',
        score: 2,
        totalQuestions: 5,
        percentage: 40,
        timeTaken: 120,
        wrongQuestionIndexes: [0, 2, 4]
      };
      const newerAttempt = {
        userId: 'studentA',
        attemptDate: '2026-11-25T10:00:00.000Z',
        score: 4,
        totalQuestions: 5,
        percentage: 80,
        timeTaken: 95,
        wrongQuestionIndexes: [1]
      };
      const foreignAttempt = {
        userId: 'studentB',
        attemptDate: '2026-11-28T10:00:00.000Z',
        score: 5,
        totalQuestions: 5,
        percentage: 100,
        timeTaken: 60,
        wrongQuestionIndexes: []
      };

      QuizMeta.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: 'quiz123',
          ownerUserId: 'studentA',
          topic: 'Genetics',
          totalQuestions: 5,
          totalAttempts: 2,
          avgScore: 3,
          attempts: [olderAttempt, foreignAttempt, newerAttempt]
        })
      });

      await quizGeneratorController.getQuizStats(req, res, next);

      expect(QuizMeta.findById).toHaveBeenCalledWith('quiz123');
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          quizId: 'quiz123',
          topic: 'Genetics',
          totalAttempts: 2,
          avgScore: 3,
          totalMarks: 5,
          attempts: [newerAttempt, olderAttempt]
        }
      });

      const returnedAttempts = res.json.mock.calls[0][0].data.attempts;
      expect(returnedAttempts[0]).toEqual(
        expect.objectContaining({
          score: 4,
          totalQuestions: 5,
          percentage: 80,
          timeTaken: 95,
          wrongQuestionIndexes: [1]
        })
      );
    });

    test('returns 403 when Student B requests Student A quiz stats', async () => {
      req.user = { id: 'studentB' };
      QuizMeta.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: 'quiz123',
          ownerUserId: 'studentA',
          topic: 'Genetics',
          totalQuestions: 5,
          attempts: []
        })
      });

      await quizGeneratorController.getQuizStats(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          message: 'Not authorized to view stats for this quiz'
        })
      );
    });

    test('returns 404 when quizId does not exist', async () => {
      QuizMeta.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue(null)
      });

      await quizGeneratorController.getQuizStats(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 404,
          message: 'Quiz not found'
        })
      );
    });

    test('returns 404 when quizId triggers Mongoose CastError', async () => {
      const castError = new Error('Cast to ObjectId failed');
      castError.name = 'CastError';
      QuizMeta.findById.mockReturnValue({
        lean: jest.fn().mockRejectedValue(castError)
      });

      await quizGeneratorController.getQuizStats(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 404,
          message: 'Quiz not found'
        })
      );
    });
  });
});
