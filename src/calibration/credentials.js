import {
  fields, identifier, integer, timestamp, text, lookup, clone, requireCondition,
} from '../protocol/validation.js';
import { digest } from '../protocol/canonical.js';

function interval(from, to, name) {
  timestamp(from, name + ' lower bound');
  timestamp(to, name + ' upper bound');
  requireCondition(from <= to,
    'INVALID_INPUT', name + ' lower bound must not exceed upper bound');
  return [from, to];
}

export class CalibrationAuthority {
  constructor(state, registry) {
    this.state = state;
    this.registry = registry;
  }

  // A credential only ever describes one device. Its four time bounds are kept
  // explicit so neither registration nor review can select a convenient instant
  // that the field evidence does not support.
  register(input, now) {
    fields(input, [
      'id', 'device', 'originalFrom', 'originalTo', 'businessFrom', 'businessTo',
      'verifiedFrom', 'verifiedTo', 'operator', 'basis',
    ], ['note'], 'calibration credential');
    const id = identifier(input.id, 'id');
    const device = this.registry.device(identifier(input.device, 'device'));
    requireCondition(!Object.hasOwn(this.state.calibrations, id),
      'CONFLICT', 'calibration credential already exists');
    const original = interval(input.originalFrom, input.originalTo, 'original time interval');
    const business = interval(input.businessFrom, input.businessTo, 'business time interval');
    const verified = interval(input.verifiedFrom, input.verifiedTo, 'verified time interval');
    text(input.operator, 'operator');
    text(input.basis, 'basis', 4096);
    if (input.note !== undefined) {
      text(input.note, 'note', 1024);
    }
    // The independently verifiable clock interval can only confirm what the
    // claimed business interval already asserts: evidence cannot verify more
    // than the credential claims.
    requireCondition(verified[0] >= business[0] && verified[1] <= business[1],
      'INVALID_INPUT', 'verified interval must stay inside the business time interval');
    const credential = {
      id,
      device: device.id,
      site: device.site,
      originalFrom: original[0],
      originalTo: original[1],
      businessFrom: business[0],
      businessTo: business[1],
      verifiedFrom: verified[0],
      verifiedTo: verified[1],
      basis: input.basis,
      note: input.note ?? null,
      operator: input.operator,
      basisDigest: digest({ basis: input.basis, note: input.note ?? null }),
      revision: 1,
      status: 'active',
      registeredAt: now,
      changedAt: now,
      supersededBy: null,
      supersededAt: null,
      history: [{
        revision: 1,
        at: now,
        operator: input.operator,
        action: 'registered',
        basis: input.basis,
        note: input.note ?? null,
      }],
    };
    this.state.calibrations[id] = credential;
    return clone(credential);
  }

  // Later evidence can only narrow what the earlier evidence already proved.
  // Every bound must stay inside the previous intervals, and at least one bound
  // must actually move, so a refinement can never broaden acceptance or quietly
  // rewrite the time facts delivered under the older credential.
  refine(input, now) {
    fields(input, [
      'id', 'expectedRevision', 'originalFrom', 'originalTo', 'businessFrom', 'businessTo',
      'verifiedFrom', 'verifiedTo', 'operator', 'basis',
    ], ['note', 'device'], 'calibration refinement');
    const credential = lookup(this.state.calibrations, identifier(input.id, 'id'),
      'calibration credential');
    if (input.device !== undefined) {
      requireCondition(identifier(input.device, 'device') === credential.device,
        'CALIBRATION_NOT_APPLICABLE', 'refinement targets a different device');
    }
    integer(input.expectedRevision, 'expectedRevision', 1);
    requireCondition(credential.status === 'active' && credential.revision === input.expectedRevision,
      'CONFLICT', 'calibration credential revision changed or it is no longer active');
    const original = interval(input.originalFrom, input.originalTo, 'original time interval');
    const business = interval(input.businessFrom, input.businessTo, 'business time interval');
    const verified = interval(input.verifiedFrom, input.verifiedTo, 'verified time interval');
    text(input.operator, 'operator');
    text(input.basis, 'basis', 4096);
    if (input.note !== undefined) {
      text(input.note, 'note', 1024);
    }
    const within = (next, previous) => next[0] >= previous[0] && next[1] <= previous[1];
    requireCondition(
      within(original, [credential.originalFrom, credential.originalTo])
        && within(business, [credential.businessFrom, credential.businessTo])
        && within(verified, [credential.verifiedFrom, credential.verifiedTo]),
      'CONFLICT', 'refinement must narrow every interval of the current credential',
    );
    const tightened = [
      original[0] !== credential.originalFrom, original[1] !== credential.originalTo,
      business[0] !== credential.businessFrom, business[1] !== credential.businessTo,
      verified[0] !== credential.verifiedFrom, verified[1] !== credential.verifiedTo,
    ].some(Boolean);
    requireCondition(tightened, 'CONFLICT', 'refinement does not narrow any interval');
    requireCondition(verified[0] >= business[0] && verified[1] <= business[1],
      'INVALID_INPUT', 'verified interval must stay inside the business time interval');
    credential.originalFrom = original[0];
    credential.originalTo = original[1];
    credential.businessFrom = business[0];
    credential.businessTo = business[1];
    credential.verifiedFrom = verified[0];
    credential.verifiedTo = verified[1];
    credential.basis = input.basis;
    credential.note = input.note ?? null;
    credential.basisDigest = digest({ basis: input.basis, note: input.note ?? null });
    credential.operator = input.operator;
    credential.revision++;
    credential.changedAt = now;
    credential.history.push({
      revision: credential.revision,
      at: now,
      operator: input.operator,
      action: 'refined',
      basis: input.basis,
      note: input.note ?? null,
    });
    return clone(credential);
  }

  // A later, independent credential that only covers part of an earlier one must
  // explicitly supersede it. Refinement keeps one identity; supersession chains
  // credentials so the handling history of the older evidence stays readable.
  supersede(input, now) {
    fields(input, ['id', 'replacementId', 'operator', 'basis'], [], 'calibration supersession');
    const credential = lookup(this.state.calibrations, identifier(input.id, 'id'),
      'calibration credential');
    const replacement = lookup(this.state.calibrations,
      identifier(input.replacementId, 'replacementId'), 'calibration credential');
    text(input.operator, 'operator');
    text(input.basis, 'basis', 4096);
    requireCondition(credential.id !== replacement.id, 'INVALID_INPUT',
      'a credential cannot supersede itself');
    requireCondition(credential.status === 'active' && replacement.status === 'active',
      'CONFLICT', 'only active credentials can be chained');
    requireCondition(replacement.device === credential.device, 'CONFLICT',
      'a superseding credential must target the same device');
    const within = (a, b) => a[0] >= b[0] && a[1] <= b[1];
    requireCondition(
      within([replacement.originalFrom, replacement.originalTo],
        [credential.originalFrom, credential.originalTo])
        && within([replacement.businessFrom, replacement.businessTo],
          [credential.businessFrom, credential.businessTo])
        && within([replacement.verifiedFrom, replacement.verifiedTo],
          [credential.verifiedFrom, credential.verifiedTo]),
      'CONFLICT', 'the replacement credential must stay inside the superseded intervals',
    );
    credential.status = 'superseded';
    credential.supersededBy = replacement.id;
    credential.supersededAt = now;
    credential.changedAt = now;
    credential.history.push({
      revision: credential.revision,
      at: now,
      operator: input.operator,
      action: 'superseded',
      basis: input.basis,
      replacement: replacement.id,
    });
    replacement.history.push({
      revision: replacement.revision,
      at: now,
      operator: input.operator,
      action: 'supersedes',
      basis: input.basis,
      replaced: credential.id,
    });
    return clone(credential);
  }

  // Active credentials whose original device-clock interval contains the
  // envelope's signed capture time. A credential for another device or another
  // time range never participates in a review decision.
  applicable(deviceId, originalCapturedAt) {
    return Object.values(this.state.calibrations)
      .filter((credential) => credential.status === 'active'
        && credential.device === deviceId
        && originalCapturedAt >= credential.originalFrom
        && originalCapturedAt <= credential.originalTo)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  select(deviceId, originalCapturedAt, credentialId) {
    if (credentialId !== undefined) {
      identifier(credentialId, 'credentialId');
      const credential = lookup(this.state.calibrations, credentialId, 'calibration credential');
      requireCondition(credential.device === deviceId, 'CALIBRATION_NOT_APPLICABLE',
        'credential is registered for another device', { credential: credentialId, device: deviceId });
      requireCondition(credential.status === 'active', 'CALIBRATION_NOT_APPLICABLE',
        'credential is no longer active');
      requireCondition(
        originalCapturedAt >= credential.originalFrom
          && originalCapturedAt <= credential.originalTo,
        'CALIBRATION_OUTSIDE_ORIGINAL_RANGE',
        'signed capture time is outside the credential original time range',
      );
      return credential;
    }
    const matches = this.applicable(deviceId, originalCapturedAt);
    requireCondition(matches.length > 0, 'CALIBRATION_NOT_APPLICABLE',
      'no active calibration credential covers this device and original time');
    requireCondition(matches.length === 1, 'CALIBRATION_AMBIGUOUS',
      'multiple credentials cover this original time; select one explicitly',
      { credentials: matches.map((credential) => credential.id) });
    return matches[0];
  }

  get(id) {
    return clone(lookup(this.state.calibrations, identifier(id, 'id'),
      'calibration credential'));
  }

  list(device) {
    if (device !== undefined) {
      this.registry.device(identifier(device, 'device'));
    }
    return Object.values(this.state.calibrations)
      .filter((credential) => device === undefined || credential.device === device)
      .map(clone)
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}
