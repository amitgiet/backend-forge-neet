const request = require('supertest');
const express = require('express');
const { resolveLWW } = require('../../src/services/lwwConflictResolver');

// Mock Auth Middleware
jest.mock('../../src/middleware/auth', () => ({
  protect: (req, res, next) => {
    req.user = { id: 'user_test_999', _id: 'user_test_999', isActive: true };
    next();
  },
  authenticateToken: (req, res, next) => {
    req.user = { id: 'user_test_999', _id: 'user_test_999', isActive: true };
    next();
  },
}));

// Mock Models
jest.mock('../../src/models/Attempt');
jest.mock('../../src/models/Bookmark');
jest.mock('../../src/models/Chapter');
jest.mock('../../src/models/Question');

const Attempt = require('../../src/models/Attempt');
const Bookmark = require('../../src/models/Bookmark');
const Chapter = require('../../src/models/Chapter');
const Question = require('../../src/models/Question');
const redis = require('../../src/config/redis');
const syncRoutes = require('../../src/routes/syncRoutes');

describe('EPIC-03: Delta Sync Engine Integration Tests', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/v1/sync', syncRoutes);
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    if (redis.flushall && typeof redis.flushall === 'function') {
      try {
        await redis.flushall();
      } catch {}
    }
    if (redis.store && typeof redis.store.clear === 'function') {
      redis.store.clear();
    }
    if (redis.ttls && typeof redis.ttls.clear === 'function') {
      redis.ttls.clear();
    }
  });

  afterAll(async () => {
    if (redis.quit && typeof redis.quit === 'function') {
      try {
        await redis.quit();
      } catch {}
    } else if (redis.disconnect && typeof redis.disconnect === 'function') {
      try {
        redis.disconnect();
      } catch {}
    }
  });

  describe('3.3 Deterministic LWW Conflict Resolver (resolveLWW)', () => {
    test('Rule 0: Returns shouldApply: true for non-existent existing record', () => {
      const incoming = { id: 'att_1', local_timestamp: '2026-11-14T10:00:00.000Z' };
      const res = resolveLWW(incoming, null);
      expect(res.shouldApply).toBe(true);
      expect(res.reason).toBe('NEW_RECORD');
    });

    test('Rule 1: Soft-delete precedence within +/- 100ms wins over non-deleted', () => {
      const incoming = {
        id: 'att_1',
        is_deleted: true,
        local_timestamp: '2026-11-14T10:00:00.050Z',
      };
      const existing = {
        id: 'att_1',
        is_deleted: false,
        updatedAt: '2026-11-14T10:00:00.000Z',
      };
      const res = resolveLWW(incoming, existing);
      expect(res.shouldApply).toBe(true);
      expect(res.reason).toBe('SOFT_DELETE_PRECEDENCE');
    });

    test('Rule 1: Existing soft-delete within +/- 100ms rejects non-deleted incoming', () => {
      const incoming = {
        id: 'att_1',
        is_deleted: false,
        local_timestamp: '2026-11-14T10:00:00.050Z',
      };
      const existing = {
        id: 'att_1',
        is_deleted: true,
        updatedAt: '2026-11-14T10:00:00.000Z',
      };
      const res = resolveLWW(incoming, existing);
      expect(res.shouldApply).toBe(false);
      expect(res.reason).toBe('EXISTING_SOFT_DELETE_PRECEDENCE');
    });

    test('Rule 2: Newer UTC timestamp wins', () => {
      const incoming = {
        id: 'att_1',
        local_timestamp: '2026-11-14T12:00:00.000Z',
      };
      const existing = {
        id: 'att_1',
        updatedAt: '2026-11-14T11:00:00.000Z',
      };
      const res = resolveLWW(incoming, existing);
      expect(res.shouldApply).toBe(true);
      expect(res.reason).toBe('NEWER_TIMESTAMP');
    });

    test('Rule 2: Older UTC timestamp is rejected as stale write', () => {
      const incoming = {
        id: 'att_1',
        local_timestamp: '2026-11-14T09:00:00.000Z',
      };
      const existing = {
        id: 'att_1',
        updatedAt: '2026-11-14T10:00:00.000Z',
      };
      const res = resolveLWW(incoming, existing);
      expect(res.shouldApply).toBe(false);
      expect(res.reason).toBe('ERR_LWW_STALE_WRITE');
      expect(res.existing_state).toBe(existing);
    });

    test('Rule 3: UUID tie-breaker on identical millisecond timestamp (lexicographically greater wins)', () => {
      const timestamp = '2026-11-14T10:00:00.000Z';
      const incomingWin = { id: 'uuid-zzz', local_timestamp: timestamp };
      const existingLose = { _id: 'uuid-aaa', updatedAt: timestamp };

      const winRes = resolveLWW(incomingWin, existingLose);
      expect(winRes.shouldApply).toBe(true);
      expect(winRes.reason).toBe('UUID_TIE_BREAKER_WIN');

      const incomingLose = { id: 'uuid-aaa', local_timestamp: timestamp };
      const existingWin = { _id: 'uuid-zzz', updatedAt: timestamp };

      const loseRes = resolveLWW(incomingLose, existingWin);
      expect(loseRes.shouldApply).toBe(false);
      expect(loseRes.reason).toBe('ERR_LWW_TIE_BREAKER_LOSS');
    });
  });

  describe('3.2 POST /api/v1/sync/push', () => {
    test('successfully processes attempt and bookmark mutations', async () => {
      Attempt.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      Attempt.findOneAndUpdate.mockResolvedValue({ _id: 'att_1' });

      Bookmark.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      Bookmark.findOneAndUpdate.mockResolvedValue({ _id: 'bm_1' });

      const mutAttId = `mut_att_${Date.now()}_1`;
      const mutBmId = `mut_bm_${Date.now()}_2`;

      const payload = {
        client_sync_id: 'sync_client_001',
        client_sent_at: '2026-11-14T12:00:00.000Z',
        mutations: [
          {
            mutation_id: mutAttId,
            entity_type: 'attempt',
            entity_id: 'att_1',
            action: 'CREATE',
            local_timestamp: '2026-11-14T12:00:00.000Z',
            payload: {
              question_id: 'q_cell_01',
              selected_option_id: 'opt_A',
              status: 'answered',
              time_spent_ms: 15000,
            },
          },
          {
            mutation_id: mutBmId,
            entity_type: 'bookmark',
            entity_id: 'bm_1',
            action: 'CREATE',
            local_timestamp: '2026-11-14T12:00:00.000Z',
            payload: {
              question_id: 'q_cell_01',
              note: 'Important formula',
              tags: ['neet2027'],
            },
          },
        ],
      };

      const res = await request(app)
        .post('/api/v1/sync/push')
        .send(payload)
        .expect(200);

      expect(res.body.status).toBe('SUCCESS');
      expect(res.body.client_sync_id).toBe('sync_client_001');
      expect(res.body.processed_mutations.length).toBe(2);
      expect(res.body.rejected_mutations.length).toBe(0);
      expect(res.body.processed_mutations[0].mutation_id).toBe(mutAttId);
      expect(res.body.processed_mutations[0].status).toBe('APPLIED');
      expect(res.body.processed_mutations[1].mutation_id).toBe(mutBmId);
      expect(res.body.processed_mutations[1].status).toBe('APPLIED');
    });

    test('enforces Redis idempotency and does not re-write already processed mutations', async () => {
      const mutationId = `mut_idemp_${Date.now()}`;
      const idempotencyKey = `sync:idemp:user_test_999:${mutationId}`;
      await redis.set(idempotencyKey, '1', 'EX', 7 * 86400);

      const payload = {
        client_sync_id: 'sync_client_idemp',
        client_sent_at: '2026-11-14T12:00:00.000Z',
        mutations: [
          {
            mutation_id: mutationId,
            entity_type: 'attempt',
            entity_id: 'att_idemp_1',
            action: 'CREATE',
            local_timestamp: '2026-11-14T12:00:00.000Z',
            payload: { question_id: 'q_idemp_01' },
          },
        ],
      };

      const res = await request(app)
        .post('/api/v1/sync/push')
        .send(payload)
        .expect(200);

      expect(res.body.status).toBe('SUCCESS');
      expect(res.body.processed_mutations.length).toBe(1);
      expect(res.body.processed_mutations[0].mutation_id).toBe(mutationId);
      expect(res.body.processed_mutations[0].status).toBe('APPLIED');
      expect(Attempt.findOneAndUpdate).not.toHaveBeenCalled();
    });

    test('rejects stale mutations via LWW conflict evaluation', async () => {
      const mutationId = `mut_stale_${Date.now()}`;
      Attempt.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: 'att_stale_1',
          user_id: 'user_test_999',
          updatedAt: new Date('2026-11-14T15:00:00.000Z'),
        }),
      });

      const payload = {
        client_sync_id: 'sync_client_stale',
        client_sent_at: '2026-11-14T10:00:00.000Z',
        mutations: [
          {
            mutation_id: mutationId,
            entity_type: 'attempt',
            entity_id: 'att_stale_1',
            action: 'UPDATE',
            local_timestamp: '2026-11-14T10:00:00.000Z',
            payload: { question_id: 'q_stale_01', status: 'skipped' },
          },
        ],
      };

      const res = await request(app)
        .post('/api/v1/sync/push')
        .send(payload)
        .expect(200);

      expect(res.body.status).toBe('PARTIAL_SUCCESS');
      expect(res.body.rejected_mutations.length).toBe(1);
      expect(res.body.rejected_mutations[0].mutation_id).toBe(mutationId);
      expect(res.body.rejected_mutations[0].status).toBe('REJECTED');
      expect(res.body.rejected_mutations[0].error.code).toBe('ERR_LWW_STALE_WRITE');
      expect(Attempt.findOneAndUpdate).not.toHaveBeenCalled();
    });

    test('supports soft-delete mutation', async () => {
      const mutationId = `mut_del_${Date.now()}`;
      Attempt.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: 'att_del_1',
          user_id: 'user_test_999',
          updatedAt: new Date('2026-11-14T09:00:00.000Z'),
        }),
      });
      Attempt.findOneAndUpdate.mockResolvedValue({ _id: 'att_del_1', is_deleted: true });

      const payload = {
        client_sync_id: 'sync_client_delete',
        client_sent_at: '2026-11-14T10:00:00.000Z',
        mutations: [
          {
            mutation_id: mutationId,
            entity_type: 'attempt',
            entity_id: 'att_del_1',
            action: 'DELETE',
            local_timestamp: '2026-11-14T10:00:00.000Z',
            payload: { is_deleted: true },
          },
        ],
      };

      const res = await request(app)
        .post('/api/v1/sync/push')
        .send(payload)
        .expect(200);

      expect(res.body.status).toBe('SUCCESS');
      expect(res.body.processed_mutations.length).toBe(1);
      expect(Attempt.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'att_del_1', user_id: 'user_test_999' },
        expect.objectContaining({
          $set: expect.objectContaining({ is_deleted: true }),
        }),
        expect.any(Object)
      );
    });
  });

  describe('3.2 GET /api/v1/sync/pull', () => {
    test('fetches delta changes since specified high-watermark with user scoping', async () => {
      const mockChapters = [{ chapterId: 'ch_bio_01', name: { en: 'Cell Biology' } }];
      const mockQuestions = [{ questionId: 'q_01', question: { en: 'What is cell?' } }];
      const mockAttempts = [{ _id: 'att_1', user_id: 'user_test_999', question_id: 'q_01' }];
      const mockBookmarks = [{ _id: 'bm_1', user_id: 'user_test_999', question_id: 'q_01' }];

      Chapter.find.mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockChapters),
        }),
      });
      Question.find.mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockQuestions),
        }),
      });
      Attempt.find.mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockAttempts),
        }),
      });
      Bookmark.find.mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockBookmarks),
        }),
      });

      const res = await request(app)
        .get('/api/v1/sync/pull?since=2026-11-14T00:00:00.000Z&tables=chapters,questions,attempts,bookmarks&limit=100')
        .expect(200);

      expect(res.body).toHaveProperty('server_time');
      expect(res.body.has_more).toBe(false);
      expect(res.body.changes.chapters).toHaveLength(1);
      expect(res.body.changes.questions).toHaveLength(1);
      expect(res.body.changes.attempts).toHaveLength(1);
      expect(res.body.changes.bookmarks).toHaveLength(1);

      expect(Attempt.find).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 'user_test_999',
          updatedAt: { $gt: expect.any(Date) },
        })
      );
      expect(Bookmark.find).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 'user_test_999',
          updatedAt: { $gt: expect.any(Date) },
        })
      );
    });
  });
});
