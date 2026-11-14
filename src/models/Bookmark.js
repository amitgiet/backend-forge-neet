const mongoose = require('mongoose');

const BookmarkSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    user_id: { type: String, required: true, index: true },
    question_id: { type: String, required: true, index: true },
    note: { type: String, default: null },
    tags: { type: [String], default: [] },
    sync_status: { type: String, default: 'SYNCED' },
    is_deleted: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    _id: false,
  }
);

BookmarkSchema.index({ user_id: 1, question_id: 1 }, { unique: true });
BookmarkSchema.index({ user_id: 1, updatedAt: 1 });

module.exports = mongoose.models.Bookmark || mongoose.model('Bookmark', BookmarkSchema);
