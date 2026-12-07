// Business acquisition time helpers.
//
// Ordinary records use the signed capturedAt as their business time. A record
// admitted through a calibration credential keeps that signed original time and
// adds an evidence-bounded business range instead. The range is never collapsed
// to a guessed instant: when the field evidence only proves an interval, both
// bounds are retained and consumers decide what that uncertainty means.

export function businessRange(record) {
  if (record.businessFrom !== undefined && record.businessTo !== undefined) {
    return [record.businessFrom, record.businessTo];
  }
  return [record.capturedAt, record.capturedAt];
}

export function businessTimeView(record) {
  const [businessFrom, businessTo] = businessRange(record);
  return {
    businessFrom,
    businessTo,
    businessCapturedAt: businessFrom === businessTo ? businessFrom : null,
    precise: businessFrom === businessTo,
  };
}

// A range is fully contained in [from, to).
export function rangeContained(businessFrom, businessTo, from, to) {
  return businessFrom >= from && businessTo <= to;
}

// Two closed ranges share at least one instant.
export function rangeIntersects(businessFrom, businessTo, from, to) {
  return businessFrom < to && businessTo > from;
}

// The earlier range must finish no later than the later range begins, so the
// accepted stream stays chronological even when both sides carry uncertainty.
export function rangesOrdered(earlierFrom, earlierTo, laterFrom, laterTo) {
  return earlierTo <= laterFrom && earlierFrom <= laterTo;
}
