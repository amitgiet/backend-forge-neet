const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

async function checkTotalPyqSources() {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const impCol = db.collection('importedquestions');

  const pyqSourceCount = await impCol.countDocuments({
    $or: [
      { source: { $regex: /(previous year|pyq|neet|aipmt|aiims)/i } },
      { subTopic: { $regex: /(previous year|pyq|neet|aipmt|aiims)/i } }
    ]
  });

  const subjectPyqCounts = await impCol.aggregate([
    {
      $match: {
        $or: [
          { source: { $regex: /(previous year|pyq|neet|aipmt|aiims)/i } },
          { subTopic: { $regex: /(previous year|pyq|neet|aipmt|aiims)/i } }
        ]
      }
    },
    { $group: { _id: '$subject', count: { $sum: 1 } } }
  ]).toArray();

  console.log('Total questions where source or subTopic indicates PYQ/NEET/AIPMT:', pyqSourceCount);
  console.log('By subject:', subjectPyqCounts);

  await mongoose.disconnect();
}

checkTotalPyqSources().catch(console.error);
