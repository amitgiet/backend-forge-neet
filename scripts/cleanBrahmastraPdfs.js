/**
 * Automated Watermark Removal & Branding Pipeline for Brahmastra PDFs
 * Usage: node scripts/cleanBrahmastraPdfs.js [--testId <id>]
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const OUTPUT_BASE_DIR = path.join(__dirname, 'cleaned_pdfs/brahmastra');
const TEMP_WORK_DIR = path.join(__dirname, 'cleaned_pdfs/temp_work');
const STATE_FILE = path.join(__dirname, 'cleaned_pdfs/pdf_cleaning_state.jsonl');

fs.mkdirSync(OUTPUT_BASE_DIR, { recursive: true });
fs.mkdirSync(TEMP_WORK_DIR, { recursive: true });

function loadState() {
  const completed = new Set();
  if (fs.existsSync(STATE_FILE)) {
    const lines = fs.readFileSync(STATE_FILE, 'utf-8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (item.testId && item.field && item.status === 'completed') {
          completed.add(`${item.testId}:${item.field}`);
        }
      } catch (e) {}
    }
  }
  return completed;
}

function appendState(record) {
  fs.appendFileSync(STATE_FILE, JSON.stringify(record) + '\n');
}

async function downloadFile(url, destPath) {
  console.log(`Downloading: ${url}`);
  execSync(`curl -sL "${url}" -o "${destPath}"`, { stdio: 'inherit' });
}

function cleanPageBuffer(data, info) {
  const outData = Buffer.alloc(info.width * info.height * 4);
  let inIdx = 0;
  let outIdx = 0;
  for (let p = 0; p < info.width * info.height; p++) {
    const r = data[inIdx];
    const g = data[inIdx + 1];
    const b = data[inIdx + 2];
    inIdx += info.channels;

    const brightness = (r + g + b) / 3;

    // Faint watermarks (brain logo, blue/purple text, gray patterns) are > 185
    if (brightness > 185) {
      outData[outIdx] = 255;
      outData[outIdx + 1] = 255;
      outData[outIdx + 2] = 255;
      outData[outIdx + 3] = 0;
    } else {
      outData[outIdx] = r;
      outData[outIdx + 1] = g;
      outData[outIdx + 2] = b;
      outData[outIdx + 3] = 255;
    }
    outIdx += 4;
  }
  return outData;
}

async function processPdf(target, testMeta) {
  const { testId, field, originalUrl, title } = target;
  const isAnswerKey = field.toLowerCase().includes('answer');
  const isHindi = field.toLowerCase().includes('hindi');

  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const outFileName = `${slug}_${field.replace('resources.', '')}.pdf`;
  const finalPdfPath = path.join(OUTPUT_BASE_DIR, outFileName);

  console.log(`\n======================================================`);
  console.log(`Processing: [${title}] -> ${field}`);
  console.log(`Target Output: ${finalPdfPath}`);
  console.log(`======================================================`);

  const taskWorkDir = path.join(TEMP_WORK_DIR, `${testId}_${field.replace(/[^a-zA-Z0-9]/g, '_')}`);
  if (fs.existsSync(taskWorkDir)) fs.rmSync(taskWorkDir, { recursive: true, force: true });
  fs.mkdirSync(taskWorkDir, { recursive: true });

  const inputPdfPath = path.join(taskWorkDir, 'input.pdf');
  await downloadFile(originalUrl, inputPdfPath);

  console.log(`Extracting pages at 150 DPI...`);
  execSync(`pdftoppm -png -r 150 "${inputPdfPath}" "${taskWorkDir}/page"`, { stdio: 'inherit' });

  const pageFiles = fs.readdirSync(taskWorkDir)
    .filter(f => f.startsWith('page-') && f.endsWith('.png'))
    .sort();
  const totalPages = pageFiles.length;
  console.log(`Extracted ${totalPages} pages. Cleaning watermarks and applying branding...`);

  const processedPagePaths = [];

  for (let idx = 0; idx < totalPages; idx++) {
    const filename = pageFiles[idx];
    const pageNum = idx + 1;
    const pagePath = path.join(taskWorkDir, filename);

    if (pageNum === 1) {
      // Cover page branding
      const img = sharp(pagePath);
      const meta = await img.metadata();

      let coverOverlay;
      if (isAnswerKey) {
        coverOverlay = Buffer.from(`
          <svg width="${meta.width}" height="${meta.height}">
            <rect x="0" y="600" width="${meta.width}" height="600" fill="#ffffff" />
            <circle cx="${meta.width / 2}" cy="820" r="70" fill="#eff6ff" stroke="#3b82f6" stroke-width="4" />
            <text x="${meta.width / 2}" y="840" text-anchor="middle" font-family="sans-serif" font-size="50" font-weight="bold" fill="#1e40af">
              ⚡
            </text>
            <text x="${meta.width / 2}" y="950" text-anchor="middle" font-family="sans-serif" font-size="32" font-weight="bold" fill="#1e3a8a">
              NEETForge
            </text>
            <text x="${meta.width / 2}" y="990" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#6b7280">
              Keys and Detailed Explanations
            </text>
            <rect x="0" y="1300" width="${meta.width}" height="200" fill="#ffffff" />
            <rect x="150" y="1310" width="${meta.width - 300}" height="140" rx="12" fill="#f3f4f6" />
            <text x="${meta.width / 2}" y="1370" text-anchor="middle" font-family="sans-serif" font-size="20" font-weight="600" fill="#111827">
              support@neetforge.com   |   Telegram: https://t.me/neetforge
            </text>
            <text x="${meta.width / 2}" y="1410" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#6b7280">
              Official Preparation Material • All Rights Reserved
            </text>
          </svg>
        `);
      } else {
        const displayTitle = isHindi ? 'ब्रह्मास्त्र पार्ट टेस्ट - 1' : 'BRAHMASTRA PART TEST - 1';
        coverOverlay = Buffer.from(`
          <svg width="${meta.width}" height="${meta.height}">
            <rect x="0" y="100" width="${meta.width}" height="350" fill="#ffffff" />
            <text x="${meta.width / 2}" y="200" text-anchor="middle" font-family="sans-serif" font-size="44" font-weight="900" fill="#1e3a8a">
              NEETForge
            </text>
            <text x="${meta.width / 2}" y="250" text-anchor="middle" font-family="sans-serif" font-size="24" font-weight="bold" fill="#6366f1">
              ${displayTitle}
            </text>
            <text x="${meta.width / 2}" y="290" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#4b5563">
              Time: 3 Hours   |   Max Marks: 720
            </text>
            <rect x="${meta.width * 0.50}" y="1280" width="${meta.width * 0.50}" height="220" fill="#ffffff" />
            <text x="${meta.width - 80}" y="1335" text-anchor="end" font-family="sans-serif" font-size="18" font-weight="600" fill="#1f2937">
              support@neetforge.com
            </text>
            <text x="${meta.width - 80}" y="1370" text-anchor="end" font-family="sans-serif" font-size="16" fill="#4f46e5">
              https://t.me/neetforge
            </text>
          </svg>
        `);
      }

      const outPagePath = path.join(taskWorkDir, `clean-${filename}`);
      await img.composite([{ input: coverOverlay, top: 0, left: 0 }])
        .png()
        .toFile(outPagePath);
      processedPagePaths.push(outPagePath);
    } else {
      // Content pages: Remove watermark & stamp new footer
      const { data, info } = await sharp(pagePath).raw().toBuffer({ resolveWithObject: true });
      const cleanedData = cleanPageBuffer(data, info);

      let pipeline = sharp(cleanedData, {
        raw: { width: info.width, height: info.height, channels: 4 }
      }).flatten({ background: { r: 255, g: 255, b: 255 } });

      const footerSvg = Buffer.from(`
        <svg width="${info.width}" height="${info.height}">
          <rect x="0" y="1665" width="${info.width}" height="89" fill="#ffffff" />
          <line x1="60" y1="1670" x2="${info.width - 60}" y2="1670" stroke="#e5e7eb" stroke-width="1.5" />
          <text x="60" y="1705" font-family="sans-serif" font-size="16" fill="#4b5563">
            support@neetforge.com   |   https://t.me/neetforge
          </text>
          <text x="${info.width - 90}" y="1705" font-family="sans-serif" font-size="18" font-weight="bold" fill="#111827">
            ${pageNum - 1}
          </text>
        </svg>
      `);

      pipeline = pipeline.composite([{ input: footerSvg, top: 0, left: 0 }]);

      const outPagePath = path.join(taskWorkDir, `clean-${filename}`);
      await pipeline.png().toFile(outPagePath);
      processedPagePaths.push(outPagePath);
    }
    process.stdout.write(`.`);
  }

  console.log(`\nCompiling ${processedPagePaths.length} clean pages into final PDF...`);
  const doc = await PDFDocument.create();
  for (const pageImgPath of processedPagePaths) {
    const imgBytes = fs.readFileSync(pageImgPath);
    const embeddedImg = await doc.embedPng(imgBytes);
    const page = doc.addPage([embeddedImg.width, embeddedImg.height]);
    page.drawImage(embeddedImg, {
      x: 0,
      y: 0,
      width: embeddedImg.width,
      height: embeddedImg.height
    });
  }

  const finalPdfBytes = await doc.save();
  fs.writeFileSync(finalPdfPath, finalPdfBytes);
  console.log(`Saved clean PDF: ${finalPdfPath} (${(finalPdfBytes.length / (1024 * 1024)).toFixed(2)} MB)`);

  // Cleanup temp task folder
  fs.rmSync(taskWorkDir, { recursive: true, force: true });

  const record = {
    testId,
    testTitle: title,
    field,
    originalUrl,
    cleanedLocalPath: path.relative(path.join(__dirname, '../..'), finalPdfPath),
    totalPages,
    fileSizeBytes: finalPdfBytes.length,
    status: 'completed',
    timestamp: new Date().toISOString()
  };
  appendState(record);
  console.log(`State recorded in ${STATE_FILE}`);
}

async function main() {
  const args = process.argv.slice(2);
  let targetTestId = '69a6a34649b9ad9975367109'; // Default: Brahmastra Part Test 1 (Neet 2025)

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--testId' && args[i + 1]) {
      targetTestId = args[i + 1];
    }
  }

  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Connected to MongoDB. Target TestId: ${targetTestId}`);

  const testDoc = await mongoose.connection.db.collection('mocktests').findOne({
    _id: new mongoose.Types.ObjectId(targetTestId)
  });

  if (!testDoc) {
    console.error(`Mocktest ${targetTestId} not found in database.`);
    process.exit(1);
  }

  const title = testDoc.title?.en || testDoc.title || 'Untitled Test';
  console.log(`Loaded Test: "${title}"`);

  const completed = loadState();
  const fields = ['resources.questionPdf', 'resources.answerPdf', 'resources.hindiQuestionPdf', 'resources.hindiAnswerPdf'];

  for (const field of fields) {
    const stateKey = `${targetTestId}:${field}`;
    if (completed.has(stateKey)) {
      console.log(`Skipping already completed asset: ${stateKey}`);
      continue;
    }

    const fieldKey = field.replace('resources.', '');
    const originalUrl = testDoc.resources?.[fieldKey];
    if (!originalUrl) {
      console.log(`Field ${field} is empty or missing in test document. Skipping.`);
      continue;
    }

    await processPdf({
      testId: targetTestId,
      field,
      originalUrl,
      title
    }, testDoc);
  }

  console.log(`\nAll assets for "${title}" have been successfully cleaned and cataloged!`);
  await mongoose.disconnect();
}

main().catch(err => {
  console.error('Fatal error during PDF cleaning:', err);
  process.exit(1);
});
