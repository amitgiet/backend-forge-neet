const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

async function checkSubjectBreakdown() {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const impCol = db.collection('importedquestions');

  const combinedRegex = /(NEET|AIPMT|AIIMS|JIPMER)[^\]\)\n\r]{0,25}(19\d{2}|20\d{2})/i;

  const subjectStats = await impCol.aggregate([
    { $match: { question: { $regex: combinedRegex } } },
    { $group: { _id: '$subject', count: { $sum: 1 } } }
  ]).toArray();

  console.log('Subject Breakdown for Questions with Exam Year Tags in Question text:');
  console.log(subjectStats);

  const chemSample = await impCol.findOne({
    subject: 'chemistry',
    question: { $regex: combinedRegex }
  }, { projection: { questionId: 1, subject: 1, topic: 1, subTopic: 1, source: 1, question: 1 } });
  console.log('Chem sample:', chemSample);

  const physSample = await impCol.findOne({
    subject: 'physics',
    question: { $regex: combinedRegex }
  }, { projection: { questionId: 1, subject: 1, topic: 1, subTopic: 1, source: 1, question: 1 } });
  console.log('Phys sample:', physSample);

  await mongoose.disconnect();
}

checkSubjectBreakdown().catch(console.error);
