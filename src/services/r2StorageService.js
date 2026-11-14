const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { r2Client, isR2Configured, SEED_BUCKET, CDN_BASE_URL } = require('../config/r2');

const LOCAL_SEEDS_DIR = path.resolve(__dirname, '../../uploads/seeds');

function ensureLocalSeedsDir() {
  if (!fs.existsSync(LOCAL_SEEDS_DIR)) {
    fs.mkdirSync(LOCAL_SEEDS_DIR, { recursive: true });
  }
}

function computeSha256(dataOrPath) {
  if (typeof dataOrPath === 'string' && fs.existsSync(dataOrPath)) {
    const fileBuffer = fs.readFileSync(dataOrPath);
    return crypto.createHash('sha256').update(fileBuffer).digest('hex');
  }

  const buffer = Buffer.isBuffer(dataOrPath)
    ? dataOrPath
    : Buffer.from(dataOrPath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function uploadSeedDatabase(filePath, remoteKey, metadata = {}) {
  const sha256 = computeSha256(filePath);
  const fileStats = fs.statSync(filePath);

  if (isR2Configured && r2Client) {
    const fileStream = fs.createReadStream(filePath);
    const contentType = remoteKey.endsWith('.gz')
      ? 'application/gzip'
      : remoteKey.endsWith('.zst')
      ? 'application/zstd'
      : 'application/x-sqlite3';

    const uploader = new Upload({
      client: r2Client,
      params: {
        Bucket: SEED_BUCKET,
        Key: remoteKey,
        Body: fileStream,
        ContentType: contentType,
        Metadata: {
          'sha256-checksum': sha256,
          'file-size': fileStats.size.toString(),
          ...metadata,
        },
      },
    });

    await uploader.done();
    const publicUrl = `${CDN_BASE_URL}/${remoteKey}`;
    return {
      key: remoteKey,
      url: publicUrl,
      sha256,
      size: fileStats.size,
      storage: 'r2',
    };
  }

  ensureLocalSeedsDir();
  const filename = path.basename(remoteKey);
  const localTarget = path.join(LOCAL_SEEDS_DIR, filename);
  fs.copyFileSync(filePath, localTarget);

  const localUrl = `/uploads/seeds/${filename}`;
  return {
    key: remoteKey,
    url: localUrl,
    sha256,
    size: fileStats.size,
    storage: 'local',
  };
}

async function uploadManifest(manifest, remoteKey = 'seeds/latest-manifest.json') {
  const manifestJson = JSON.stringify(manifest, null, 2);

  ensureLocalSeedsDir();
  const localTarget = path.join(LOCAL_SEEDS_DIR, 'latest-manifest.json');
  fs.writeFileSync(localTarget, manifestJson);

  if (isR2Configured && r2Client) {
    await r2Client.send(
      new PutObjectCommand({
        Bucket: SEED_BUCKET,
        Key: remoteKey,
        Body: manifestJson,
        ContentType: 'application/json',
      })
    );
  }

  return manifest;
}

async function getLatestManifest(remoteKey = 'seeds/latest-manifest.json') {
  ensureLocalSeedsDir();
  const localTarget = path.join(LOCAL_SEEDS_DIR, 'latest-manifest.json');
  if (fs.existsSync(localTarget)) {
    try {
      const data = fs.readFileSync(localTarget, 'utf-8');
      return JSON.parse(data);
    } catch (_) {}
  }

  if (isR2Configured && r2Client) {
    try {
      const response = await r2Client.send(
        new GetObjectCommand({
          Bucket: SEED_BUCKET,
          Key: remoteKey,
        })
      );
      const str = await response.Body.transformToString();
      return JSON.parse(str);
    } catch (_) {
      return null;
    }
  }

  return null;
}

module.exports = {
  computeSha256,
  uploadSeedDatabase,
  uploadManifest,
  getLatestManifest,
};
