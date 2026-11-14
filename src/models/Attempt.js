const mongoose = require('mongoose');

const AttemptSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    user_id: { type: String, required: true, index: true },
    test_id: { type: String, default: null },
    question_id: { type: String, required: true, index: true },
    selected_option_id: { type: String, default: null },
    text_answer: { type: String, default: null },
    time_spent_ms: { type: Number, default: 0 },
    is_correct: { type: Boolean, default: null },
    status: {
      type: String,
      enum: ['answered', 'marked_for_review', 'answered_and_marked', 'skipped'],
      default: 'answered',
    },
    sync_status: { type: String, default: 'SYNCED' },
    attempted_at: { type: Date, default: Date.now },
    is_deleted: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    _id: false,
  }
);

AttemptSchema.index({ user_id: 1, updatedAt: 1 });
AttemptSchema.index({ user_id: 1, question_id: 1 });

module.exports = mongoose.models.Attempt || mongoose.model('Attempt', AttemptSchema);
