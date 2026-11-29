const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

async function runAudit() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI not found in .env');
    process.exit(1);
  }

  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const collections = await db.listCollections().toArray();
  const colNames = collections.map(c => c.name);

  const results = {
    allCollections: colNames,
    counts: {},
    questionsAnalysis: {},
    importedQuestionsAnalysis: {},
    sampleDocs: []
  };

  for (const name of ['questions', 'importedquestions']) {
    if (colNames.includes(name)) {
      results.counts[name] = await db.collection(name).countDocuments();
    }
  }

  if (colNames.includes('questions')) {
    const qCol = db.collection('questions');
    const totalQ = results.counts['questions'];
    
    const isPyqCount = await qCol.countDocuments({ isPYQ: true });
    const hasPyqData = await qCol.countDocuments({ 'pyqData.year': { $exists: true, $ne: null } });
    const hasConceptTags = await qCol.countDocuments({ conceptTags: { $exists: true, $not: { $size: 0 } } });
    const hasTags = await qCol.countDocuments({ tags: { $exists: true, $not: { $size: 0 } } });

    const distinctExamTypes = await qCol.distinct('examTypes');
    const distinctPyqExams = await qCol.distinct('pyqData.exam');
    const distinctPyqYears = await qCol.distinct('pyqData.year');

    const pyqTagsRegex = await qCol.distinct('conceptTags', {
      conceptTags: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i }
    });

    results.questionsAnalysis = {
      total: totalQ,
      isPYQ_true: isPyqCount,
      hasPyqDataYear: hasPyqData,
      hasConceptTags: hasConceptTags,
      hasTagsField: hasTags,
      distinctExamTypes,
      distinctPyqExams,
      distinctPyqYears: distinctPyqYears.sort((a,b) => b-a),
      matchingConceptTags: pyqTagsRegex.slice(0, 50)
    };
  }

  if (colNames.includes('importedquestions')) {
    const impCol = db.collection('importedquestions');
    const totalImp = results.counts['importedquestions'];

    const isPyqTrue = await impCol.countDocuments({ isPYQ: true });
    const pyqYearExists = await impCol.countDocuments({ pyqYear: { $exists: true, $ne: null } });
    const pyqExamExists = await impCol.countDocuments({ pyqExam: { $exists: true, $ne: null } });
    const hasTags = await impCol.countDocuments({ tags: { $exists: true, $not: { $size: 0 } } });
    const sourceExists = await impCol.countDocuments({ source: { $exists: true, $ne: null } });

    const distinctPyqExams = await impCol.distinct('pyqExam');
    const distinctPyqYears = await impCol.distinct('pyqYear');

    const pyqYearCounts = await impCol.aggregate([
      { $match: { pyqYear: { $ne: null } } },
      { $group: { _id: { year: '$pyqYear', exam: '$pyqExam' }, count: { $sum: 1 } } },
      { $sort: { '_id.year': -1 } }
    ]).toArray();

    const regexTags = await impCol.distinct('tags', {
      tags: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i }
    });

    const tagCounts = await impCol.aggregate([
      { $unwind: '$tags' },
      { $match: { tags: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i } } },
      { $group: { _id: '$tags', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 100 }
    ]).toArray();

    const sourceMatches = await impCol.countDocuments({
      source: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i }
    });

    const distinctSourcesSample = await impCol.aggregate([
      { $match: { source: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i } } },
      { $group: { _id: '$source', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 20 }
    ]).toArray();

    const questionTextMatches = await impCol.countDocuments({
      question: { $regex: /\b(neet|aipmt|aiims)\s*[-_]?\s*(19|20)\d{2}\b/i }
    });

    results.importedQuestionsAnalysis = {
      total: totalImp,
      isPYQ_true: isPyqTrue,
      pyqYearExists,
      pyqExamExists,
      hasTags,
      sourceExists,
      distinctPyqExams,
      distinctPyqYears: distinctPyqYears.filter(Boolean).sort((a,b) => b-a),
      pyqYearCounts,
      matchingTagsCount: regexTags.length,
      matchingTagsSample: regexTags.slice(0, 50),
      topMatchingTags: tagCounts,
      sourceMatchesCount: sourceMatches,
      distinctSourcesSample,
      questionTextMatchesCount: questionTextMatches
    };

    const sampleQuery = {
      $or: [
        { isPYQ: true },
        { pyqYear: { $ne: null } },
        { tags: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i } },
        { source: { $regex: /(neet|aipmt|aiims|pyq|\b(19|20)\d{2}\b)/i } }
      ]
    };

    const samples = await impCol.find(sampleQuery).limit(5).toArray();
    results.sampleDocs = samples.map(doc => {
      return {
        _id: doc._id,
        questionId: doc.questionId,
        subject: doc.subject,
        chapterId: doc.chapterId,
        topic: doc.topic,
        subTopic: doc.subTopic,
        isPYQ: doc.isPYQ,
        pyqYear: doc.pyqYear,
        pyqExam: doc.pyqExam,
        pyqShift: doc.pyqShift,
        tags: doc.tags,
        source: doc.source,
        questionPreview: doc.question ? doc.question.substring(0, 120) + '...' : null,
        correct_option: doc.correct_option,
        hasExplanation: !!doc.explanation
      };
    });
  }

  console.log(JSON.stringify(results, null, 2));
  await mongoose.disconnect();
}

runAudit().catch(err => {
  console.error('Audit failed:', err);
  process.exit(1);
});
