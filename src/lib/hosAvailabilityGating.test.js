// ============================================================================
// LogbookAI — HOS AVAILABILITY GATING: ZERO RECORDS IS UNDETERMINED
// ----------------------------------------------------------------------------
// A driver with ZERO recorded duty-status events must never be told they can
// drive. The empty timeline used to fall through the trailing-gap path, which
// anchored "verified through" at the start of the local day and then reported
// a full 11-hour / 14-hour / 70-hour balance as if a 10-hour reset had already
// happened.
//
// Nothing here invents Off Duty time, a 10-hour reset, or a fresh window:
// zero records produces UNAVAILABLE values on every surface that reads
// computeHOS / whatCanIDo, while a driver WITH complete verified history still
// gets real numbers. Live Tracking (an ongoing status) and Manual Mode (a
// closed tail) keep their existing, separately-tested behaviour.
// ============================================================================
import { describe, it, expect } from 'vitest';
import { computeHOS, computeCycle, runComplianceCheck, hasSufficientCycleHistory } from './hosEngine';
import { whatCanIDo } from './logAssistant';

const TZ = 'UTC';
const NOW = new Date('2026-08-24T12:00:00Z');

const ev = (start, end, duty_status, extra = {}) => ({
  start_timestamp: start,
  end_timestamp: end,
  duty_status,
  is_current_version: true,
  ...extra,
});

describe('zero recorded duty-status events → undetermined, never available', () => {
  it('computeHOS reports no calculable clocks and no invented reset or window', () => {
    const hos = computeHOS([], '70_8', TZ, NOW, { historyComplete: false });
    expect(hos.calculable).toBe(false);
    expect(hos.currentStatus).toBe(null);
    expect(hos.availability.status).toBe('unverified');
    expect(hos.availability.lastVerifiedAt).toBe(null);
    expect(hos.driving.applicable).toBe(false);
    expect(hos.window14.applicable).toBe(false);
    expect(hos.governing.type).toBe('none');
    expect(hos.cycle.cycleUsedHours).toBe(0);
    expect(hos.cycle.cycleRemainingHours).toBe(0);
  });

  it('whatCanIDo answers "unavailable" with null availability, not permission to drive', () => {
    const info = whatCanIDo([], '70_8', TZ, NOW, false);
    expect(info.unavailable).toBe(true);
    expect(info.canDrive).toBe(null);
    expect(info.driveRemainingMs).toBe(null);
    expect(info.windowRemainingMs).toBe(null);
    expect(info.cycleRemainingHours).toBe(null);
    expect(info.driveBlockers).toEqual([]);
  });

  it('the Today screen path (allowPartial) cannot resurrect an empty timeline', () => {
    const hos = computeHOS([], '70_8', TZ, NOW, { historyComplete: false, allowPartial: true });
    expect(hos.calculable).toBe(false);
    expect(hos.availability.status).toBe('unverified');
    expect(hos.driving.applicable).toBe(false);
  });

  it('declared prior cycle history does not manufacture a current duty period', () => {
    // entered_prior_history declares the CYCLE balance only. It says nothing
    // about a current 11/14-hour period, which still needs a recorded anchor.
    const hos = computeHOS([], '70_8', TZ, NOW, { historyComplete: true });
    expect(hos.calculable).toBe(false);
    expect(hos.driving.applicable).toBe(false);
    expect(hos.window14.applicable).toBe(false);
    // ...but the driver is not additionally mislabelled as missing history.
    expect(hos.historyComplete).toBe(true);
    expect(whatCanIDo([], '70_8', TZ, NOW, true).unavailable).toBe(true);
  });

  it('compliance raises no HOS violation on an empty timeline', () => {
    const issues = runComplianceCheck([], '70_8', TZ, NOW, {
      historyComplete: hasSufficientCycleHistory([], '70_8', false, TZ, NOW),
    });
    expect(issues.hos.some((i) => /11-hour|14-hour|cycle/i.test(i.rule))).toBe(false);
    expect(issues.missingInfo.some((i) => i.message.includes('Cycle calculation incomplete'))).toBe(true);
  });
});

describe('a driver WITH complete verified history still gets real numbers', () => {
  it('anchors on the completed rest and reports real clock values', () => {
    // 10h off duty completed at 06:00, driving since (Live Tracking).
    const events = [
      ev('2026-08-23T20:00:00Z', '2026-08-24T06:00:00Z', 'OFF_DUTY'),
      ev('2026-08-24T06:00:00Z', null, 'DRIVING', { is_ongoing: true }),
    ];
    const hos = computeHOS(events, '70_8', TZ, NOW, { historyComplete: true });
    expect(hos.calculable).toBe(true);
    expect(hos.availability.status).toBe('verified');
    expect(hos.driving.applicable).toBe(true);
    expect(hos.driving.drivingRemainingMs).toBe(5 * 3600000); // 6h driven of 11
    expect(hos.window14.applicable).toBe(true);
    expect(hos.window14.remainingMs).toBe(8 * 3600000); // 14h window from 06:00, 6h elapsed
    expect(whatCanIDo(events, '70_8', TZ, NOW, true).canDrive).toBe(true);
  });
});

describe('incomplete cycle history keeps shift clocks calculable and the cycle unverified', () => {
  it('shows 11/14 but no cycle number', () => {
    const events = [ev('2026-08-24T00:00:00Z', null, 'OFF_DUTY', { is_ongoing: true })];
    const historyComplete = hasSufficientCycleHistory(events, '70_8', false, TZ, NOW);
    expect(historyComplete).toBe(false);

    const hos = computeHOS(events, '70_8', TZ, NOW, { historyComplete });
    expect(hos.calculable).toBe(true);
    expect(hos.driving.applicable).toBe(true);
    expect(hos.driving.drivingRemainingMs).toBe(11 * 3600000);
    expect(hos.window14.remainingMs).toBe(14 * 3600000);

    const info = whatCanIDo(events, '70_8', TZ, NOW, false);
    expect(info.unavailable).toBe(false);
    expect(info.cycleUnverified).toBe(true);
    expect(info.cycleRemainingHours).toBe(null);
  });
});

describe('a verified 34-hour restart restarts the cycle accumulation', () => {
  it('excludes pre-restart days from the 70-hour total', () => {
    const events = [
      ev('2026-08-10T08:00:00Z', '2026-08-10T16:00:00Z', 'ON_DUTY'),
      ev('2026-08-11T08:00:00Z', '2026-08-11T16:00:00Z', 'ON_DUTY'),
      ev('2026-08-12T08:00:00Z', '2026-08-12T16:00:00Z', 'ON_DUTY'),
      ev('2026-08-12T16:00:00Z', '2026-08-14T02:00:00Z', 'OFF_DUTY'), // 34h restart
      ev('2026-08-14T08:00:00Z', '2026-08-14T12:00:00Z', 'ON_DUTY'),
    ];
    const now = new Date('2026-08-14T12:00:00Z');
    const cycle = computeCycle(events, '70_8', TZ, now);
    expect(cycle.cycleUsedHours).toBeCloseTo(4, 5); // only post-restart work
    expect(cycle.cycleRemainingHours).toBeCloseTo(66, 5);
    expect(hasSufficientCycleHistory(events, '70_8', false, TZ, now)).toBe(true);
  });
});

describe('standard 60-hour/7-day and 70-hour/8-day cycles', () => {
  const week = ['2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23']
    .map((d) => ev(`${d}T08:00:00Z`, `${d}T16:00:00Z`, 'ON_DUTY'));
  const now = new Date('2026-08-23T16:00:00Z');

  it('60-hour/7-day counts seven days and leaves 4 hours', () => {
    const c = computeCycle(week, '60_7', TZ, now);
    expect(c.dailyTotals).toHaveLength(7);
    expect(c.cycleUsedHours).toBeCloseTo(56, 5);
    expect(c.cycleRemainingHours).toBeCloseTo(4, 5);
  });

  it('70-hour/8-day counts eight days (the extra day is empty) and leaves 14 hours', () => {
    const c = computeCycle(week, '70_8', TZ, now);
    expect(c.dailyTotals).toHaveLength(8);
    expect(c.cycleUsedHours).toBeCloseTo(56, 5);
    expect(c.cycleRemainingHours).toBeCloseTo(14, 5);
  });
});

describe('Live Tracking is unaffected: an open status is verified, not undetermined', () => {
  it('an ongoing status through now reports verified availability', () => {
    const events = [
      ev('2026-08-24T00:00:00Z', '2026-08-24T06:00:00Z', 'OFF_DUTY'),
      ev('2026-08-24T06:00:00Z', null, 'DRIVING', { is_ongoing: true }),
    ];
    const hos = computeHOS(events, '70_8', TZ, NOW, { historyComplete: true });
    expect(hos.calculable).toBe(true);
    expect(hos.availability.status).toBe('verified');
    expect(hos.currentStatus.duty_status).toBe('DRIVING');
  });
});