const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

async function getDetailedSamples() {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const impCol = db.collection('importedquestions');

  const queries = [
    { question: /NEET\s*2024/i },
    { question: /NEET\s*2023/i },
    { question: /AIPMT\s*2015/i },
    { question: /AIIMS\s*2017/i }
  ];

  const samples = [];
  for (const q of queries) {
    const doc = await impCol.findOne(q, {
      projection: {
        questionId: 1,
        language: 1,
        subject: 1,
        chapterId: 1,
        topic: 1,
        subTopic: 1,
        source: 1,
        question: 1,
        options: 1,
        correct_option: 1,
        correct_answer: 1,
        explanation: 1,
        isPYQ: 1,
        pyqYear: 1,
        pyqExam: 1,
        tags: 1
      }
    });
    if (doc) samples.push(doc);
  }

  console.log(JSON.stringify(samples, null, 2));
  await mongoose.disconnect();
}

getDetailedSamples().catch(console.error);
