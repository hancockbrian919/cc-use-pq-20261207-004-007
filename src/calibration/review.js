import { validateEnvelope, summarize } from '../protocol/envelope.js';
import {
  fields, integer, lookup, clone, requireCondition,
} from '../protocol/validation.js';
import { CalibrationAuthority } from './credentials.js';
import { businessRange, rangesOrdered } from './business-time.js';

// Rejections that a calibration credential is allowed to cure. Everything else
// (identity, signature, revocation, metric policy, sequence conflicts) is an
// independent ineligibility that corrected clocks must never override.
const TIME_REASONS = new Set([
  'CAPTURE_TIME_OUTSIDE_WINDOW',
  'READING_TIME_OUTSIDE_WINDOW',
  'KEY_OUT_OF_PERIOD',
]);

// Map one device-clock instant to its business range. A rate-drifting clock can
// compress an interval, so the two bounds are oriented explicitly rather than
// assuming the lower original bound keeps the lower offset.
function correction(credential, originalCapturedAt) {
  const mappedFrom = originalCapturedAt + credential.businessFrom - credential.originalFrom;
  const mappedTo = originalCapturedAt + credential.businessTo - credential.originalTo;
  return {
    businessFrom: Math.min(mappedFrom, mappedTo),
    businessTo: Math.max(mappedFrom, mappedTo),
  };
}

function mapInstant(credential, instant) {
  const lower = instant + credential.businessFrom - credential.originalFrom;
  const upper = instant + credential.businessTo - credential.originalTo;
  return [Math.min(lower, upper), Math.max(lower, upper)];
}

function calibrationEvidence(credential, item, businessFrom, businessTo) {
  return {
    credentialId: credential.id,
    credentialRevision: credential.revision,
    basisDigest: credential.basisDigest,
    originalFrom: credential.originalFrom,
    originalTo: credential.originalTo,
    businessFrom,
    businessTo,
    verifiedFrom: credential.verifiedFrom,
    verifiedTo: credential.verifiedTo,
    originalAttemptId: item.attemptId,
    originalReason: item.reason,
  };
}

// Shared verification for a first review and for later refinement. It returns
// either { held: reason } / { rejected: reason } or the fully checked business
// range plus current policy evidence. During refinement the record already
// exists, so its own id is excluded from sequence and neighbour checks.
function evaluate(inbox, envelope, summary, credential, now, excludeRecordId = null) {
  const state = inbox.state;
  const device = lookup(state.devices, summary.device, 'device');
  const site = lookup(state.sites, device.site, 'site');
  const { businessFrom, businessTo } = correction(credential, summary.capturedAt);

  // The signed evidence must itself fall inside the credential's original-time
  // coverage, including every reading stamped by the same clock.
  for (const reading of envelope.body.readings) {
    if (reading.time < credential.originalFrom || reading.time > credential.originalTo) {
      return { held: 'CALIBRATION_OUTSIDE_ORIGINAL_RANGE' };
    }
  }

  // Key authorization is re-checked against the calibrated business range. A
  // range that crosses a key boundary stays undetermined: picking the side that
  // repairs the sequence would be guessing.
  if (businessFrom < device.validFrom || businessTo >= device.validUntil) {
    return { held: 'CALIBRATION_CROSSES_KEY_WINDOW' };
  }
  for (const reading of envelope.body.readings) {
    const [readingFrom, readingTo] = mapInstant(credential, reading.time);
    if (readingFrom < device.validFrom || readingTo >= device.validUntil) {
      return { held: 'CALIBRATION_CROSSES_KEY_WINDOW' };
    }
  }

  // Metric policy is independent of the clock and is judged under current rules.
  for (const reading of envelope.body.readings) {
    if (!Object.hasOwn(site.rules.metrics, reading.metric)) {
      return { rejected: 'UNKNOWN_METRIC' };
    }
    const rule = site.rules.metrics[reading.metric];
    if (reading.unit !== rule.unit || reading.value < rule.minimum || reading.value > rule.maximum) {
      return { rejected: 'METRIC_OUTSIDE_POLICY' };
    }
  }

  const stream = state.streams[summary.device];
  const previous = stream?.records[summary.sequence];
  if (previous && previous.id !== excludeRecordId) {
    return { rejected: 'SEQUENCE_CONFLICT' };
  }
  if (stream && summary.sequence <= stream.through && previous?.id !== excludeRecordId) {
    return { rejected: 'SEQUENCE_ALREADY_CLOSED' };
  }
  const through = stream?.through ?? 0;
  const ahead = summary.sequence - through - 1;
  if (ahead > site.rules.maxGap) {
    return { rejected: 'GAP_EXCEEDS_POLICY' };
  }
  if (stream && ahead > 0 && stream.pending >= site.rules.maxPending) {
    return { rejected: 'PENDING_LIMIT_REACHED' };
  }

  // Chronology is judged on business ranges against the accepted neighbours so
  // an out-of-order late batch cannot be forced into a stream it contradicts.
  const neighbor = (direction) => {
    if (!stream) {
      return undefined;
    }
    const found = inbox.neighbor(stream, summary.sequence, direction);
    return found && found.id !== excludeRecordId ? found : undefined;
  };
  const earlier = neighbor(-1);
  const later = neighbor(1);
  if (earlier) {
    const [earlierFrom, earlierTo] = businessRange(earlier);
    if (!rangesOrdered(earlierFrom, earlierTo, businessFrom, businessTo)) {
      return { held: 'CALIBRATION_ORDER_CONFLICT' };
    }
  }
  if (later) {
    const [laterFrom, laterTo] = businessRange(later);
    if (!rangesOrdered(businessFrom, businessTo, laterFrom, laterTo)) {
      return { held: 'CALIBRATION_ORDER_CONFLICT' };
    }
  }
  return {
    businessFrom,
    businessTo,
    evidence: { site: site.id, revision: site.revision, keyFingerprint: device.keyFingerprint },
    rules: site.rules,
    evaluatedAt: now,
  };
}

function recordReviewAttempt(inbox, item, result, now) {
  const attempt = inbox.recordAttempt(summarize(item.envelope), result, now);
  item.reviews.push({
    attemptId: attempt.id,
    at: now,
    outcome: result.outcome === 'accepted' ? 'accepted' : (result.held ? 'held' : 'rejected'),
    reason: result.reason ?? null,
    credentialId: result.credential?.id ?? null,
    credentialRevision: result.credential?.revision ?? null,
    basisDigest: result.credential?.basisDigest ?? null,
    businessFrom: result.businessFrom ?? null,
    businessTo: result.businessTo ?? null,
    recordId: result.recordId ?? null,
  });
  return attempt;
}

export function reviewQuarantine(inbox, input, now) {
  fields(input, ['attemptId'], ['credentialId'], 'calibration review');
  integer(input.attemptId, 'attemptId', 1);
  const item = lookup(inbox.state.quarantine, input.attemptId, 'quarantined envelope');
  const envelope = item.envelope;
  validateEnvelope(envelope);
  const summary = summarize(envelope);

  const acceptedReview = item.reviews.find((review) => review.outcome === 'accepted');
  if (acceptedReview) {
    // Repeating a completed review is idempotent and never replays the record.
    return clone(inbox.state.attempts[acceptedReview.attemptId - 1]);
  }

  // Re-authenticate the untouched original under the current trust state.
  // Independent ineligibility is decided before any clock correction, so a
  // credential is never even consulted for identity, revocation or metric fails.
  const auth = inbox.registry.inspect(envelope, now);
  if (!auth.allowed && !TIME_REASONS.has(auth.reason)) {
    return recordReviewAttempt(inbox, item, {
      outcome: 'rejected',
      reason: auth.reason,
      evidence: auth.evidence,
      review: true,
    }, now);
  }
  // The first rejection itself must have been a time-window failure; otherwise
  // there is nothing a clock correction could repair.
  if (!TIME_REASONS.has(item.reason)) {
    return recordReviewAttempt(inbox, item, {
      outcome: 'rejected',
      reason: item.reason,
      evidence: clone(item.evidence),
      review: true,
    }, now);
  }

  const authority = new CalibrationAuthority(inbox.state, inbox.registry);
  const credential = authority.select(summary.device, summary.capturedAt, input.credentialId);

  const verdict = evaluate(inbox, envelope, summary, credential, now);
  if (verdict.held || verdict.rejected) {
    const heldRange = verdict.held ? correction(credential, summary.capturedAt) : null;
    const result = {
      outcome: 'rejected',
      reason: verdict.held ?? verdict.rejected,
      held: Boolean(verdict.held),
      evidence: auth.evidence ?? clone(item.evidence),
      review: true,
      credential: { id: credential.id, revision: credential.revision, basisDigest: credential.basisDigest },
      businessFrom: heldRange?.businessFrom,
      businessTo: heldRange?.businessTo,
    };
    return recordReviewAttempt(inbox, item, result, now);
  }

  const stream = inbox.streamFor(summary.device);
  const record = {
    ...summary,
    id: inbox.state.nextRecord++,
    receivedAt: now,
    envelope: clone(envelope),
    evidence: verdict.evidence,
    status: 'pending',
    releasedAt: null,
    releaseIndex: null,
    businessFrom: verdict.businessFrom,
    businessTo: verdict.businessTo,
    calibration: calibrationEvidence(credential, item, verdict.businessFrom, verdict.businessTo),
    calibrationHistory: [calibrationEvidence(credential, item, verdict.businessFrom, verdict.businessTo)],
  };
  stream.records[record.sequence] = record;
  stream.pending++;
  const released = inbox.releaseContiguous(stream, now);
  const attempt = recordReviewAttempt(inbox, item, {
    outcome: 'accepted',
    recordId: record.id,
    status: record.status,
    evidence: record.evidence,
    released,
    review: true,
    credential: { id: credential.id, revision: credential.revision, basisDigest: credential.basisDigest },
    businessFrom: verdict.businessFrom,
    businessTo: verdict.businessTo,
  }, now);
  return attempt;
}

// Follow-up handling once sharper evidence exists. The original envelope, first
// rejection and every earlier interpretation remain on the audit trail; only
// the current business bounds of the already accepted record move, and only
// inside what the new credential can prove.
export function refineReviewed(inbox, input, now) {
  fields(input, ['attemptId'], ['credentialId'], 'calibrated record refinement');
  integer(input.attemptId, 'attemptId', 1);
  const item = lookup(inbox.state.quarantine, input.attemptId, 'quarantined envelope');
  const acceptedReview = item.reviews.find((review) => review.outcome === 'accepted');
  requireCondition(acceptedReview, 'CONFLICT', 'quarantined envelope has no accepted calibration review');
  const stream = lookup(inbox.state.streams, item.envelope.body.device, 'device stream');
  const record = lookup(stream.records, item.envelope.body.sequence, 'record');
  requireCondition(record.id === acceptedReview.recordId && record.calibration,
    'INTEGRITY_FAILURE', 'calibrated record no longer matches its review history');

  const summary = summarize(item.envelope);
  const authority = new CalibrationAuthority(inbox.state, inbox.registry);
  const credential = authority.select(summary.device, summary.capturedAt, input.credentialId);
  const verdict = evaluate(inbox, item.envelope, summary, credential, now, record.id);
  requireCondition(!verdict.rejected, 'CONFLICT',
    'refined calibration fails an independent policy check: ' + (verdict.rejected ?? ''));
  requireCondition(!verdict.held, 'CALIBRATION_HELD',
    'refined calibration remains undetermined: ' + (verdict.held ?? ''));

  // Re-applying the identical interpretation is idempotent and must not append
  // a duplicate history entry or advance the attempt sequence.
  if (record.calibration.credentialId === credential.id
      && record.calibration.credentialRevision === credential.revision
      && record.businessFrom === verdict.businessFrom
      && record.businessTo === verdict.businessTo) {
    const lastReview = item.reviews.at(-1);
    return clone(inbox.state.attempts[lastReview.attemptId - 1]);
  }

  const previous = { from: record.businessFrom, to: record.businessTo };
  record.businessFrom = verdict.businessFrom;
  record.businessTo = verdict.businessTo;
  const entry = calibrationEvidence(credential, item, verdict.businessFrom, verdict.businessTo);
  record.calibrationHistory.push(entry);
  record.calibration = entry;
  const attempt = inbox.recordAttempt(summary, {
    outcome: 'accepted',
    recordId: record.id,
    status: record.status,
    review: 'refined',
    credential: { id: credential.id, revision: credential.revision, basisDigest: credential.basisDigest },
    previousBusinessFrom: previous.from,
    previousBusinessTo: previous.to,
    businessFrom: verdict.businessFrom,
    businessTo: verdict.businessTo,
  }, now);
  item.reviews.push({
    attemptId: attempt.id,
    at: now,
    outcome: 'refined',
    reason: null,
    credentialId: credential.id,
    credentialRevision: credential.revision,
    basisDigest: credential.basisDigest,
    businessFrom: verdict.businessFrom,
    businessTo: verdict.businessTo,
    recordId: record.id,
  });
  return attempt;
}
