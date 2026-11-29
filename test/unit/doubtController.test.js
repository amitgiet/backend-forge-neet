const doubtController = require('../../src/controllers/doubtController');

jest.mock('../../src/models/Doubt', () => ({
    findOne: jest.fn(),
    findById: jest.fn(),
    findByIdAndUpdate: jest.fn()
}));

jest.mock('../../services/notificationService', () => ({
    sendEventNotification: jest.fn().mockResolvedValue({ success: true })
}));

const Doubt = require('../../src/models/Doubt');
const NotificationService = require('../../services/notificationService');

describe('doubtController.upvoteDoubt - Atomic Toggle', () => {
    let req;
    let res;
    let next;

    beforeEach(() => {
        jest.clearAllMocks();
        req = {
            params: { id: 'doubt123' },
            user: { _id: 'user456', id: 'user456' }
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
        next = jest.fn();
    });

    test('adds upvote atomically with $addToSet and $inc when user has not upvoted', async () => {
        Doubt.findOne.mockReturnValue({
            select: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue(null)
            })
        });

        Doubt.findByIdAndUpdate.mockReturnValue({
            select: jest.fn().mockResolvedValue({
                _id: 'doubt123',
                upvotes: 5,
                upvotedBy: ['user456']
            })
        });

        await doubtController.upvoteDoubt(req, res, next);

        expect(Doubt.findByIdAndUpdate).toHaveBeenCalledWith(
            'doubt123',
            {
                $addToSet: { upvotedBy: 'user456' },
                $inc: { upvotes: 1 }
            },
            { new: true }
        );

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            upvotes: 5,
            hasUpvoted: true
        }));
    });

    test('removes upvote atomically with $pull and $inc -1 when user previously upvoted', async () => {
        Doubt.findOne.mockReturnValue({
            select: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue({ _id: 'doubt123' })
            })
        });

        Doubt.findByIdAndUpdate.mockReturnValue({
            select: jest.fn().mockResolvedValue({
                _id: 'doubt123',
                upvotes: 4,
                upvotedBy: []
            })
        });

        await doubtController.upvoteDoubt(req, res, next);

        expect(Doubt.findByIdAndUpdate).toHaveBeenCalledWith(
            'doubt123',
            {
                $pull: { upvotedBy: 'user456' },
                $inc: { upvotes: -1 }
            },
            { new: true }
        );

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            upvotes: 4,
            hasUpvoted: false
        }));
    });
});

describe('doubtController.addAnswer', () => {
    let req;
    let res;

    beforeEach(() => {
        jest.clearAllMocks();
        req = {
            params: { id: 'doubt123' },
            user: { _id: 'user789', name: 'Helper' },
            body: {}
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
    });

    test('rejects whitespace-only answer body with 400', async () => {
        req.body = { body: '   ' };

        await doubtController.addAnswer(req, res);

        expect(Doubt.findById).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            error: 'Answer body is required'
        });
    });

    test('trims valid answer body, saves, populates, and returns 201', async () => {
        req.body = { body: '  valid answer  ' };
        const mockDoubt = {
            _id: 'doubt123',
            userId: { _id: 'author123' },
            isHidden: false,
            answers: [],
            save: jest.fn().mockResolvedValue(true),
            populate: jest.fn().mockImplementation(function () {
                this.answers[0].userId = { _id: 'user789', name: 'Helper', avatar: '' };
                return Promise.resolve(this);
            })
        };
        Doubt.findById.mockResolvedValue(mockDoubt);

        await doubtController.addAnswer(req, res);

        expect(mockDoubt.save).toHaveBeenCalled();
        expect(mockDoubt.populate).toHaveBeenCalledWith('answers.userId', 'name avatar');
        expect(NotificationService.sendEventNotification).toHaveBeenCalledWith(
            'author123',
            'doubt_answered',
            expect.any(String),
            expect.any(String),
            null,
            expect.objectContaining({
                screen: '/(auth)/doubts/[id]',
                params: { id: 'doubt123' },
                collapseTag: 'doubt_doubt123',
                cooldownMinutes: 5
            })
        );
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: expect.objectContaining({
                body: 'valid answer',
                userId: { _id: 'user789', name: 'Helper', avatar: '' }
            })
        });
    });

    test('returns 404 when doubt is not found or hidden', async () => {
        req.body = { body: 'valid answer' };
        Doubt.findById.mockResolvedValue({ _id: 'doubt123', isHidden: true });

        await doubtController.addAnswer(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Doubt not found' });
    });
});

describe('doubtController.acceptAnswer', () => {
    let req;
    let res;

    beforeEach(() => {
        jest.clearAllMocks();
        req = {
            params: { id: 'doubt123', aid: 'ans2' },
            user: { _id: 'author123' }
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
    });

    test('returns 403 for non-author user', async () => {
        req.user = { _id: 'otherUser' };
        const mockDoubt = {
            _id: 'doubt123',
            userId: { _id: 'author123' },
            answers: []
        };
        Doubt.findById.mockResolvedValue(mockDoubt);

        await doubtController.acceptAnswer(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            error: 'Only the doubt author can accept an answer'
        });
    });

    test('returns 200 and sets isResolved true for doubt author', async () => {
        const ans1 = { _id: 'ans1', userId: 'u1', isAccepted: true };
        const ans2 = { _id: 'ans2', userId: 'u2', isAccepted: false };
        const answers = [ans1, ans2];
        answers.id = jest.fn((aid) => answers.find((a) => a._id === aid) || null);

        const mockDoubt = {
            _id: 'doubt123',
            userId: 'author123',
            isResolved: false,
            answers,
            save: jest.fn().mockResolvedValue(true)
        };
        Doubt.findById.mockResolvedValue(mockDoubt);

        await doubtController.acceptAnswer(req, res);

        expect(ans1.isAccepted).toBe(false);
        expect(ans2.isAccepted).toBe(true);
        expect(mockDoubt.isResolved).toBe(true);
        expect(mockDoubt.save).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: { answerId: 'ans2', isResolved: true }
        });
    });
});

describe('doubtController.resolveDoubt', () => {
    let req;
    let res;

    beforeEach(() => {
        jest.clearAllMocks();
        req = {
            params: { id: 'doubt123' },
            user: { id: 'author123' }
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
    });

    test('returns 403 for non-author user', async () => {
        req.user = { _id: 'otherUser' };
        Doubt.findById.mockResolvedValue({
            _id: 'doubt123',
            userId: { _id: 'author123' },
            isResolved: false
        });

        await doubtController.resolveDoubt(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            error: 'Not authorized'
        });
    });

    test('toggles isResolved cleanly between true and false for author', async () => {
        const mockDoubt = {
            _id: 'doubt123',
            userId: 'author123',
            isResolved: false,
            save: jest.fn().mockResolvedValue(true)
        };
        Doubt.findById.mockResolvedValue(mockDoubt);

        await doubtController.resolveDoubt(req, res);

        expect(mockDoubt.isResolved).toBe(true);
        expect(mockDoubt.save).toHaveBeenCalledTimes(1);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: { isResolved: true }
        });

        await doubtController.resolveDoubt(req, res);

        expect(mockDoubt.isResolved).toBe(false);
        expect(mockDoubt.save).toHaveBeenCalledTimes(2);
        expect(res.json).toHaveBeenLastCalledWith({
            success: true,
            data: { isResolved: false }
        });
    });
});
