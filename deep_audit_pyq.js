const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

async function deepAudit() {
  const uri = process.env.MONGODB_URI;
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const impCol = db.collection('importedquestions');

  console.log('=== 1. Checking Question Text Embedded PYQ Patterns ===');
  
  const neetTextRegex = /(NEET|AIPMT|AIIMS|JIPMER)/i;
  const yearRegex = /\b(19\d{2}|20\d{2})\b/;
  const combinedRegex = /(NEET|AIPMT|AIIMS|JIPMER)[^\]\)\n\r]{0,25}(19\d{2}|20\d{2})/i;
  const bracketYearRegex = /\[(19\d{2}|20\d{2})\]/;

  const neetInQuestion = await impCol.countDocuments({ question: { $regex: neetTextRegex } });
  const combinedInQuestion = await impCol.countDocuments({ question: { $regex: combinedRegex } });
  const bracketYearInQuestion = await impCol.countDocuments({ question: { $regex: bracketYearRegex } });
  
  const neetInExplanation = await impCol.countDocuments({ explanation: { $regex: combinedRegex } });

  console.log({
    neetInQuestion,
    combinedInQuestion,
    bracketYearInQuestion,
    neetInExplanation
  });

  console.log('=== 2. Sample Question Texts with NEET/AIPMT / Year ===');
  const sampleCombined = await impCol.find({ question: { $regex: combinedRegex } }).limit(10).project({
    questionId: 1,
    subject: 1,
    topic: 1,
    subTopic: 1,
    source: 1,
    question: 1,
    explanation: 1
  }).toArray();

  sampleCombined.forEach((doc, idx) => {
    console.log(`\n--- SAMPLE ${idx + 1} (QID: ${doc.questionId}, Subject: ${doc.subject}) ---`);
    console.log(`Source: ${doc.source}`);
    console.log(`Topic: ${doc.topic} | SubTopic: ${doc.subTopic}`);
    console.log(`Question: ${doc.question ? doc.question.substring(0, 160) : 'null'}...`);
    const match = doc.question ? doc.question.match(/(NEET|AIPMT|AIIMS|JIPMER)[^\]\)\n\r]{0,25}(19\d{2}|20\d{2})/i) : null;
    if (match) console.log(`Matched Tag in Question: "${match[0]}"`);
  });

  console.log('\n=== 3. Breakdown of Sources & SubTopics with PYQ / NEET ===');
  const pyqSubtopics = await impCol.aggregate([
    { $match: { $or: [{ subTopic: { $regex: /(pyq|previous|neet|aipmt|aiims)/i } }, { source: { $regex: /(pyq|previous|neet|aipmt|aiims)/i } }] } },
    { $group: { _id: { subject: '$subject', subTopic: '$subTopic' }, count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 30 }
  ]).toArray();

  console.log('Top PYQ Subtopics:', JSON.stringify(pyqSubtopics, null, 2));

  console.log('\n=== 4. Extracting Distinct Exam Years from Question Text ===');
  const cursor = impCol.find({ question: { $regex: combinedRegex } }).project({ question: 1, source: 1, subject: 1 });
  const tagCounts = {};
  const examCounts = {};
  const yearCounts = {};
  let scanned = 0;

  while (await cursor.hasNext()) {
    const doc = await cursor.next();
    scanned++;
    const q = doc.question || '';
    const matches = q.match(/(NEET(\s*\(UG\))?|AIPMT|AIIMS|JIPMER)[\s\-_:,]*((?:19|20)\d{2})/gi) || [];
    for (const m of matches) {
      const clean = m.trim().toUpperCase().replace(/\s+/g, ' ');
      tagCounts[clean] = (tagCounts[clean] || 0) + 1;
      
      const yrMatch = clean.match(/(19|20)\d{2}/);
      if (yrMatch) {
        const yr = yrMatch[0];
        yearCounts[yr] = (yearCounts[yr] || 0) + 1;
      }
      if (/NEET/i.test(clean)) examCounts['NEET'] = (examCounts['NEET'] || 0) + 1;
      else if (/AIPMT/i.test(clean)) examCounts['AIPMT'] = (examCounts['AIPMT'] || 0) + 1;
      else if (/AIIMS/i.test(clean)) examCounts['AIIMS'] = (examCounts['AIIMS'] || 0) + 1;
      else if (/JIPMER/i.test(clean)) examCounts['JIPMER'] = (examCounts['JIPMER'] || 0) + 1;
    }
  }

  console.log(`Scanned ${scanned} matching questions.`);
  console.log('Top 40 Extracted Tags:', Object.entries(tagCounts).sort((a,b) => b[1]-a[1]).slice(0, 40));
  console.log('Extracted Exam Counts:', examCounts);
  console.log('Extracted Year Counts:', Object.entries(yearCounts).sort((a,b) => b[0]-a[0]));

  console.log('\n=== 5. Checking pyqmarkedncerts collection ===');
  const pyqMarkedCol = db.collection('pyqmarkedncerts');
  const pyqMarkedCount = await pyqMarkedCol.countDocuments();
  console.log('pyqmarkedncerts total:', pyqMarkedCount);
  if (pyqMarkedCount > 0) {
    const sample = await pyqMarkedCol.find({}).limit(3).toArray();
    console.log('pyqmarkedncerts sample:', JSON.stringify(sample, null, 2));
  }

  await mongoose.disconnect();
}

deepAudit().catch(err => {
  console.error(err);
  process.exit(1);
});
