// ============================================================================
// LogbookAI — EXPORTED LOG / INSPECTION PDF FIELD TESTS
// ----------------------------------------------------------------------------
// Proves the daily export (a) prints the day's OWN required fields, (b) reports
// a required value it does not have as missing instead of inventing one, and
// (c) still renders for every day shape — complete, bare, 60/7, no summaries.
// The field values are asserted through the same helper the document draws
// from, so a regression in the export's field resolution fails here rather
// than silently printing a blank cell. Fictional records only.
// ============================================================================
import { describe, it, expect } from 'vitest';
import { generateLogsPdf, resolveLogDayFields, recapSummaryLine, MISSING_FIELD } from './pdfGenerator';

const TZ = 'America/Chicago';
const CYCLE = '70_8';

const driver = { legal_name: 'Test Driver', entered_prior_history: true };
const carrier = {
  carrier_name: 'Test Carrier LLC',
  usdot_number: '1234567',
  home_terminal_address: '1 Depot Way, Joliet, IL',
  main_office_address: '1 Depot Way, Joliet, IL',
  home_terminal_timezone: TZ,
  hos_cycle: CYCLE,
};

const ev = (s, e, st, extra = {}) => ({ start_timestamp: s, end_timestamp: e, duty_status: st, is_current_version: true, ...extra });

// Dec 18 2026 — every required field recorded.
const completeDay = [
  ev('2026-12-18T06:00:00Z', '2026-12-18T10:00:00Z', 'OFF_DUTY'),
  ev('2026-12-18T10:00:00Z', '2026-12-18T16:00:00Z', 'DRIVING', { tractor_number: '1042', trailer_numbers: 'TR-8891', city: 'Joliet', state: 'IL' }),
  ev('2026-12-18T16:00:00Z', '2026-12-18T18:00:00Z', 'ON_DUTY', { tractor_number: '1042', trailer_numbers: 'TR-8891', bill_of_lading_number: 'BOL-77120' }),
  ev('2026-12-18T18:00:00Z', '2026-12-19T06:00:00Z', 'OFF_DUTY'),
];

// Dec 19 2026 — no tractor, no trailer, no BOL, no daily summary.
const bareDay = [
  ev('2026-12-19T06:00:00Z', '2026-12-19T15:00:00Z', 'DRIVING', { city: 'Effingham', state: 'IL' }),
  ev('2026-12-19T15:00:00Z', '2026-12-20T06:00:00Z', 'OFF_DUTY'),
];

const build = (events, dates, summaries = []) =>
  generateLogsPdf(driver, carrier, events, dates, TZ, [], CYCLE, { dailySummaries: summaries });

describe('exported log — day-scoped required fields', () => {
  it('uses the unit, trailer, BOL and miles recorded on that log date', () => {
    const f = resolveLogDayFields({
      events: completeDay, dateStr: '2026-12-18', timezone: TZ,
      dailySummary: { log_date: '2026-12-18', miles: 245 },
    });
    expect(f.tractor).toBe('1042');
    expect(f.trailer).toBe('TR-8891');
    expect(f.bol).toBe('BOL-77120');
    expect(f.totalMiles).toBe('245');
    expect(f.dayEventCount).toBe(4);
  });

  it('never borrows a unit number or mileage from another day', () => {
    // The complete day sits in the SAME event list — it must not leak in.
    const f = resolveLogDayFields({
      events: [...completeDay, ...bareDay], dateStr: '2026-12-19', timezone: TZ, dailySummary: null,
    });
    expect(f.dayEventCount).toBe(2);
    expect(f.tractor).toBe(MISSING_FIELD);
    expect(f.trailer).toBe(MISSING_FIELD);
    expect(f.bol).toBe(MISSING_FIELD);
    expect(f.totalMiles).toBe(MISSING_FIELD);
  });

  it('shows odometer readings only when the driver entered them (supplemental)', () => {
    const none = resolveLogDayFields({ events: bareDay, dateStr: '2026-12-19', timezone: TZ, dailySummary: {} });
    expect(none.beginOdometer).toBeNull();
    expect(none.endOdometer).toBeNull();
    const entered = resolveLogDayFields({
      events: bareDay, dateStr: '2026-12-19', timezone: TZ,
      dailySummary: { begin_odometer: 100, end_odometer: 345, miles: 245 },
    });
    expect(entered.beginOdometer).toBe('100');
    expect(entered.endOdometer).toBe('345');
  });

  it('prints the recap from the engine cycle, and an unverified notice when unsupported', () => {
    const cycle = { cycleUsedHours: 8, cycleRemainingHours: 62, returningTomorrowHours: 62 };
    expect(recapSummaryLine(cycle, true)).toBe('Used 8.00 hr · Available 62.00 hr · Back tomorrow 62.00 hr');
    expect(recapSummaryLine(cycle, false)).toContain('Cycle balance unverified');
  });
});

describe('exported log — renders for every day shape', () => {
  it('renders one page for a fully recorded day', () => {
    const doc = build(completeDay, ['2026-12-18'], [{ log_date: '2026-12-18', miles: 245, miles_source: 'manual' }]);
    expect(doc.getNumberOfPages()).toBe(1);
    expect(doc.output().length).toBeGreaterThan(1000);
  });

  it('renders a day with missing truck / trailer / mileage', () => {
    expect(build(bareDay, ['2026-12-19']).getNumberOfPages()).toBe(1);
  });

  it('emits one page per requested log date', () => {
    const doc = build([...completeDay, ...bareDay], ['2026-12-18', '2026-12-19'], [{ log_date: '2026-12-18', miles: 245 }]);
    expect(doc.getNumberOfPages()).toBe(2);
  });

  it('renders with no summaries and no certifications', () => {
    const doc = generateLogsPdf(driver, carrier, bareDay, ['2026-12-19'], TZ, [], CYCLE, {});
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it('renders a 60-hour / 7-day carrier', () => {
    const doc = generateLogsPdf(driver, { ...carrier, hos_cycle: '60_7' }, completeDay, ['2026-12-18'], TZ, [], '60_7', {
      dailySummaries: [{ log_date: '2026-12-18', miles: 245 }],
    });
    expect(doc.getNumberOfPages()).toBe(1);
  });
});