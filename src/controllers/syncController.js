const redis = require('../config/redis');
const r2StorageService = require('../services/r2StorageService');
const Attempt = require('../models/Attempt');
const Bookmark = require('../models/Bookmark');
const Chapter = require('../models/Chapter');
const Question = require('../models/Question');
const { resolveLWW } = require('../services/lwwConflictResolver');

exports.getSeedManifest = async (req, res, next) => {
  try {
    const manifest = await r2StorageService.getLatestManifest('seeds/seed-manifest.json');
    if (!manifest) {
      return res.status(404).json({
        success: false,
        message: 'Seed database manifest not found. Database has not been seeded yet.',
      });
    }

    res.status(200).json({
      success: true,
      manifest,
    });
  } catch (error) {
    next(error);
  }
};

exports.pushSync = async (req, res, next) => {
  try {
    const { client_sync_id, mutations = [] } = req.body;
    const userId = String(req.user.id || req.user._id);
    const serverTime = new Date().toISOString();

    const processedMutations = [];
    const rejectedMutations = [];

    for (const m of mutations) {
      const {
        mutation_id,
        entity_type,
        entity_id,
        action,
        local_timestamp,
        payload = {},
      } = m;

      const idempotencyKey = `sync:idemp:${userId}:${mutation_id}`;
      const isProcessed = await redis.get(idempotencyKey);
      if (isProcessed) {
        processedMutations.push({
          mutation_id,
          entity_id,
          status: 'APPLIED',
          server_updated_at: serverTime,
        });
        continue;
      }

      try {
        if (entity_type === 'attempt') {
          const existing = await Attempt.findOne({ _id: entity_id, user_id: userId }).lean();
          const resolution = resolveLWW(
            {
              ...payload,
              id: entity_id,
              entity_id,
              local_timestamp,
              is_deleted: action === 'DELETE' || Boolean(payload.is_deleted),
            },
            existing
          );

          if (!resolution.shouldApply) {
            rejectedMutations.push({
              mutation_id,
              entity_id,
              status: 'REJECTED',
              error: {
                code: resolution.reason,
                server_state: resolution.existing_state,
              },
            });
            continue;
          }

          if (action === 'DELETE') {
            await Attempt.findOneAndUpdate(
              { _id: entity_id, user_id: userId },
              {
                $set: {
                  is_deleted: true,
                  updatedAt: new Date(local_timestamp || serverTime),
                },
                $setOnInsert: {
                  _id: entity_id,
                  user_id: userId,
                  question_id: payload.question_id || 'unknown',
                  createdAt: new Date(local_timestamp || serverTime),
                },
              },
              { upsert: true, new: true }
            );
          } else {
            const updateDoc = {
              ...payload,
              user_id: userId,
              is_deleted: Boolean(payload.is_deleted),
              updatedAt: new Date(local_timestamp || serverTime),
            };
            delete updateDoc._id;
            delete updateDoc.id;

            await Attempt.findOneAndUpdate(
              { _id: entity_id, user_id: userId },
              {
                $set: updateDoc,
                $setOnInsert: {
                  _id: entity_id,
                  createdAt: payload.created_at
                    ? new Date(payload.created_at)
                    : new Date(local_timestamp || serverTime),
                },
              },
              { upsert: true, new: true }
            );
          }
        } else if (entity_type === 'bookmark') {
          const queryConditions = [{ _id: entity_id, user_id: userId }];
          if (payload.question_id) {
            queryConditions.push({ user_id: userId, question_id: payload.question_id });
          }

          const existing = await Bookmark.findOne({ $or: queryConditions }).lean();
          const resolution = resolveLWW(
            {
              ...payload,
              id: entity_id,
              entity_id,
              local_timestamp,
              is_deleted: action === 'DELETE' || Boolean(payload.is_deleted),
            },
            existing
          );

          if (!resolution.shouldApply) {
            rejectedMutations.push({
              mutation_id,
              entity_id,
              status: 'REJECTED',
              error: {
                code: resolution.reason,
                server_state: resolution.existing_state,
              },
            });
            continue;
          }

          const bookmarkId = existing?._id || entity_id;
          if (action === 'DELETE') {
            await Bookmark.findOneAndUpdate(
              { _id: bookmarkId, user_id: userId },
              {
                $set: {
                  is_deleted: true,
                  updatedAt: new Date(local_timestamp || serverTime),
                },
                $setOnInsert: {
                  _id: bookmarkId,
                  user_id: userId,
                  question_id: payload.question_id || 'unknown',
                  createdAt: new Date(local_timestamp || serverTime),
                },
              },
              { upsert: true, new: true }
            );
          } else {
            const updateDoc = {
              ...payload,
              user_id: userId,
              is_deleted: Boolean(payload.is_deleted),
              updatedAt: new Date(local_timestamp || serverTime),
            };
            delete updateDoc._id;
            delete updateDoc.id;

            await Bookmark.findOneAndUpdate(
              { _id: bookmarkId, user_id: userId },
              {
                $set: updateDoc,
                $setOnInsert: {
                  _id: bookmarkId,
                  createdAt: payload.created_at
                    ? new Date(payload.created_at)
                    : new Date(local_timestamp || serverTime),
                },
              },
              { upsert: true, new: true }
            );
          }
        }

        await redis.set(idempotencyKey, '1', 'EX', 7 * 86400);

        processedMutations.push({
          mutation_id,
          entity_id,
          status: 'APPLIED',
          server_updated_at: serverTime,
        });
      } catch (err) {
        rejectedMutations.push({
          mutation_id,
          entity_id,
          status: 'REJECTED',
          error: { code: 'ERR_INTERNAL_ERROR', detail: err.message },
        });
      }
    }

    return res.status(200).json({
      status: rejectedMutations.length === 0 ? 'SUCCESS' : 'PARTIAL_SUCCESS',
      client_sync_id,
      server_time: serverTime,
      processed_mutations: processedMutations,
      rejected_mutations: rejectedMutations,
    });
  } catch (error) {
    next(error);
  }
};

exports.pullSync = async (req, res, next) => {
  try {
    const {
      since = '1970-01-01T00:00:00.000Z',
      tables = 'chapters,questions,attempts,bookmarks',
      limit = 500,
    } = req.query;

    const userId = String(req.user.id || req.user._id);
    const sinceDate = new Date(since);
    const maxLimit = Math.min(parseInt(limit, 10) || 500, 2000);
    const serverTime = new Date().toISOString();

    const requestedTables = tables.split(',').map((t) => t.trim());
    const changes = {};

    if (requestedTables.includes('chapters')) {
      changes.chapters = await Chapter.find({ updatedAt: { $gt: sinceDate } })
        .limit(maxLimit)
        .lean();
    }

    if (requestedTables.includes('questions')) {
      changes.questions = await Question.find({ updatedAt: { $gt: sinceDate } })
        .limit(maxLimit)
        .lean();
    }

    if (requestedTables.includes('attempts')) {
      changes.attempts = await Attempt.find({ user_id: userId, updatedAt: { $gt: sinceDate } })
        .limit(maxLimit)
        .lean();
    }

    if (requestedTables.includes('bookmarks')) {
      changes.bookmarks = await Bookmark.find({ user_id: userId, updatedAt: { $gt: sinceDate } })
        .limit(maxLimit)
        .lean();
    }

    return res.status(200).json({
      server_time: serverTime,
      has_more: false,
      next_cursor: null,
      changes,
    });
  } catch (error) {
    next(error);
  }
};
