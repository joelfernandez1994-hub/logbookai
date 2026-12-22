// ============================================================================
// LogbookAI — 60/70-HOUR CYCLE & RECAP REGRESSION TESTS
// ----------------------------------------------------------------------------
// Guards the three defects behind the driver-reported "70-hour recap missing /
// sometimes incorrect":
//   1. the cycle window walked days with midnight ± 24h, which duplicates,
//      drops or shifts a day across a DST transition;
//   2. a VERIFIED qualifying 34-hour restart never restarted the accumulation,
//      so pre-restart days kept charging the driver;
//   3. cycle sufficiency was judged with the same 24-hour arithmetic, so a
//      driver who HAD restarted still read as "unverified".
// Every expectation is an independently checkable number (used / remaining /
// back tomorrow / per-day totals), never a snapshot of current output.
// ============================================================================
import { describe, it, expect } from 'vitest';
import { computeCycle, hasSufficientCycleHistory } from './hosEngine';

const ev = (start, end, duty_status) => ({
  start_timestamp: start,
  end_timestamp: end,
  duty_status,
  is_current_version: true,
});

// N consecutive local days of the same On-Duty block, built from explicit UTC
// instants so the test never depends on the machine's timezone.
function workDays(startDateKey, count, startUtcHour, hours) {
  const out = [];
  const [y, m, d] = startDateKey.split('-').map(Number);
  for (let i = 0; i < count; i++) {
    const day = new Date(Date.UTC(y, m - 1, d + i));
    const key = day.toISOString().slice(0, 10);
    const startMs = Date.parse(`${key}T00:00:00Z`) + startUtcHour * 3600000;
    out.push(ev(new Date(startMs).toISOString(), new Date(startMs + hours * 3600000).toISOString(), 'ON_DUTY'));
  }
  return out;
}

describe('70-hour / 8-day recap', () => {
  it('totals eight days, reports used/remaining/back-tomorrow, and marks today', () => {
    // Aug 17-23 worked 08:00-16:00Z (8h each); Aug 24 worked 08:00 -> now 12:00 (4h).
    const events = workDays('2026-08-17', 8, 8, 8);
    const cycle = computeCycle(events, '70_8', 'UTC', new Date('2026-08-24T12:00:00Z'));

    expect(cycle.cycleDays).toBe(8);
    expect(cycle.dailyTotals).toHaveLength(8);
    expect(cycle.dailyTotals.map((d) => d.date)).toEqual([
      '2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20',
      '2026-08-21', '2026-08-22', '2026-08-23', '2026-08-24',
    ]);
    expect(cycle.dailyTotals[7].isToday).toBe(true);
    expect(cycle.dailyTotals[7].onDutyHours).toBeCloseTo(4, 5);

    // 7 full days (56h) + today's 4h = 60h used of 70h.
    expect(cycle.cycleUsedHours).toBeCloseTo(60, 5);
    expect(cycle.cycleRemainingHours).toBeCloseTo(10, 5);
    // Tomorrow the oldest 8h day rolls off: 70 - (60 - 8) = 18h.
    expect(cycle.returningTomorrowHours).toBeCloseTo(18, 5);
    expect(cycle.restartApplied).toBe(false);
  });

  it('counts Driving and On Duty Not Driving, and excludes Off Duty and Sleeper', () => {
    const events = [
      ev('2026-08-24T00:00:00Z', '2026-08-24T04:00:00Z', 'DRIVING'),      // 4h
      ev('2026-08-24T04:00:00Z', '2026-08-24T06:00:00Z', 'ON_DUTY'),       // 2h
      ev('2026-08-24T06:00:00Z', '2026-08-24T10:00:00Z', 'OFF_DUTY'),      // 0h
      ev('2026-08-24T10:00:00Z', '2026-08-24T12:00:00Z', 'SLEEPER_BERTH'), // 0h
    ];
    const cycle = computeCycle(events, '70_8', 'UTC', new Date('2026-08-24T12:00:00Z'));
    expect(cycle.cycleUsedHours).toBeCloseTo(6, 5);
    expect(cycle.cycleRemainingHours).toBeCloseTo(64, 5);
  });
});

describe('60-hour / 7-day recap', () => {
  it('uses a seven-day window and the 60-hour limit', () => {
    const events = workDays('2026-08-18', 7, 8, 8);
    const cycle = computeCycle(events, '60_7', 'UTC', new Date('2026-08-24T12:00:00Z'));

    expect(cycle.cycleDays).toBe(7);
    expect(cycle.cycleLimit).toBe(60);
    expect(cycle.dailyTotals).toHaveLength(7);
    expect(cycle.dailyTotals[0].date).toBe('2026-08-18');
    // 6 full days (48h) + today's 4h = 52h used of 60h.
    expect(cycle.cycleUsedHours).toBeCloseTo(52, 5);
    expect(cycle.cycleRemainingHours).toBeCloseTo(8, 5);
    expect(cycle.returningTomorrowHours).toBeCloseTo(16, 5);
  });
});

describe('34-hour restart', () => {
  const buildRestartScenario = (restHours) => [
    ev('2026-08-19T00:00:00Z', '2026-08-19T10:00:00Z', 'ON_DUTY'),
    ev('2026-08-19T10:00:00Z', '2026-08-20T00:00:00Z', 'OFF_DUTY'),
    ev('2026-08-20T00:00:00Z', '2026-08-20T10:00:00Z', 'ON_DUTY'),
    ev('2026-08-20T10:00:00Z', '2026-08-21T00:00:00Z', 'OFF_DUTY'),
    ev('2026-08-21T00:00:00Z', '2026-08-21T10:00:00Z', 'ON_DUTY'),
    // Qualifying (or not) rest.
    ev('2026-08-21T10:00:00Z', new Date(Date.parse('2026-08-21T10:00:00Z') + restHours * 3600000).toISOString(), 'OFF_DUTY'),
  ];

  it('a verified 34-hour restart restarts the accumulation from its end', () => {
    const restEnd = Date.parse('2026-08-21T10:00:00Z') + 34 * 3600000; // 2026-08-22T20:00Z
    const events = [
      ...buildRestartScenario(34),
      ev(new Date(restEnd).toISOString(), '2026-08-23T00:00:00Z', 'DRIVING'),   // 4h
      ev('2026-08-23T00:00:00Z', '2026-08-23T04:00:00Z', 'ON_DUTY'),            // 4h
      ev('2026-08-23T04:00:00Z', '2026-08-23T12:00:00Z', 'OFF_DUTY'),
    ];
    const cycle = computeCycle(events, '70_8', 'UTC', new Date('2026-08-23T12:00:00Z'));

    expect(cycle.restartApplied).toBe(true);
    expect(cycle.restartEnd.toISOString()).toBe(new Date(restEnd).toISOString());
    // Only the 8h worked AFTER the restart count.
    expect(cycle.cycleUsedHours).toBeCloseTo(8, 5);
    expect(cycle.cycleRemainingHours).toBeCloseTo(62, 5);
    // Nothing before the restart can roll off, so nothing "returns" tomorrow.
    expect(cycle.returningTomorrowHours).toBeCloseTo(62, 5);
    expect(cycle.dailyTotals.every((d) => d.date < '2026-08-22' ? d.onDutyHours === 0 : true)).toBe(true);
  });

  it('a 33-hour rest is NOT a restart and keeps the earlier days in the cycle', () => {
    const restEnd = Date.parse('2026-08-21T10:00:00Z') + 33 * 3600000; // 2026-08-22T19:00Z
    const events = [
      ...buildRestartScenario(33),
      ev(new Date(restEnd).toISOString(), '2026-08-22T23:00:00Z', 'DRIVING'),   // 4h
      ev('2026-08-22T23:00:00Z', '2026-08-23T03:00:00Z', 'ON_DUTY'),            // 4h
      ev('2026-08-23T03:00:00Z', '2026-08-23T12:00:00Z', 'OFF_DUTY'),
    ];
    const cycle = computeCycle(events, '70_8', 'UTC', new Date('2026-08-23T12:00:00Z'));

    expect(cycle.restartApplied).toBe(false);
    expect(cycle.restartEnd).toBe(null);
    // 10 + 10 + 10 + 8 = 38h — the earlier days still count.
    expect(cycle.cycleUsedHours).toBeCloseTo(38, 5);
    expect(cycle.cycleRemainingHours).toBeCloseTo(32, 5);
  });

  it('a verified restart makes the cycle balance sufficient without older history', () => {
    const restEnd = Date.parse('2026-08-21T10:00:00Z') + 34 * 3600000;
    const events = [
      ...buildRestartScenario(34),
      ev(new Date(restEnd).toISOString(), '2026-08-23T00:00:00Z', 'DRIVING'),
      ev('2026-08-23T00:00:00Z', '2026-08-23T12:00:00Z', 'OFF_DUTY'),
    ];
    const now = new Date('2026-08-23T12:00:00Z');
    expect(hasSufficientCycleHistory(events, '70_8', false, 'UTC', now)).toBe(true);
    // Same history without the qualifying rest stays unverified.
    const noRestart = events.filter((e) => !(e.duty_status === 'OFF_DUTY'
      && Date.parse(e.start_timestamp) === Date.parse('2026-08-21T10:00:00Z')));
    expect(hasSufficientCycleHistory(noRestart, '70_8', false, 'UTC', now)).toBe(false);
  });
});

describe('timezone and DST day boundaries', () => {
  it('fall-back (25-hour day) keeps eight distinct days and counts the earliest hour', () => {
    // 2026-11-01 is 25 hours long in America/Chicago (CDT -> CST).
    // Work 00:00-01:00 CDT on Oct 29 — the hour the old midnight-24h walk dropped.
    const events = [ev('2026-10-29T05:00:00Z', '2026-10-29T06:00:00Z', 'ON_DUTY')];
    const cycle = computeCycle(events, '70_8', 'America/Chicago', new Date('2026-11-05T18:00:00Z'));

    const keys = cycle.dailyTotals.map((d) => d.date);
    expect(keys).toHaveLength(8);
    expect(new Set(keys).size).toBe(8);
    expect(keys[0]).toBe('2026-10-29');
    expect(keys[7]).toBe('2026-11-05');
    expect(cycle.dailyTotals[0].onDutyHours).toBeCloseTo(1, 5);
    expect(cycle.cycleUsedHours).toBeCloseTo(1, 5);
  });

  it('spring-forward (23-hour day) keeps eight distinct days on the right dates', () => {
    // 2026-03-08 is 23 hours long in America/Chicago (CST -> CDT).
    const events = [ev('2026-03-05T06:00:00Z', '2026-03-05T07:00:00Z', 'ON_DUTY')];
    const cycle = computeCycle(events, '70_8', 'America/Chicago', new Date('2026-03-12T17:00:00Z'));

    const keys = cycle.dailyTotals.map((d) => d.date);
    expect(keys).toHaveLength(8);
    expect(new Set(keys).size).toBe(8);
    expect(keys[0]).toBe('2026-03-05');
    expect(keys[7]).toBe('2026-03-12');
    expect(cycle.cycleUsedHours).toBeCloseTo(1, 5);
  });

  it('attributes a near-midnight event to each carrier timezone’s own log day', () => {
    // 04:00Z-05:00Z is 23:00-00:00 on Aug 23 in Chicago (CDT, UTC-5) but
    // 00:00-01:00 on Aug 24 in New York (EDT, UTC-4).
    const events = [ev('2026-08-24T04:00:00Z', '2026-08-24T05:00:00Z', 'ON_DUTY')];
    const now = new Date('2026-08-24T12:00:00Z');

    const chi = computeCycle(events, '70_8', 'America/Chicago', now);
    const ny = computeCycle(events, '70_8', 'America/New_York', now);

    const chiAug23 = chi.dailyTotals.find((d) => d.date === '2026-08-23');
    const nyAug23 = ny.dailyTotals.find((d) => d.date === '2026-08-23');
    const nyAug24 = ny.dailyTotals.find((d) => d.date === '2026-08-24');
    expect(chiAug23.onDutyHours).toBeCloseTo(1, 5);
    expect(nyAug23.onDutyHours).toBeCloseTo(0, 5);
    expect(nyAug24.onDutyHours).toBeCloseTo(1, 5);
    // Each timezone still totals the same recorded hour.
    expect(chi.cycleUsedHours).toBeCloseTo(1, 5);
    expect(ny.cycleUsedHours).toBeCloseTo(1, 5);
  });
});

describe('partial prior history', () => {
  it('reports unverified when the record does not cover the whole window', () => {
    const events = workDays('2026-08-23', 2, 8, 4);
    const now = new Date('2026-08-24T12:00:00Z');
    expect(hasSufficientCycleHistory(events, '70_8', false, 'UTC', now)).toBe(false);
    // The recorded totals are still real — only the balance is unverified.
    const cycle = computeCycle(events, '70_8', 'UTC', now);
    expect(cycle.cycleUsedHours).toBeCloseTo(8, 5);
  });

  it('is sufficient when prior history was declared entered', () => {
    const events = workDays('2026-08-23', 2, 8, 4);
    const now = new Date('2026-08-24T12:00:00Z');
    expect(hasSufficientCycleHistory(events, '70_8', true, 'UTC', now)).toBe(true);
  });
});