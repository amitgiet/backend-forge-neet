const { S3Client } = require('@aws-sdk/client-s3');

const endpoint =
  process.env.CLOUDFLARE_R2_ENDPOINT ||
  (process.env.R2_ACCOUNT_ID
    ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
    : null);

const accessKeyId =
  process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID;
const secretAccessKey =
  process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY;

const isR2Configured = Boolean(endpoint && accessKeyId && secretAccessKey);

let r2Client = null;

if (isR2Configured) {
  r2Client = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    forcePathStyle: true,
  });
}

const SEED_BUCKET =
  process.env.CLOUDFLARE_R2_BUCKET ||
  process.env.R2_BUCKET_NAME ||
  'neetforge-artifacts';

const CDN_BASE_URL = (
  process.env.CLOUDFLARE_CDN_URL ||
  process.env.R2_PUBLIC_DOMAIN ||
  'https://cdn.neetforge.com'
).replace(/\/+$/, '');

module.exports = {
  r2Client,
  isR2Configured,
  SEED_BUCKET,
  CDN_BASE_URL,
};
