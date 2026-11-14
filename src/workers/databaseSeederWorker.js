const { Worker } = require('bullmq');
const sqlite3 = require('sqlite3');
const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const redisClient = require('../config/redis');
const { SEEDER_QUEUE_NAME } = require('../queues/databaseSeederQueue');
const r2StorageService = require('../services/r2StorageService');

const Question = require('../models/Question');
const Chapter = require('../models/Chapter');

const INITIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY NOT NULL,
  subject TEXT NOT NULL CHECK (subject IN ('physics', 'chemistry', 'biology', 'botany', 'zoology')),
  name TEXT NOT NULL,
  slug TEXT,
  chapter_code TEXT UNIQUE,
  class_level INTEGER NOT NULL DEFAULT 11 CHECK (class_level IN (11, 12)),
  weightage REAL NOT NULL DEFAULT 0.0 CHECK (weightage >= 0.0 AND weightage <= 100.0),
  total_questions INTEGER NOT NULL DEFAULT 0 CHECK (total_questions >= 0),
  order_index INTEGER NOT NULL DEFAULT 0,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_chapters_subject_active 
  ON chapters (subject, is_active) 
  WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_chapters_updated_at 
  ON chapters (updated_at);

CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY NOT NULL,
  chapter_id TEXT NOT NULL,
  question_stem TEXT,
  question_text TEXT,
  question_type TEXT NOT NULL DEFAULT 'single_choice' CHECK (question_type IN ('single_choice', 'multiple_choice', 'assertion_reason', 'matrix_match', 'numerical')),
  difficulty TEXT NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
  marks INTEGER NOT NULL DEFAULT 4 CHECK (marks > 0),
  negative_marks INTEGER NOT NULL DEFAULT 1 CHECK (negative_marks >= 0),
  explanation TEXT,
  is_pyq INTEGER NOT NULL DEFAULT 0 CHECK (is_pyq IN (0, 1)),
  pyq_year INTEGER CHECK (pyq_year IS NULL OR (pyq_year >= 1990 AND pyq_year <= 2030)),
  diagram_url TEXT,
  remote_diagram_url TEXT,
  local_diagram_path TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_questions_chapter_active 
  ON questions (chapter_id, difficulty) 
  WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_questions_chapter_id 
  ON questions (chapter_id);

CREATE INDEX IF NOT EXISTS idx_questions_is_pyq 
  ON questions (is_pyq, pyq_year) 
  WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_questions_updated_at 
  ON questions (updated_at);

CREATE TABLE IF NOT EXISTS options (
  id TEXT PRIMARY KEY NOT NULL,
  question_id TEXT NOT NULL,
  option_index INTEGER,
  option_letter TEXT,
  option_text TEXT NOT NULL,
  is_correct INTEGER NOT NULL DEFAULT 0 CHECK (is_correct IN (0, 1)),
  explanation TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  FOREIGN KEY (question_id) REFERENCES questions(id) ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_options_question_id 
  ON options (question_id) 
  WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_options_updated_at 
  ON options (updated_at);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  test_id TEXT,
  question_id TEXT NOT NULL,
  selected_option_id TEXT,
  text_answer TEXT,
  time_spent_ms INTEGER NOT NULL DEFAULT 0 CHECK (time_spent_ms >= 0),
  is_correct INTEGER CHECK (is_correct IS NULL OR is_correct IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'answered' CHECK (status IN ('answered', 'marked_for_review', 'answered_and_marked', 'skipped')),
  sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'SYNCED', 'FAILED')),
  attempted_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  FOREIGN KEY (question_id) REFERENCES questions(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  FOREIGN KEY (selected_option_id) REFERENCES options(id) ON UPDATE CASCADE ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_user_question 
  ON attempts (user_id, question_id, attempted_at DESC) 
  WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_attempts_question_id 
  ON attempts (question_id);

CREATE INDEX IF NOT EXISTS idx_attempts_sync_pending 
  ON attempts (sync_status, updated_at) 
  WHERE sync_status = 'PENDING' AND is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_attempts_updated_at 
  ON attempts (updated_at);

CREATE INDEX IF NOT EXISTS idx_attempts_test_id 
  ON attempts (test_id) 
  WHERE test_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  note TEXT,
  tags TEXT,
  sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'SYNCED', 'FAILED')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  FOREIGN KEY (question_id) REFERENCES questions(id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT uq_user_question_bookmark UNIQUE (user_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_user 
  ON bookmarks (user_id, updated_at DESC) 
  WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_bookmarks_question_id 
  ON bookmarks (question_id);

CREATE INDEX IF NOT EXISTS idx_bookmarks_sync_pending 
  ON bookmarks (sync_status) 
  WHERE sync_status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_bookmarks_updated_at 
  ON bookmarks (updated_at);

CREATE TABLE IF NOT EXISTS mutation_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  client_seq INTEGER NOT NULL,
  table_name TEXT,
  entity_type TEXT CHECK (entity_type IS NULL OR entity_type IN ('attempt', 'bookmark', 'formula_rating', 'user_preference')),
  entity_id TEXT NOT NULL,
  mutation_type TEXT,
  action TEXT CHECK (action IS NULL OR action IN ('CREATE', 'UPDATE', 'DELETE')),
  payload TEXT,
  payload_json TEXT,
  local_timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_FLIGHT', 'ACKNOWLEDGED', 'FAILED', 'DEAD_LETTER')),
  sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'IN_FLIGHT', 'ACKNOWLEDGED', 'FAILED', 'DEAD_LETTER')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_outbox_queue 
  ON mutation_outbox (status, client_seq ASC);

CREATE INDEX IF NOT EXISTS idx_outbox_sync_status 
  ON mutation_outbox (sync_status, client_seq ASC);

CREATE INDEX IF NOT EXISTS idx_outbox_client_seq 
  ON mutation_outbox (client_seq ASC);

CREATE TABLE IF NOT EXISTS sync_metadata (
  table_name TEXT PRIMARY KEY NOT NULL,
  key TEXT,
  value_text TEXT,
  last_pulled_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  last_pushed_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  sync_cursor TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_metadata_updated_at 
  ON sync_metadata (updated_at);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  applied_at TEXT NOT NULL
);
`;

const runAsync = (db, sql, params = []) =>
  new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });

const execAsync = (db, sql) =>
  new Promise((resolve, reject) => {
    db.exec(sql, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });

function normalizeSubject(sub) {
  const s = String(sub || '').toLowerCase().trim();
  if (['physics', 'chemistry', 'biology', 'botany', 'zoology'].includes(s)) {
    return s;
  }
  return 'physics';
}

function normalizeQuestionType(type) {
  const t = String(type || '').toLowerCase().trim();
  switch (t) {
    case 'mcq':
    case 'single_choice':
      return 'single_choice';
    case 'multiple_choice':
    case 'order':
      return 'multiple_choice';
    case 'match':
    case 'matrix_match':
      return 'matrix_match';
    case 'assertion_reason':
      return 'assertion_reason';
    case 'fillup':
    case 'numeric':
    case 'numerical':
      return 'numerical';
    default:
      return 'single_choice';
  }
}

function normalizeDifficulty(diff) {
  const d = String(diff || '').toLowerCase().trim();
  return ['easy', 'medium', 'hard'].includes(d) ? d : 'medium';
}

async function generateSeedDatabase(options = {}) {
  const { force = false, sample = false, job = null } = options;
  const version = Date.now();
  const tempDir = path.join(
    os.tmpdir(),
    `seeder_${version}_${Math.random().toString(36).slice(2, 8)}`
  );
  fs.mkdirSync(tempDir, { recursive: true });

  const rawDbPath = path.join(tempDir, `raw_${version}.sqlite`);
  const vacuumDbPath = path.join(tempDir, `neetforge_seed_v${version}.sqlite`);
  const compressedPath = path.join(tempDir, `neetforge_seed_v${version}.sqlite.gz`);

  let db = null;

  try {
    if (job?.updateProgress) await job.updateProgress(5);

    db = new sqlite3.Database(rawDbPath);

    await runAsync(db, 'PRAGMA journal_mode = OFF;');
    await runAsync(db, 'PRAGMA synchronous = OFF;');
    await runAsync(db, 'PRAGMA foreign_keys = OFF;');
    await runAsync(db, 'PRAGMA cache_size = -64000;');

    await execAsync(db, INITIAL_SCHEMA_SQL);

    if (job?.updateProgress) await job.updateProgress(15);

    const chapters = await Chapter.find({ is_deleted: { $ne: true } }).lean();

    await runAsync(db, 'BEGIN TRANSACTION;');
    const insertChapterStmt = db.prepare(`
      INSERT OR REPLACE INTO chapters (
        id, subject, name, slug, chapter_code, class_level,
        weightage, total_questions, order_index, display_order,
        is_active, created_at, updated_at, is_deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0);
    `);

    for (const c of chapters) {
      const chId = String(c.chapterId || c._id);
      const chName = typeof c.name === 'object' ? c.name.en || JSON.stringify(c.name) : String(c.name || chId);
      const subject = normalizeSubject(c.subject);
      const classLevel = c.ncert?.class === 12 || c.class_level === 12 ? 12 : 11;
      const weightage = Math.min(100.0, Math.max(0.0, Number(c.examWeights?.NEET_UG?.percentage || c.weightage || 0.0)));
      const totalQuestions = Number(c.stats?.totalQuestions || c.total_questions || 0);
      const orderIndex = Number(c.ncert?.chapterNumber || c.order_index || 0);
      const displayOrder = Number(c.display_order || c.ncert?.chapterNumber || 0);
      const isActive = c.isActive === false ? 0 : 1;
      const createdAt = c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString();
      const updatedAt = c.updatedAt ? new Date(c.updatedAt).toISOString() : new Date().toISOString();

      insertChapterStmt.run(
        chId,
        subject,
        chName,
        c.slug || null,
        c.chapterId || c.chapter_code || chId,
        classLevel,
        weightage,
        totalQuestions,
        orderIndex,
        displayOrder,
        isActive,
        createdAt,
        updatedAt
      );
    }

    await new Promise((resolve, reject) => {
      insertChapterStmt.finalize((err) => (err ? reject(err) : resolve()));
    });
    await runAsync(db, 'COMMIT;');

    if (job?.updateProgress) await job.updateProgress(30);

    const questionQuery = Question.find({ is_deleted: { $ne: true } }).lean();
    if (sample) {
      questionQuery.limit(50);
    }

    const questionCursor = questionQuery.cursor({ batchSize: 1000 });

    const insertQuestionSql = `
      INSERT OR REPLACE INTO questions (
        id, chapter_id, question_stem, question_text, question_type,
        difficulty, marks, negative_marks, explanation, is_pyq,
        pyq_year, diagram_url, remote_diagram_url, local_diagram_path,
        created_at, updated_at, is_deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0);
    `;

    const insertOptionSql = `
      INSERT OR REPLACE INTO options (
        id, question_id, option_index, option_letter, option_text,
        is_correct, explanation, created_at, updated_at, is_deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0);
    `;

    let questionBatch = [];
    let questionCount = 0;

    async function flushQuestionBatch(batch) {
      if (!batch.length) return;

      await runAsync(db, 'BEGIN TRANSACTION;');
      const qStmt = db.prepare(insertQuestionSql);
      const oStmt = db.prepare(insertOptionSql);

      for (const q of batch) {
        const qId = String(q.questionId || q._id);
        const chapterId = String(q.chapterId || (chapters[0] ? chapters[0].chapterId : 'general'));
        const qText = q.question?.en || q.question_text || (typeof q.question === 'string' ? q.question : '');
        const qStem = qText;
        const qType = normalizeQuestionType(q.questionType || q.question_type);
        const difficulty = normalizeDifficulty(q.difficulty);
        const marks = Math.max(1, Number(q.marks || 4));
        const negativeMarks = Math.max(0, Number(q.negative_marks !== undefined ? q.negative_marks : 1));
        const explanation = q.explanation?.en || (typeof q.explanation === 'string' ? q.explanation : '');
        const isPyq = q.isPYQ ? 1 : 0;
        const rawYear = q.pyqData?.year || q.pyq_year;
        const pyqYear = typeof rawYear === 'number' && rawYear >= 1990 && rawYear <= 2030 ? rawYear : null;
        const diagramUrl = q.imageUrl || q.diagram_url || null;
        const createdAt = q.createdAt ? new Date(q.createdAt).toISOString() : new Date().toISOString();
        const updatedAt = q.updatedAt ? new Date(q.updatedAt).toISOString() : new Date().toISOString();

        qStmt.run(
          qId,
          chapterId,
          qStem,
          qText,
          qType,
          difficulty,
          marks,
          negativeMarks,
          explanation,
          isPyq,
          pyqYear,
          diagramUrl,
          diagramUrl,
          createdAt,
          updatedAt
        );

        if (Array.isArray(q.options)) {
          q.options.forEach((opt, idx) => {
            const optId = String(opt._id || `${qId}_opt_${idx}`);
            const letter = opt.key || ['A', 'B', 'C', 'D'][idx] || 'A';
            const optText = opt.text?.en || (typeof opt.text === 'string' ? opt.text : '') || opt.key || `Option ${letter}`;
            const isCorrect = opt.isCorrect || (q.correctAnswer && opt.key === q.correctAnswer) ? 1 : 0;
            const optExpl = opt.explanation || '';

            oStmt.run(
              optId,
              qId,
              idx,
              letter,
              optText,
              isCorrect,
              optExpl,
              createdAt,
              updatedAt
            );
          });
        }
      }

      await new Promise((resolve, reject) => {
        qStmt.finalize((err) => (err ? reject(err) : resolve()));
      });
      await new Promise((resolve, reject) => {
        oStmt.finalize((err) => (err ? reject(err) : resolve()));
      });
      await runAsync(db, 'COMMIT;');
    }

    for await (const doc of questionCursor) {
      questionBatch.push(doc);
      questionCount++;
      if (questionBatch.length >= 1000) {
        await flushQuestionBatch(questionBatch);
        questionBatch = [];
        if (job?.updateProgress) {
          const progress = Math.min(80, Math.round(30 + (questionCount / 5000) * 50));
          await job.updateProgress(progress);
        }
      }
    }

    if (questionBatch.length > 0) {
      await flushQuestionBatch(questionBatch);
    }

    const currentSyncTime = new Date().toISOString();
    await runAsync(db, 'BEGIN TRANSACTION;');
    await runAsync(
      db,
      `
      INSERT OR REPLACE INTO sync_metadata (table_name, key, value_text, last_pulled_at, last_pushed_at, sync_cursor, schema_version, updated_at) VALUES
        ('chapters', 'chapters', NULL, ?, ?, NULL, 1, ?),
        ('questions', 'questions', NULL, ?, ?, NULL, 1, ?),
        ('options', 'options', NULL, ?, ?, NULL, 1, ?),
        ('attempts', 'attempts', NULL, '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', NULL, 1, ?),
        ('bookmarks', 'bookmarks', NULL, '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', NULL, 1, ?),
        ('is_seeded', 'is_seeded', 'true', ?, ?, NULL, 1, ?);
      `,
      [
        currentSyncTime, currentSyncTime, currentSyncTime,
        currentSyncTime, currentSyncTime, currentSyncTime,
        currentSyncTime, currentSyncTime, currentSyncTime,
        currentSyncTime,
        currentSyncTime,
        currentSyncTime, currentSyncTime, currentSyncTime,
      ]
    );

    await runAsync(
      db,
      `INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (1, ?);`,
      [currentSyncTime]
    );
    await runAsync(db, 'COMMIT;');
    await runAsync(db, 'PRAGMA user_version = 1;');

    if (job?.updateProgress) await job.updateProgress(85);

    await runAsync(db, `VACUUM INTO '${vacuumDbPath}';`);

    await new Promise((resolve, reject) => {
      db.close((err) => (err ? reject(err) : resolve()));
    });
    db = null;

    if (fs.existsSync(rawDbPath)) {
      fs.unlinkSync(rawDbPath);
    }

    const cleanStats = fs.statSync(vacuumDbPath);
    const cleanBuffer = fs.readFileSync(vacuumDbPath);

    if (job?.updateProgress) await job.updateProgress(90);

    const compressedBuffer = zlib.gzipSync(cleanBuffer, { level: 9 });
    fs.writeFileSync(compressedPath, compressedBuffer);
    const compressedStats = fs.statSync(compressedPath);

    const compressedSha256 = crypto.createHash('sha256').update(compressedBuffer).digest('hex');

    const remoteGzKey = `seeds/neetforge_seed_v${version}.sqlite.gz`;
    const uploadResult = await r2StorageService.uploadSeedDatabase(
      compressedPath,
      remoteGzKey,
      {
        'uncompressed-size': cleanStats.size.toString(),
        version: version.toString(),
      }
    );

    const remoteRawKey = `seeds/neetforge_seed_v${version}.sqlite`;
    const rawUploadResult = await r2StorageService.uploadSeedDatabase(
      vacuumDbPath,
      remoteRawKey,
      {
        'uncompressed-size': cleanStats.size.toString(),
        version: version.toString(),
      }
    );

    const manifest = {
      version,
      schemaVersion: 1,
      sha256: compressedSha256,
      compressedSize: compressedStats.size,
      rawSize: cleanStats.size,
      url: uploadResult.url,
      rawUrl: rawUploadResult.url,
      compression: 'gzip',
      generatedAt: new Date().toISOString(),
      questionCount,
      chapterCount: chapters.length,
    };

    await r2StorageService.uploadManifest(manifest, 'seeds/seed-manifest.json');
    await r2StorageService.uploadManifest(manifest, 'seeds/latest-manifest.json');

    if (job?.updateProgress) await job.updateProgress(100);

    return manifest;
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_) {}
    }
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (_) {}
  }
}

const processSeedGenerationJob = async (job) => {
  return generateSeedDatabase({ ...job.data, job });
};

const databaseSeederWorker = new Worker(
  SEEDER_QUEUE_NAME,
  processSeedGenerationJob,
  {
    connection: redisClient,
    concurrency: 1,
    lockDuration: 600000,
  }
);

databaseSeederWorker.on('completed', (job) => {
  console.log(`[DatabaseSeederWorker] Job ${job.id} completed successfully`);
});

databaseSeederWorker.on('failed', (job, err) => {
  console.error(`[DatabaseSeederWorker] Job ${job?.id} failed:`, err);
});

module.exports = {
  databaseSeederWorker,
  processSeedGenerationJob,
  generateSeedDatabase,
};
