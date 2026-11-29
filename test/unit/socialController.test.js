jest.mock('../../src/models/Friend', () => ({
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    findOneAndDelete: jest.fn(),
    find: jest.fn(),
    create: jest.fn()
}));

jest.mock('../../src/models/Chat', () => ({
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    find: jest.fn(),
    create: jest.fn()
}));

jest.mock('../../src/models/Message', () => ({
    find: jest.fn(),
    create: jest.fn()
}));

jest.mock('../../src/models/User', () => ({
    find: jest.fn()
}));

jest.mock('../../services/notificationService', () => ({
    sendEventNotification: jest.fn().mockResolvedValue({ success: true })
}));

const socialController = require('../../src/controllers/socialController');
const Friend = require('../../src/models/Friend');
const Chat = require('../../src/models/Chat');
const Message = require('../../src/models/Message');
const NotificationService = require('../../services/notificationService');

describe('socialController.declineFriendRequest', () => {
    let req;
    let res;

    beforeEach(() => {
        jest.clearAllMocks();
        req = {
            user: { _id: 'recipient123' },
            params: { friendId: 'requester456' }
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
    });

    test('deletes pending friend request for recipient and returns 200', async () => {
        Friend.findOneAndDelete.mockResolvedValue({
            _id: 'fr1',
            userId: 'requester456',
            friendId: 'recipient123',
            status: 'pending'
        });

        await socialController.declineFriendRequest(req, res);

        expect(Friend.findOneAndDelete).toHaveBeenCalledWith({
            userId: 'requester456',
            friendId: 'recipient123',
            status: 'pending'
        });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            message: 'Friend request declined',
            data: { friendId: 'requester456' }
        });
    });

    test('returns 404 when pending friend request is missing or already handled', async () => {
        Friend.findOneAndDelete.mockResolvedValue(null);

        await socialController.declineFriendRequest(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            message: 'Friend request not found'
        });
    });
});

describe('socialController.getMessages', () => {
    let req;
    let res;

    beforeEach(() => {
        jest.clearAllMocks();
        req = {
            user: { _id: 'user1' },
            params: { chatId: 'chat123' },
            query: {}
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
    });

    test('returns 403 when user is not a chat participant', async () => {
        Chat.findOne.mockResolvedValue(null);

        await socialController.getMessages(req, res);

        expect(Chat.findOne).toHaveBeenCalledWith({ _id: 'chat123', participants: 'user1' });
        expect(Message.find).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            message: 'Not authorized to view this chat'
        });
    });

    test('returns chronological messages (oldest to newest) for participant', async () => {
        Chat.findOne.mockResolvedValue({ _id: 'chat123', participants: ['user1', 'user2'] });
        const newestFirst = [
            { _id: 'm2', text: 'Second' },
            { _id: 'm1', text: 'First' }
        ];
        const skipMock = jest.fn().mockResolvedValue(newestFirst);
        const limitMock = jest.fn().mockReturnValue({ skip: skipMock });
        const sortMock = jest.fn().mockReturnValue({ limit: limitMock });
        const populateMock = jest.fn().mockReturnValue({ sort: sortMock });
        Message.find.mockReturnValue({ populate: populateMock });

        await socialController.getMessages(req, res);

        expect(Message.find).toHaveBeenCalledWith({ chatId: 'chat123', isDeleted: false });
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: [
                { _id: 'm1', text: 'First' },
                { _id: 'm2', text: 'Second' }
            ]
        });
    });
});

describe('socialController.sendMessage', () => {
    let req;
    let res;
    let mockIo;

    beforeEach(() => {
        jest.clearAllMocks();
        mockIo = {
            to: jest.fn().mockReturnThis(),
            emit: jest.fn()
        };
        req = {
            user: { _id: 'user1' },
            body: { chatId: 'chat123', text: '  Let\'s revise Genetics  ' },
            app: { get: jest.fn().mockReturnValue(mockIo) }
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
    });

    test('rejects whitespace-only text with 400', async () => {
        req.body.text = '   ';

        await socialController.sendMessage(req, res);

        expect(Chat.findOne).not.toHaveBeenCalled();
        expect(Message.create).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            message: 'Message text is required'
        });
    });

    test('returns 403 when user is not a chat participant', async () => {
        Chat.findOne.mockResolvedValue(null);

        await socialController.sendMessage(req, res);

        expect(Chat.findOne).toHaveBeenCalledWith({ _id: 'chat123', participants: 'user1' });
        expect(Message.create).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
            success: false,
            message: 'Not authorized to send message to this chat'
        });
    });

    test('trims text, saves message, broadcasts via socket.io, sends push, and returns 201', async () => {
        Chat.findOne.mockResolvedValue({ _id: 'chat123', participants: ['user1', 'user2'] });
        const populatedMessage = {
            _id: 'msg99',
            chatId: 'chat123',
            text: "Let's revise Genetics",
            sender: { _id: 'user1', name: 'Asha' }
        };
        Message.create.mockResolvedValue({
            populate: jest.fn().mockResolvedValue(populatedMessage)
        });
        Chat.findByIdAndUpdate.mockResolvedValue({
            _id: 'chat123',
            type: 'direct',
            participants: ['user1', 'user2']
        });

        await socialController.sendMessage(req, res);

        expect(Message.create).toHaveBeenCalledWith(expect.objectContaining({
            chatId: 'chat123',
            sender: 'user1',
            text: "Let's revise Genetics"
        }));
        expect(Chat.findByIdAndUpdate).toHaveBeenCalledWith(
            'chat123',
            expect.objectContaining({
                lastMessage: expect.objectContaining({
                    text: "Let's revise Genetics",
                    sender: 'user1'
                })
            }),
            { new: true }
        );
        expect(mockIo.to).toHaveBeenCalledWith('chat123');
        expect(mockIo.emit).toHaveBeenCalledWith('new_message', populatedMessage);
        expect(NotificationService.sendEventNotification).toHaveBeenCalledWith(
            'user2',
            'new_message',
            '💬 New Message',
            "Asha: Let's revise Genetics",
            null,
            expect.objectContaining({
                screen: '/(auth)/social/[chatId]',
                params: { chatId: 'chat123' },
                collapseTag: 'chat_chat123',
                cooldownMinutes: 2
            })
        );
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: populatedMessage
        });
    });
});
