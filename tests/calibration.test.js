import test from 'node:test';
import assert from 'node:assert/strict';
import {
  environment, addSite, addDevice, envelope, rules, subscribe, lease, ack, NOW,
} from './support.js';
import { digest } from '../src/protocol/canonical.js';

const SKEW = 12_000;

function skewed(device, sequence, skew = SKEW, options = {}) {
  const capturedAt = NOW - 1000 + sequence - skew;
  return envelope(device, sequence, {
    capturedAt,
    readings: [{ time: capturedAt, metric: 'temperature', unit: 'celsius', value: 50 }],
    ...options,
  });
}

// Credential mapping a skewed device clock back to the real business clock.
function credential(ledger, id, device, overrides = {}) {
  return ledger.registerCalibration({
    id,
    device: device.id,
    originalFrom: NOW - 1000 - SKEW,
    originalTo: NOW + 1000 - SKEW,
    businessFrom: NOW - 1000,
    businessTo: NOW + 1000,
    verifiedFrom: NOW - 1000,
    verifiedTo: NOW + 1000,
    operator: 'ops-maya',
    basis: 'site work order #4471 measured clock drift against reference NTP trace',
    ...overrides,
  });
}

test('calibration credentials are device scoped and keep full evidence history', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const created = credential(ledger, 'cal-1', device);
  assert.equal(created.status, 'active');
  assert.equal(created.revision, 1);
  assert.equal(created.history[0].action, 'registered');
  assert.throws(() => credential(ledger, 'cal-1', device), { code: 'CONFLICT' });

  // The verifiable interval must be explainable by the declared correction.
  assert.throws(() => ledger.registerCalibration({
    id: 'cal-bad',
    device: device.id,
    originalFrom: 0, originalTo: 100,
    businessFrom: 1000, businessTo: 1100,
    verifiedFrom: 5000, verifiedTo: 5001,
    operator: 'ops-maya', basis: 'unsupported',
  }), { code: 'INVALID_INPUT' });

  // Refinement can only narrow.
  const refined = ledger.refineCalibration({
    id: 'cal-1',
    expectedRevision: 1,
    device: device.id,
    originalFrom: NOW - 500 - SKEW,
    originalTo: NOW + 500 - SKEW,
    businessFrom: NOW - 500,
    businessTo: NOW + 500,
    verifiedFrom: NOW - 400,
    verifiedTo: NOW + 400,
    operator: 'ops-maya',
    basis: 'trace correlation narrowed the drift window',
  });
  assert.equal(refined.revision, 2);
  assert.deepEqual(refined.history.map((entry) => entry.action), ['registered', 'refined']);
  assert.throws(() => ledger.refineCalibration({
    id: 'cal-1',
    expectedRevision: 2,
    device: device.id,
    originalFrom: NOW - 6000 - SKEW,
    originalTo: NOW + 500 - SKEW,
    businessFrom: NOW - 500,
    businessTo: NOW + 500,
    verifiedFrom: NOW - 400,
    verifiedTo: NOW + 400,
    operator: 'ops-maya', basis: 'attempt to widen',
  }), { code: 'CONFLICT' });
  assert.equal(ledger.calibrations(device.id).length, 1);
});

test('a credential for another device or another time range never changes the decision', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  addSite(ledger, 'west');
  const sensor = addDevice(ledger, 'east', 'sensor');
  const other = addDevice(ledger, 'east', 'other');
  const wrongSiteDevice = addDevice(ledger, 'west', 'westsensor');
  const rejected = ledger.ingest(skewed(sensor, 1));
  assert.equal(rejected.reason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  assert.equal(rejected.quarantined, true);
  const attemptsBefore = ledger.attempts().length;

  // No credential at all.
  assert.throws(() => ledger.reviewQuarantine({ attemptId: rejected.id }),
    { code: 'CALIBRATION_NOT_APPLICABLE' });
  // Credential registered for a different device.
  credential(ledger, 'cal-other', other);
  assert.throws(() => ledger.reviewQuarantine({ attemptId: rejected.id, credentialId: 'cal-other' }),
    { code: 'CALIBRATION_NOT_APPLICABLE' });
  // Credential for a device on another site.
  credential(ledger, 'cal-west', wrongSiteDevice);
  assert.throws(() => ledger.reviewQuarantine({ attemptId: rejected.id, credentialId: 'cal-west' }),
    { code: 'CALIBRATION_NOT_APPLICABLE' });
  // Credential for the right device but an original range that excludes the
  // signed capture time.
  credential(ledger, 'cal-wrong-range', sensor, {
    originalFrom: NOW + 100_000,
    originalTo: NOW + 200_000,
    businessFrom: NOW + 100_000 + SKEW,
    businessTo: NOW + 200_000 + SKEW,
    verifiedFrom: NOW + 100_000 + SKEW,
    verifiedTo: NOW + 200_000 + SKEW,
  });
  assert.throws(() => ledger.reviewQuarantine({
    attemptId: rejected.id, credentialId: 'cal-wrong-range',
  }), { code: 'CALIBRATION_OUTSIDE_ORIGINAL_RANGE' });

  // Nothing was admitted and no review attempt was written.
  assert.equal(ledger.progress(sensor.id).through, 0);
  assert.equal(ledger.attempts().length, attemptsBefore);
  const item = ledger.quarantine(rejected.id);
  assert.deepEqual(item.reviews, []);
  assert.equal(item.firstReason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
});

test('a valid calibration repairs the missing segment and preserves original evidence', (t) => {
  const { ledger, reopen } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'client', ['east']);

  // Sequences 2 and 3 arrive first; the late sequence 1 is isolated on arrival.
  ledger.ingest(envelope(device, 2));
  const late = ledger.ingest(skewed(device, 1));
  assert.equal(late.reason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  assert.equal(ledger.progress(device.id).through, 0);
  assert.deepEqual(ledger.progress(device.id).missing, [{ from: 1, to: 1 }]);

  credential(ledger, 'cal-1', device);
  const reviewed = reopen().reviewQuarantine({ attemptId: late.id, credentialId: 'cal-1' });
  assert.equal(reviewed.outcome, 'accepted');
  assert.equal(reviewed.review, true);
  assert.deepEqual(reviewed.released.map((entry) => entry.sequence), [1, 2]);
  assert.equal(ledger.progress(device.id).through, 2);

  const record = ledger.record(device.id, 1);
  // Original signed envelope and digest are untouched.
  assert.deepEqual(record.envelope, ledger.quarantine(late.id).envelope);
  assert.equal(record.digest, digest(record.envelope));
  assert.equal(record.envelope.body.capturedAt, NOW - 1000 + 1 - SKEW);
  // Explainable calibrated business time with credential provenance.
  assert.equal(record.businessFrom, NOW - 999);
  assert.equal(record.businessTo, NOW - 999);
  assert.equal(record.calibration.credentialId, 'cal-1');
  assert.equal(record.calibration.originalReason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  assert.equal(record.calibration.originalAttemptId, late.id);

  // The first rejection reason, first processing time and signature survive.
  const item = ledger.quarantine(late.id);
  assert.equal(item.firstReason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  assert.equal(item.firstAttemptId, late.id);
  assert.equal(item.firstReceivedAt, NOW);
  assert.equal(item.reviews.length, 1);
  assert.equal(item.reviews[0].outcome, 'accepted');
  const firstAttempt = ledger.attempts().find((entry) => entry.id === late.id);
  assert.equal(firstAttempt.id, late.id);
  assert.equal(firstAttempt.reason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  assert.equal(firstAttempt.receivedAt, NOW);

  // Repeating the same review is idempotent and does not duplicate records.
  const again = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-1' });
  assert.equal(again.id, reviewed.id);
  assert.equal(ledger.status().receiving.released, 2);

  // Delivery now carries original time, business time and calibration basis.
  const delivery = lease(ledger, 'client');
  const first = delivery.payload[0];
  assert.equal(first.sequence, 1);
  assert.equal(first.originalCapturedAt, NOW - 999 - SKEW);
  assert.equal(first.businessCapturedAt, NOW - 999);
  assert.equal(first.credentialId, 'cal-1');
  assert.equal(first.calibration.basisDigest, ledger.calibration('cal-1').basisDigest);
});

test('a business range crossing the key license window stays undetermined', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  // Key license ends right before the corrected time would land.
  const device = addDevice(ledger, 'east', 'sensor', {
    validFrom: NOW - 1000,
    validUntil: NOW + 1000,
  });
  const late = ledger.ingest(skewed(device, 1));
  assert.ok(
    ['CAPTURE_TIME_OUTSIDE_WINDOW', 'KEY_OUT_OF_PERIOD'].includes(late.reason),
    'expected a time-window rejection, got ' + late.reason,
  );

  // Wide correction: the proven business range crosses the key end boundary.
  ledger.registerCalibration({
    id: 'cal-wide',
    device: device.id,
    originalFrom: NOW - 15_000,
    originalTo: NOW - 11_000,
    businessFrom: NOW - 3000,
    businessTo: NOW + 3000,
    verifiedFrom: NOW - 2000,
    verifiedTo: NOW + 2000,
    operator: 'ops-maya',
    basis: 'drift bracket still crosses the key validity boundary',
  });
  const held = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-wide' });
  assert.equal(held.outcome, 'rejected');
  assert.equal(held.held, true);
  assert.equal(held.reason, 'CALIBRATION_CROSSES_KEY_WINDOW');
  assert.equal(ledger.progress(device.id).through, 0);
  assert.equal(ledger.quarantine(late.id).reviews[0].outcome, 'held');

  // Sharper evidence narrows the range fully inside the license; review proceeds.
  ledger.registerCalibration({
    id: 'cal-sharp',
    device: device.id,
    originalFrom: NOW - 14_500,
    originalTo: NOW - 11_500,
    businessFrom: NOW - 2000,
    businessTo: NOW + 800,
    verifiedFrom: NOW - 1000,
    verifiedTo: NOW,
    operator: 'ops-maya',
    basis: 'follow-up trace fixes the offset within the license window',
  });
  const released = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-sharp' });
  assert.equal(released.outcome, 'accepted');
  assert.equal(ledger.progress(device.id).through, 1);
  assert.equal(ledger.quarantine(late.id).reviews.length, 2);
});

test('calibration cannot override independent identity, key or metric ineligibility', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');

  // Metric policy failure on a correctly-timed envelope is quarantined too.
  const badMetric = envelope(device, 1, {
    capturedAt: NOW - 500,
    readings: [{ time: NOW - 500, metric: 'temperature', unit: 'celsius', value: 500 }],
  });
  const metricRejection = ledger.ingest(badMetric);
  assert.equal(metricRejection.reason, 'METRIC_OUTSIDE_POLICY');
  credential(ledger, 'cal-1', device);
  const stillRejected = ledger.reviewQuarantine({
    attemptId: metricRejection.id, credentialId: 'cal-1',
  });
  assert.equal(stillRejected.outcome, 'rejected');
  assert.equal(stillRejected.reason, 'METRIC_OUTSIDE_POLICY');
  assert.equal(stillRejected.held, undefined);
  assert.equal(ledger.progress(device.id).through, 0);

  // A revoked device cannot be rescued by a clock correction.
  const late = ledger.ingest(skewed(device, 2));
  ledger.revokeDevice({ id: device.id, reason: 'retired' });
  const revokedReview = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-1' });
  assert.equal(revokedReview.reason, 'DEVICE_REVOKED');
  assert.equal(ledger.progress(device.id).through, 0);
});

test('a calibration contradicting accepted neighbors is held until evidence narrows', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  ledger.ingest(envelope(device, 2, { capturedAt: NOW }));
  // Sequence 1's true business time cannot be later than sequence 2's time.
  const late = ledger.ingest(envelope(device, 1, {
    capturedAt: NOW - 12_000,
    readings: [{ time: NOW - 12_000, metric: 'temperature', unit: 'celsius', value: 50 }],
  }));
  assert.equal(late.reason, 'CAPTURE_TIME_OUTSIDE_WINDOW');
  ledger.registerCalibration({
    id: 'cal-wide',
    device: device.id,
    originalFrom: NOW - 13_000,
    originalTo: NOW - 11_000,
    businessFrom: NOW - 2000,
    businessTo: NOW + 2000,
    verifiedFrom: NOW - 1000,
    verifiedTo: NOW + 1000,
    operator: 'ops-maya',
    basis: 'offset bracket overlaps the already accepted neighbour',
  });
  const held = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-wide' });
  assert.equal(held.reason, 'CALIBRATION_ORDER_CONFLICT');
  assert.equal(held.held, true);
  assert.equal(ledger.progress(device.id).through, 0);

  ledger.registerCalibration({
    id: 'cal-sharp',
    device: device.id,
    originalFrom: NOW - 12_500,
    originalTo: NOW - 11_500,
    businessFrom: NOW - 2500,
    businessTo: NOW - 1500,
    verifiedFrom: NOW - 2000,
    verifiedTo: NOW - 1800,
    operator: 'ops-maya',
    basis: 'narrowed offset keeps sequence 1 before sequence 2',
  });
  const accepted = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-sharp' });
  assert.equal(accepted.outcome, 'accepted');
  assert.deepEqual(accepted.released.map((entry) => entry.sequence), [1, 2]);
});

test('follow-up evidence refines an already accepted record without rewriting delivery', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  const late = ledger.ingest(skewed(device, 1));
  ledger.registerCalibration({
    id: 'cal-wide',
    device: device.id,
    originalFrom: NOW - 14_000,
    originalTo: NOW - 11_000,
    businessFrom: NOW - 3000,
    businessTo: NOW + 3000,
    verifiedFrom: NOW - 2000,
    verifiedTo: NOW + 2000,
    operator: 'ops-maya',
    basis: 'initial drift bracket',
  });
  const accepted = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-wide' });
  assert.equal(accepted.businessFrom, NOW - 1999);
  assert.equal(accepted.businessTo, NOW + 1001);
  const record = ledger.record(device.id, 1);
  assert.equal(record.calibrationHistory.length, 1);

  ledger.registerCalibration({
    id: 'cal-sharp',
    device: device.id,
    originalFrom: NOW - 13_500,
    originalTo: NOW - 11_500,
    businessFrom: NOW - 1500,
    businessTo: NOW + 500,
    verifiedFrom: NOW - 1000,
    verifiedTo: NOW,
    operator: 'ops-maya',
    basis: 'follow-up measurement',
  });
  const refined = ledger.refineCalibratedRecord({ attemptId: late.id, credentialId: 'cal-sharp' });
  assert.equal(refined.review, 'refined');
  assert.equal(refined.previousBusinessFrom, NOW - 1999);
  const updated = ledger.record(device.id, 1);
  assert.equal(updated.businessFrom, NOW - 999);
  assert.equal(updated.businessTo, NOW - 999);
  assert.equal(updated.calibrationHistory.length, 2);
  // Earlier interpretation remains reproducible from the review trail.
  assert.equal(updated.calibrationHistory[0].businessTo, NOW + 1001);
  assert.equal(ledger.quarantine(late.id).reviews.at(-1).outcome, 'refined');
});

test('shift subscriptions distinguish eligible, undetermined and confirmed missing', (t) => {
  const { ledger, reopen } = environment(t);
  addSite(ledger, 'east', rules({ maxAgeMs: 10_000, maxFutureMs: 12_000 }));
  const alpha = addDevice(ledger, 'east', 'alpha');
  const beta = addDevice(ledger, 'east', 'beta');
  const shiftA = { label: 'shift-a', from: NOW, to: NOW + 5000 };
  const shiftB = { label: 'shift-b', from: NOW + 5000, to: NOW + 10_000 };
  ledger.registerSubscription({
    id: 'shift-a', label: 'Shift A', sites: ['east'], window: shiftA,
  });
  ledger.registerSubscription({
    id: 'shift-b', label: 'Shift B', sites: ['east'], window: shiftB,
  });

  // alpha seq 1 belongs to shift A but arrives with a skewed clock.
  const late = ledger.ingest(skewed(alpha, 1));
  assert.ok(
    ['CAPTURE_TIME_OUTSIDE_WINDOW', 'KEY_OUT_OF_PERIOD'].includes(late.reason),
    'expected a time-window rejection, got ' + late.reason,
  );
  // beta already delivers confirmed shift B data.
  ledger.ingest(envelope(beta, 1, {
    capturedAt: NOW + 6000,
    readings: [{ time: NOW + 6000, metric: 'temperature', unit: 'celsius', value: 40 }],
  }));
  ledger.ingest(envelope(alpha, 2, {
    capturedAt: NOW + 7000,
    readings: [{ time: NOW + 7000, metric: 'temperature', unit: 'celsius', value: 41 }],
  }));
  ledger.ingest(envelope(alpha, 3, {
    capturedAt: NOW + 8000,
    readings: [{ time: NOW + 8000, metric: 'temperature', unit: 'celsius', value: 42 }],
  }));

  // Before calibration, shift A sees an undetermined slot, not a confirmed miss.
  const open = reopen().windowStatus('shift-a');
  assert.equal(open.undetermined[0].reason, 'AWAITING_CALIBRATION');
  assert.equal(open.undetermined[0].attemptId, late.id);
  assert.deepEqual(open.eligible, []);

  // A wide credential leaves seq 1 crossing the shift boundary.
  ledger.registerCalibration({
    id: 'cal-wide',
    device: alpha.id,
    originalFrom: NOW - 14_000,
    originalTo: NOW - 11_000,
    businessFrom: NOW - 2000,
    businessTo: NOW + 8000,
    verifiedFrom: NOW - 1000,
    verifiedTo: NOW + 5000,
    operator: 'ops-maya',
    basis: 'bracket spans the shift boundary',
  });
  const crossing = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-wide' });
  assert.equal(crossing.outcome, 'accepted');
  const status = ledger.windowStatus('shift-a');
  assert.equal(status.undetermined[0].reason, 'WINDOW_CROSSED');
  assert.equal(status.undetermined[0].sequence, 1);

  // Shift B must not claim a record whose ownership is still open: it acts as a
  // barrier even though beta seq 1 is fully inside shift B.
  const blocked = lease(ledger, 'shift-b');
  assert.equal(blocked.barrier.reason, 'WINDOW_CROSSED');
  assert.deepEqual(blocked.items.map((item) => item.sequence), []);
  // Other already-clear data can still be read through the explicit status view.
  const bStatus = ledger.windowStatus('shift-b');
  assert.ok(bStatus.eligible.some((entry) => entry.device === 'beta' && entry.sequence === 1));

  // Sharper evidence places seq 1 entirely in shift A and clears the barrier.
  ledger.registerCalibration({
    id: 'cal-sharp',
    device: alpha.id,
    originalFrom: NOW - 14_500,
    originalTo: NOW - 11_500,
    businessFrom: NOW + 500,
    businessTo: NOW + 4000,
    verifiedFrom: NOW + 800,
    verifiedTo: NOW + 2000,
    operator: 'ops-maya',
    basis: 'fixed offset inside shift A',
  });
  ledger.refineCalibratedRecord({ attemptId: late.id, credentialId: 'cal-sharp' });

  // Shift A can now claim its own newly valid record.
  const aLease = lease(ledger, 'shift-a');
  assert.deepEqual(aLease.items.map((item) => item.sequence), [1]);
  const aPayload = aLease.payload[0];
  assert.equal(aPayload.originalCapturedAt, NOW - 999 - SKEW);
  assert.equal(aPayload.businessCapturedAt, null);
  assert.equal(aPayload.businessFrom, NOW + 2001);
  assert.equal(aPayload.businessTo, NOW + 2501);
  assert.equal(aPayload.precise, false);
  assert.equal(aPayload.credentialId, 'cal-sharp');
  ack(ledger, 'shift-a', aLease);

  // Shift B never received seq 1 and can now claim its own confirmed data; the
  // earlier confirmed history is not redelivered.
  const bLease = lease(ledger, 'shift-b');
  assert.ok(!bLease.items.some((item) => item.device === 'alpha' && item.sequence === 1));
  const sequences = bLease.items.map((item) => `${item.device}:${item.sequence}`);
  assert.deepEqual(sequences, ['beta:1', 'alpha:2', 'alpha:3']);
  const receipt = ack(ledger, 'shift-b', bLease);
  assert.deepEqual(ack(ledger, 'shift-b', bLease), receipt);
  assert.equal(lease(ledger, 'shift-b').status, 'empty');
});

test('window status reports confirmed missing segments separately from open slots', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east', rules({ maxFutureMs: 6000 }));
  const device = addDevice(ledger, 'east', 'sensor');
  ledger.registerSubscription({
    id: 'shift-a', label: 'Shift A', sites: ['east'],
    window: { label: 'shift-a', from: NOW, to: NOW + 5000 },
  });
  // Sequences 1 and 3 exist with a real hole at 2; an isolated seq 4 waits on
  // calibration and must not be mistaken for a confirmed miss.
  ledger.ingest(envelope(device, 1, {
    capturedAt: NOW + 1000,
    readings: [{ time: NOW + 1000, metric: 'temperature', unit: 'celsius', value: 50 }],
  }));
  ledger.ingest(envelope(device, 3, {
    capturedAt: NOW + 3000,
    readings: [{ time: NOW + 3000, metric: 'temperature', unit: 'celsius', value: 50 }],
  }));
  const isolated = ledger.ingest(skewed(device, 4));
  ledger.registerCalibration({
    id: 'cal-open',
    device: device.id,
    originalFrom: NOW - 14_000,
    originalTo: NOW - 11_000,
    businessFrom: NOW - 2000,
    businessTo: NOW + 3000,
    verifiedFrom: NOW - 1000,
    verifiedTo: NOW + 2000,
    operator: 'ops-maya',
    basis: 'open drift bracket awaiting review',
  });
  const status = ledger.windowStatus('shift-a');
  assert.deepEqual(status.missing, [{ device: device.id, from: 2, to: 2 }]);
  assert.deepEqual(status.undetermined.map((entry) => ({
    sequence: entry.sequence, reason: entry.reason,
  })), [
    { sequence: 3, reason: 'PENDING_RELEASE' },
    { sequence: 4, reason: 'AWAITING_REVIEW' },
  ]);
  const open = status.undetermined.find((entry) => entry.sequence === 4);
  assert.equal(open.attemptId, isolated.id);
  assert.ok(status.eligible.some((entry) => entry.sequence === 1));
});

test('plain subscriptions keep their original delivery behavior', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  subscribe(ledger, 'plain', ['east']);
  ledger.ingest(envelope(device, 1));
  ledger.ingest(envelope(device, 2));
  const delivery = lease(ledger, 'plain');
  assert.deepEqual(delivery.items.map((item) => item.sequence), [1, 2]);
  assert.equal(lease(ledger, 'plain').id, delivery.id);
  assert.throws(() => ledger.windowStatus('plain'), { code: 'INVALID_INPUT' });
  ack(ledger, 'plain', delivery);
  assert.equal(ledger.backlog('plain').total, 0);
});

test('a superseding credential chains history and stays inside prior evidence', (t) => {
  const { ledger } = environment(t);
  addSite(ledger, 'east');
  const device = addDevice(ledger, 'east', 'sensor');
  credential(ledger, 'cal-1', device);
  const replacement = ledger.registerCalibration({
    id: 'cal-2',
    device: device.id,
    originalFrom: NOW - 1000 - SKEW,
    originalTo: NOW - 900 - SKEW,
    businessFrom: NOW - 950,
    businessTo: NOW - 850,
    verifiedFrom: NOW - 920,
    verifiedTo: NOW - 880,
    operator: 'ops-noa',
    basis: 'independent work order covering a narrower window',
  });
  const superseded = ledger.supersedeCalibration({
    id: 'cal-1',
    replacementId: 'cal-2',
    operator: 'ops-noa',
    basis: 'older broad evidence retired in favor of narrower trace',
  });
  assert.equal(superseded.status, 'superseded');
  assert.equal(superseded.supersededBy, 'cal-2');
  assert.equal(ledger.calibration('cal-2').history.at(-1).action, 'supersedes');
  // A superseded credential can no longer drive a review.
  const late = ledger.ingest(skewed(device, 1));
  assert.throws(() => ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-1' }),
    { code: 'CALIBRATION_NOT_APPLICABLE' });
  const reviewed = ledger.reviewQuarantine({ attemptId: late.id, credentialId: 'cal-2' });
  assert.equal(reviewed.outcome, 'accepted');
  assert.equal(replacement.id, 'cal-2');
});
