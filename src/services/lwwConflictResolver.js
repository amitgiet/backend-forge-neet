function resolveLWW(incomingRecord, existingRecord) {
  if (!existingRecord) {
    return { shouldApply: true, reason: 'NEW_RECORD' };
  }

  const incomingRaw = incomingRecord.updated_at || incomingRecord.local_timestamp || incomingRecord.updatedAt;
  const existingRaw = existingRecord.updatedAt || existingRecord.updated_at || existingRecord.local_timestamp;

  const incomingParsed = new Date(incomingRaw).getTime();
  const existingParsed = new Date(existingRaw).getTime();

  const incomingTime = Number.isNaN(incomingParsed) ? Date.now() : incomingParsed;
  const existingTime = Number.isNaN(existingParsed) ? 0 : existingParsed;

  const incomingDeleted = Boolean(incomingRecord.is_deleted);
  const existingDeleted = Boolean(existingRecord.is_deleted);

  const isTimeNear = Math.abs(incomingTime - existingTime) <= 100;
  if (isTimeNear) {
    if (incomingDeleted && !existingDeleted) {
      return { shouldApply: true, reason: 'SOFT_DELETE_PRECEDENCE' };
    }
    if (!incomingDeleted && existingDeleted) {
      return {
        shouldApply: false,
        reason: 'EXISTING_SOFT_DELETE_PRECEDENCE',
        existing_state: existingRecord,
      };
    }
  }

  if (incomingTime > existingTime) {
    return { shouldApply: true, reason: 'NEWER_TIMESTAMP' };
  }

  if (incomingTime < existingTime) {
    return {
      shouldApply: false,
      reason: 'ERR_LWW_STALE_WRITE',
      existing_state: existingRecord,
    };
  }

  const incomingId = String(incomingRecord.id || incomingRecord.entity_id || incomingRecord._id || '');
  const existingId = String(existingRecord._id ? existingRecord._id.toString() : (existingRecord.id || existingRecord.entity_id || ''));

  if (incomingId > existingId) {
    return { shouldApply: true, reason: 'UUID_TIE_BREAKER_WIN' };
  }

  return {
    shouldApply: false,
    reason: 'ERR_LWW_TIE_BREAKER_LOSS',
    existing_state: existingRecord,
  };
}

module.exports = { resolveLWW };
