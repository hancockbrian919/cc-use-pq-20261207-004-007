import { digest } from '../protocol/canonical.js';
import { requireCondition } from '../protocol/validation.js';
import { businessRange, rangesOrdered } from '../calibration/business-time.js';

export function initialState() {
  return {
    version: 1,
    sites: {},
    devices: {},
    streams: {},
    released: [],
    attempts: [],
    quarantine: {},
    calibrations: {},
    subscriptions: {},
    leases: {},
    nextAttempt: 1,
    nextRecord: 1,
    nextRelease: 1,
    audit: [],
  };
}

function integrity(condition, message) {
  requireCondition(condition, 'INTEGRITY_FAILURE', message);
}

export function auditEvent(state, { action, input, result, now }) {
  const previous = state.audit.at(-1);
  integrity(!previous || now >= previous.time, 'transaction time precedes previous transaction');
  const event = {
    sequence: state.audit.length + 1,
    time: now,
    action,
    requestDigest: digest(input),
    resultDigest: digest(result),
    previous: previous?.hash ?? null,
  };
  event.hash = digest(event);
  state.audit.push(event);
  return event;
}

function verifyAudit(state) {
  let previous = null;
  let time = 0;
  for (const [index, entry] of state.audit.entries()) {
    const { hash, ...body } = entry;
    integrity(entry.sequence === index + 1, 'audit sequence mismatch');
    integrity(entry.previous === previous && digest(body) === hash, 'audit chain mismatch');
    integrity(entry.time >= time, 'audit time is not monotonic');
    previous = hash;
    time = entry.time;
  }
}

function verifyTrust(state) {
  for (const [id, site] of Object.entries(state.sites)) {
    integrity(site.id === id && Number.isSafeInteger(site.revision), 'site identity mismatch');
  }
  for (const [id, device] of Object.entries(state.devices)) {
    integrity(device.id === id && Object.hasOwn(state.sites, device.site), 'device identity mismatch');
    integrity(device.keyFingerprint === digest(device.publicKey), 'device key fingerprint mismatch');
  }
}

function verifyCalibrations(state) {
  for (const [id, credential] of Object.entries(state.calibrations)) {
    integrity(credential.id === id && Object.hasOwn(state.devices, credential.device),
      'calibration identity mismatch');
    integrity(
      credential.originalFrom <= credential.originalTo
        && credential.businessFrom <= credential.businessTo
        && credential.verifiedFrom <= credential.verifiedTo,
      'calibration interval mismatch',
    );
    integrity(
      credential.verifiedFrom >= credential.businessFrom
        && credential.verifiedTo <= credential.businessTo,
      'calibration verified interval mismatch',
    );
    integrity(Array.isArray(credential.history) && credential.history.length >= 1
      && credential.history[0].action === 'registered', 'calibration history mismatch');
    integrity(credential.basisDigest === digest({ basis: credential.basis, note: credential.note }),
      'calibration basis digest mismatch');
    integrity(credential.site === state.devices[credential.device].site,
      'calibration site mismatch');
    if (credential.status === 'superseded') {
      const replacement = state.calibrations[credential.supersededBy];
      integrity(replacement && replacement.device === credential.device, 'calibration chain mismatch');
    } else {
      integrity(credential.status === 'active' && credential.supersededBy === null,
        'calibration status mismatch');
    }
  }
}

function verifyInbox(state) {
  const ids = new Set();
  const indexes = new Set();
  let highestRecord = 0;
  for (const [id, stream] of Object.entries(state.streams)) {
    integrity(stream.device === id && Object.hasOwn(state.devices, id), 'invalid stream device');
    integrity(Number.isSafeInteger(stream.through) && stream.through >= 0, 'stream invalid watermark');
    const records = Object.values(stream.records).sort((a, b) => a.sequence - b.sequence);
    let through = 0;
    let pending = 0;
    let previousRange = null;
    for (const record of records) {
      integrity(record.id > 0 && !ids.has(record.id), 'duplicate record identity');
      ids.add(record.id);
      highestRecord = Math.max(highestRecord, record.id);
      integrity(record.device === id && record.site === state.devices[id].site, 'record ownership mismatch');
      integrity(stream.records[record.sequence] === record, 'record sequence mismatch');
      integrity(record.digest === digest(record.envelope), 'record digest mismatch');
      const [businessFrom, businessTo] = businessRange(record);
      integrity(businessFrom <= businessTo, 'record business time mismatch');
      integrity(previousRange === null
        || rangesOrdered(previousRange[0], previousRange[1], businessFrom, businessTo),
      'capture order mismatch');
      previousRange = [businessFrom, businessTo];
      if (record.calibration) {
        const credential = state.calibrations[record.calibration.credentialId];
        integrity(credential && credential.device === id, 'calibration reference mismatch');
        integrity(Array.isArray(record.calibrationHistory) && record.calibrationHistory.length >= 1
          && record.calibrationHistory.at(-1).credentialId === record.calibration.credentialId
          && record.calibrationHistory.at(-1).businessFrom === record.calibration.businessFrom
          && record.calibrationHistory.at(-1).businessTo === record.calibration.businessTo,
        'calibration history mismatch');
        integrity(record.businessFrom === record.calibration.businessFrom
          && record.businessTo === record.calibration.businessTo, 'calibrated business range mismatch');
        // The stored business range must be exactly what the cited credential
        // maps the signed capture time to; a hand-edited bound cannot survive.
        const mappedLow = record.capturedAt + credential.businessFrom - credential.originalFrom;
        const mappedHigh = record.capturedAt + credential.businessTo - credential.originalTo;
        integrity(record.businessFrom === Math.min(mappedLow, mappedHigh)
          && record.businessTo === Math.max(mappedLow, mappedHigh),
        'calibrated business range does not match credential mapping');
        integrity(record.capturedAt >= credential.originalFrom
          && record.capturedAt <= credential.originalTo,
        'calibrated record outside credential original range');
        const quarantined = state.quarantine[record.calibration.originalAttemptId];
        integrity(quarantined && digest(quarantined.envelope) === record.digest,
          'calibrated record original evidence mismatch');
      } else {
        integrity(record.businessFrom === undefined && record.businessTo === undefined,
          'business time found without calibration evidence');
      }
      if (record.status === 'released') {
        through++;
        integrity(record.sequence === through, 'released stream is not contiguous');
        const reference = state.released[record.releaseIndex - 1];
        integrity(reference && reference.device === id && reference.sequence === record.sequence, 'release reference mismatch');
        integrity(!indexes.has(record.releaseIndex), 'duplicate release index');
        indexes.add(record.releaseIndex);
      } else {
        pending++;
        integrity(record.status === 'pending' && record.releaseIndex === null && record.releasedAt === null,
          'invalid pending record');
        integrity(record.sequence > stream.through + 1, 'contiguous record unexpectedly pending');
      }
    }
    integrity(through === stream.through && pending === stream.pending, 'stream count mismatch');
    const tail = stream.records[stream.through];
    integrity(stream.lastCapturedAt === (tail?.capturedAt ?? null), 'stream last capture mismatch');
  }
  integrity(highestRecord + 1 === state.nextRecord && ids.size === highestRecord, 'record counter mismatch');
  integrity(indexes.size === state.released.length && state.nextRelease === state.released.length + 1,
    'release counter mismatch');

  let attemptId = 1;
  for (const attempt of state.attempts) {
    integrity(attempt.id === attemptId++, 'attempt sequence mismatch');
    if (attempt.recordId !== undefined) {
      const record = state.streams[attempt.summary.device]?.records[attempt.summary.sequence];
      integrity(record?.id === attempt.recordId && record.digest === attempt.summary.digest, 'attempt record mismatch');
    }
    if (attempt.quarantined) {
      const item = state.quarantine[attempt.id];
      integrity(item && item.attemptId === attempt.id && digest(item.envelope) === attempt.summary.digest,
        'quarantine reference mismatch');
      integrity(item.firstReason === item.reason && item.firstAttemptId === attempt.id
        && Number.isSafeInteger(item.firstReceivedAt), 'quarantine first-decision mismatch');
    }
  }
  integrity(attemptId === state.nextAttempt, 'attempt counter mismatch');
  for (const key of Object.keys(state.quarantine)) {
    const item = state.quarantine[key];
    const attempt = state.attempts[Number(key) - 1];
    integrity(attempt?.quarantined, 'orphaned quarantine record');
    integrity(Array.isArray(item.reviews), 'quarantine review history mismatch');
    for (const review of item.reviews) {
      const reviewAttempt = state.attempts[review.attemptId - 1];
      integrity(reviewAttempt && reviewAttempt.summary.device === item.envelope.body.device
        && reviewAttempt.summary.sequence === item.envelope.body.sequence
        && reviewAttempt.review !== undefined, 'quarantine review attempt mismatch');
      if (review.outcome === 'accepted') {
        const stream = state.streams[item.envelope.body.device];
        const record = stream?.records[item.envelope.body.sequence];
        integrity(record?.id === review.recordId && record.calibration
          && record.calibration.originalAttemptId === item.attemptId,
        'accepted quarantine review mismatch');
      }
      if (review.credentialId !== null) {
        integrity(state.calibrations[review.credentialId], 'review credential mismatch');
      }
    }
  }
}

function verifyDelivery(state) {
  for (const [key, subscription] of Object.entries(state.subscriptions)) {
    integrity(subscription.id === key && subscription.sites.every((id) => Object.hasOwn(state.sites, id)),
      'subscription identity mismatch');
    integrity(subscription.window === null
      || (subscription.window.from < subscription.window.to
        && typeof subscription.window.label === 'string'),
    'subscription window mismatch');
    let cursor = 0;
    for (const receipt of subscription.receipts) {
      const lease = state.leases[receipt.leaseId];
      integrity(lease?.status === 'acknowledged' && lease.subscription === subscription.id
        && digest(lease.receipt) === digest(receipt), 'receipt lease mismatch');
      integrity(receipt.previousCursor === cursor && receipt.cursor > cursor, 'receipt cursor mismatch');
      cursor = receipt.cursor;
    }
    integrity(subscription.cursor === cursor && cursor <= state.released.length, 'subscription cursor mismatch');
    if (subscription.activeLease !== null) {
      const lease = state.leases[subscription.activeLease];
      integrity(subscription.active && lease?.subscription === key && lease.status === 'active'
        && lease.from === cursor && lease.revision === subscription.revision, 'active lease mismatch');
    }
  }
  for (const [key, lease] of Object.entries(state.leases)) {
    const subscription = state.subscriptions[lease.subscription];
    integrity(lease.id === key && subscription, 'lease identity mismatch');
    integrity(JSON.stringify(lease.window ?? null) === JSON.stringify(subscription.window),
      'lease window mismatch');
    integrity(lease.through > lease.from && lease.items.length > 0 && lease.manifest === digest(lease.items),
      'lease manifest mismatch');
    let previous = lease.from;
    for (const item of lease.items) {
      const record = state.streams[item.device]?.records[item.sequence];
      integrity(record && record.id === item.recordId && record.site === item.site
        && record.digest === item.digest && record.releaseIndex === item.releaseIndex
        && record.status === 'released', 'lease record mismatch');
      const [businessFrom, businessTo] = businessRange(record);
      integrity(item.businessFrom === businessFrom && item.businessTo === businessTo
        && item.originalCapturedAt === record.capturedAt
        && item.credentialId === (record.calibration?.credentialId ?? null),
      'lease item business time mismatch');
      integrity(item.releaseIndex > previous, 'lease order mismatch');
      previous = item.releaseIndex;
    }
    integrity(previous === lease.through, 'lease boundary mismatch');
    if (lease.status === 'active') {
      integrity(subscription.activeLease === key, 'active lease is unreferenced');
    } else if (lease.status === 'acknowledged') {
      integrity(subscription.receipts.some((receipt) => receipt.leaseId === key), 'acknowledged lease missing receipt');
    } else {
      integrity(lease.status === 'cancelled', 'unknown lease status');
    }
  }
}

export function verifyState(state) {
  integrity(state && state.version === 1, 'unsupported state format');
  verifyTrust(state);
  verifyCalibrations(state);
  verifyInbox(state);
  verifyDelivery(state);
  verifyAudit(state);
  return state;
}
