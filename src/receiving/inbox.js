import { summarize, validateEnvelope } from '../protocol/envelope.js';
import { clone, identifier, integer, lookup, requireCondition } from '../protocol/validation.js';
import { reviewQuarantine, refineReviewed } from '../calibration/review.js';
import { businessRange, rangeContained, rangeIntersects } from '../calibration/business-time.js';

export class Inbox {
  constructor(state, registry) {
    this.state = state;
    this.registry = registry;
  }

  streamFor(device) {
    if (!Object.hasOwn(this.state.streams, device)) {
      this.state.streams[device] = {
        device,
        through: 0,
        lastCapturedAt: null,
        records: {},
        pending: 0,
      };
    }
    return this.state.streams[device];
  }

  recordAttempt(summary, decision, now) {
    const entry = {
      id: this.state.nextAttempt++,
      receivedAt: now,
      summary: clone(summary),
      ...clone(decision),
    };
    this.state.attempts.push(entry);
    return clone(entry);
  }

  rejected(summary, reason, now, evidence, envelope) {
    const result = { outcome: 'rejected', reason };
    if (evidence) {
      result.evidence = evidence;
      result.quarantined = true;
    }
    const attempt = this.recordAttempt(summary, result, now);
    if (envelope && evidence) {
      this.state.quarantine[attempt.id] = {
        attemptId: attempt.id,
        envelope: clone(envelope),
        evidence: clone(evidence),
        reason,
        firstReason: reason,
        firstAttemptId: attempt.id,
        firstReceivedAt: now,
        reviews: [],
      };
    }
    return attempt;
  }

  ingest(envelope, now) {
    validateEnvelope(envelope);
    const summary = summarize(envelope);
    const stream = this.state.streams[summary.device];
    const previous = stream && stream.records[summary.sequence];
    if (previous && previous.digest === summary.digest) {
      return this.recordAttempt(summary, {
        outcome: 'duplicate',
        recordId: previous.id,
        status: previous.status,
      }, now);
    }

    const auth = this.registry.inspect(envelope, now);
    if (!auth.allowed) {
      return this.rejected(summary, auth.reason, now, auth.evidence, envelope);
    }
    const current = this.streamFor(summary.device);
    if (previous) {
      return this.rejected(summary, 'SEQUENCE_CONFLICT', now, auth.evidence, envelope);
    }
    if (summary.sequence <= current.through) {
      return this.rejected(summary, 'SEQUENCE_ALREADY_CLOSED', now, auth.evidence, envelope);
    }
    const ahead = summary.sequence - current.through - 1;
    if (ahead > auth.rules.maxGap) {
      return this.rejected(summary, 'GAP_EXCEEDS_POLICY', now, auth.evidence, envelope);
    }
    if (ahead > 0 && current.pending >= auth.rules.maxPending) {
      return this.rejected(summary, 'PENDING_LIMIT_REACHED', now, auth.evidence, envelope);
    }

    // Compare against both accepted neighbors; arrival order must not change the capture chronology.
    const earlier = this.neighbor(current, summary.sequence, -1);
    const later = this.neighbor(current, summary.sequence, 1);
    if ((earlier && earlier.capturedAt > summary.capturedAt)
        || (later && later.capturedAt < summary.capturedAt)) {
      return this.rejected(summary, 'CAPTURE_ORDER_CONFLICT', now, auth.evidence, envelope);
    }
    const record = {
      ...summary,
      id: this.state.nextRecord++,
      receivedAt: now,
      envelope: clone(envelope),
      evidence: clone(auth.evidence),
      status: 'pending',
      releasedAt: null,
      releaseIndex: null,
    };
    current.records[record.sequence] = record;
    current.pending++;
    const released = this.releaseContiguous(current, now);
    return this.recordAttempt(summary, {
      outcome: 'accepted',
      recordId: record.id,
      status: record.status,
      evidence: record.evidence,
      released,
    }, now);
  }

  neighbor(stream, sequence, direction) {
    let result;
    for (const record of Object.values(stream.records)) {
      if (direction === -1 && record.sequence < sequence
          && (!result || record.sequence > result.sequence)) {
        result = record;
      }
      if (direction === 1 && record.sequence > sequence
          && (!result || record.sequence < result.sequence)) {
        result = record;
      }
    }
    return result;
  }

  releaseContiguous(stream, now) {
    const released = [];
    let next = stream.records[stream.through + 1];
    while (next && next.status === 'pending') {
      next.status = 'released';
      next.releasedAt = now;
      next.releaseIndex = this.state.nextRelease++;
      stream.through = next.sequence;
      stream.pending--;
      stream.lastCapturedAt = next.capturedAt;
      this.state.released.push({ device: stream.device, sequence: next.sequence });
      released.push({
        recordId: next.id,
        sequence: next.sequence,
        releaseIndex: next.releaseIndex,
      });
      next = stream.records[stream.through + 1];
    }
    return released;
  }

  progress(device) {
    identifier(device, 'device');
    this.registry.device(device);
    const stream = this.state.streams[device];
    if (!stream) {
      return { device, through: 0, pending: [], missing: [], lastCapturedAt: null };
    }
    const pending = Object.values(stream.records)
      .filter((record) => record.status === 'pending')
      .map((record) => record.sequence)
      .sort((a, b) => a - b);
    const missing = [];
    let cursor = stream.through + 1;
    for (const seq of pending) {
      if (cursor < seq) {
        missing.push({ from: cursor, to: seq - 1 });
      }
      cursor = seq + 1;
    }
    return { device, through: stream.through, pending, missing, lastCapturedAt: stream.lastCapturedAt };
  }

  record(device, sequence) {
    identifier(device, 'device');
    integer(sequence, 'sequence', 1);
    const stream = lookup(this.state.streams, device, 'device stream');
    return clone(lookup(stream.records, sequence, 'record'));
  }

  releasedAfter(index, sites, maximum) {
    integer(index, 'release index');
    integer(maximum, 'maximum', 1, 1000);
    const siteSet = new Set(sites);
    const result = [];
    for (let offset = index; offset < this.state.released.length; offset++) {
      const location = this.state.released[offset];
      const stream = this.state.streams[location.device];
      const record = stream.records[location.sequence];
      if (siteSet.has(record.site)) {
        result.push(clone(record));
      }
      if (result.length === maximum) {
        break;
      }
    }
    return result;
  }

  attempts(query = {}) {
    if (query.device !== undefined) {
      identifier(query.device, 'device');
    }
    if (query.outcome !== undefined) {
      requireCondition(['accepted', 'rejected', 'duplicate'].includes(query.outcome),
        'INVALID_INPUT', 'invalid outcome filter');
    }
    const after = query.after ?? 0;
    const limit = query.limit ?? 100;
    integer(after, 'after');
    integer(limit, 'limit', 1, 1000);
    return this.state.attempts
      .filter((item) => item.id > after && (query.device === undefined || item.summary.device === query.device)
        && (query.outcome === undefined || item.outcome === query.outcome))
      .slice(0, limit)
      .map(clone);
  }

  quarantine(id) {
    integer(id, 'attempt id', 1);
    return clone(lookup(this.state.quarantine, id, 'quarantined envelope'));
  }

  reviewQuarantine(input, now) {
    return reviewQuarantine(this, input, now);
  }

  refineCalibration(input, now) {
    return refineReviewed(this, input, now);
  }

  streamRecords(deviceId) {
    const stream = this.state.streams[deviceId];
    return stream ? Object.values(stream.records).sort((a, b) => a.sequence - b.sequence) : [];
  }

  // Classify telemetry against one explicit business collection window. A record
  // is eligible only when its entire proven business range is inside the window.
  // A range crossing a boundary is undetermined, never silently assigned, and it
  // acts as a barrier so a shift cannot claim a record whose ownership is open.
  windowStatus(subscription, authority) {
    const window = subscription.window;
    requireCondition(window, 'INVALID_INPUT', 'subscription has no registered collection window');
    const scopedDevices = Object.values(this.state.devices)
      .filter((device) => subscription.sites.includes(device.site))
      .map((device) => device.id)
      .sort();
    const eligible = [];
    const undetermined = [];
    const missing = [];
    for (const deviceId of scopedDevices) {
      const positions = [];
      // Every sequence the ledger has evidence for, regardless of whether it
      // intersects this window. Gaps between known sequences are what a shift
      // can call confirmed missing rather than merely undetermined.
      const known = new Set(this.streamRecords(deviceId).map((record) => record.sequence));
      for (const item of Object.values(this.state.quarantine)) {
        if (item.envelope.body.device === deviceId) {
          known.add(item.envelope.body.sequence);
        }
      }
      for (const record of this.streamRecords(deviceId)) {
        const [businessFrom, businessTo] = businessRange(record);
        if (!rangeIntersects(businessFrom, businessTo, window.from, window.to)) {
          continue;
        }
        positions.push(record.sequence);
        const view = {
          device: deviceId,
          sequence: record.sequence,
          recordId: record.id,
          status: record.status,
          releaseIndex: record.releaseIndex,
          originalCapturedAt: record.capturedAt,
          businessFrom,
          businessTo,
          credentialId: record.calibration?.credentialId ?? null,
        };
        if (rangeContained(businessFrom, businessTo, window.from, window.to)
            && record.status === 'released') {
          eligible.push(view);
        } else if (rangeContained(businessFrom, businessTo, window.from, window.to)) {
          undetermined.push({ ...view, reason: 'PENDING_RELEASE' });
        } else {
          undetermined.push({ ...view, reason: 'WINDOW_CROSSED' });
        }
      }
      for (const item of Object.values(this.state.quarantine)) {
        const summaryDevice = item.envelope.body.device;
        if (summaryDevice !== deviceId
            || item.reviews.some((review) => review.outcome === 'accepted')) {
          continue;
        }
        const originalCapturedAt = item.envelope.body.capturedAt;
        const matches = authority.applicable(deviceId, originalCapturedAt);
        const mapped = matches.flatMap((credential) => {
          const lower = originalCapturedAt + credential.businessFrom - credential.originalFrom;
          const upper = originalCapturedAt + credential.businessTo - credential.originalTo;
          return {
            credential,
            businessFrom: Math.min(lower, upper),
            businessTo: Math.max(lower, upper),
          };
        }).filter((candidate) => rangeIntersects(
          candidate.businessFrom, candidate.businessTo, window.from, window.to,
        ));
        // An open, authenticated original is never reported as a confirmed miss.
        // With no usable credential it is awaiting calibration; with one it is
        // awaiting the review decision, including any boundary it crosses.
        positions.push(item.envelope.body.sequence);
        if (mapped.length > 0) {
          undetermined.push({
            device: deviceId,
            sequence: item.envelope.body.sequence,
            attemptId: item.attemptId,
            reason: 'AWAITING_REVIEW',
            originalCapturedAt,
            businessFrom: Math.min(...mapped.map((candidate) => candidate.businessFrom)),
            businessTo: Math.max(...mapped.map((candidate) => candidate.businessTo)),
            credentialId: mapped.length === 1 ? mapped[0].credential.id : null,
          });
        } else {
          undetermined.push({
            device: deviceId,
            sequence: item.envelope.body.sequence,
            attemptId: item.attemptId,
            reason: 'AWAITING_CALIBRATION',
            originalCapturedAt,
            businessFrom: null,
            businessTo: null,
            credentialId: null,
          });
        }
      }
      if (positions.length > 0) {
        const knownOrdered = [...known].sort((a, b) => a - b);
        const lowest = knownOrdered[0];
        const highest = knownOrdered[knownOrdered.length - 1];
        // Every gap across the known sequence span that has no accepted record
        // and no open quarantine item is a confirmed missing range; open slots
        // are reported separately as undetermined.
        let runFrom = null;
        const closeRun = (to) => {
          if (runFrom !== null) {
            missing.push({ device: deviceId, from: runFrom, to });
            runFrom = null;
          }
        };
        for (let sequence = lowest; sequence <= highest; sequence++) {
          if (known.has(sequence)) {
            closeRun(sequence - 1);
          } else if (runFrom === null) {
            runFrom = sequence;
          }
        }
        closeRun(highest);
      }
    }
    return {
      subscription: subscription.id,
      window: clone(window),
      cursor: subscription.cursor,
      eligible: eligible.sort((a, b) => a.releaseIndex - b.releaseIndex),
      undetermined: undetermined.sort((a, b) => a.device.localeCompare(b.device) || a.sequence - b.sequence),
      missing,
    };
  }

  // A pending (not yet contiguous) record whose proven business range crosses a
  // window boundary. Such a record cannot be delivered, and its unresolved
  // ownership prevents the window from claiming the records behind it.
  pendingWindowBarrier(sites, window) {
    const siteSet = new Set(sites);
    const barriers = [];
    for (const stream of Object.values(this.state.streams)) {
      const device = this.state.devices[stream.device];
      if (!siteSet.has(device.site)) {
        continue;
      }
      for (const record of Object.values(stream.records)) {
        if (record.status !== 'pending') {
          continue;
        }
        const [businessFrom, businessTo] = businessRange(record);
        if (rangeIntersects(businessFrom, businessTo, window.from, window.to)
            && !rangeContained(businessFrom, businessTo, window.from, window.to)) {
          barriers.push({
            device: record.device,
            sequence: record.sequence,
            recordId: record.id,
            releaseIndex: null,
            businessFrom,
            businessTo,
            reason: 'WINDOW_CROSSED',
          });
        }
      }
    }
    barriers.sort((a, b) => a.device.localeCompare(b.device) || a.sequence - b.sequence);
    return barriers[0] ?? null;
  }

  // Released records inside the window. A single crossing record anywhere in
  // the window blocks the whole lease: while its shift ownership is unresolved
  // the window is not safe to consume, even for records released before it.
  releasedInWindow(cursor, sites, window, maximum) {
    integer(cursor, 'release index');
    integer(maximum, 'maximum', 1, 1000);
    const siteSet = new Set(sites);
    const contained = [];
    const crossings = [];
    for (let offset = cursor; offset < this.state.released.length; offset++) {
      const location = this.state.released[offset];
      const stream = this.state.streams[location.device];
      const record = stream.records[location.sequence];
      if (!siteSet.has(record.site)) {
        continue;
      }
      const [businessFrom, businessTo] = businessRange(record);
      if (!rangeIntersects(businessFrom, businessTo, window.from, window.to)) {
        continue;
      }
      if (rangeContained(businessFrom, businessTo, window.from, window.to)) {
        contained.push(record);
      } else {
        crossings.push(record);
      }
    }
    let barrier = null;
    if (crossings.length > 0) {
      const crossing = crossings.sort((a, b) => a.releaseIndex - b.releaseIndex)[0];
      const [businessFrom, businessTo] = businessRange(crossing);
      barrier = {
        device: crossing.device,
        sequence: crossing.sequence,
        recordId: crossing.id,
        releaseIndex: crossing.releaseIndex,
        businessFrom,
        businessTo,
        reason: 'WINDOW_CROSSED',
      };
      return { records: [], barrier };
    }
    return {
      records: contained.slice(0, maximum).map(clone),
      barrier,
    };
  }

  status() {
    const counter = { accepted: 0, rejected: 0, duplicate: 0 };
    const reasons = {};
    for (const attempt of this.state.attempts) {
      counter[attempt.outcome]++;
      if (attempt.reason) {
        reasons[attempt.reason] = (reasons[attempt.reason] ?? 0) + 1;
      }
    }
    const streams = Object.keys(this.state.streams).sort().map((device) => this.progress(device));
    return {
      attempts: counter,
      rejectionReasons: reasons,
      quarantined: Object.keys(this.state.quarantine).length,
      released: this.state.released.length,
      streams,
    };
  }
}
