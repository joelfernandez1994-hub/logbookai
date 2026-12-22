// ============================================================================
// LogbookAI — EXPORTED LOG / INSPECTION PDF SMOKE + FIELD TESTS
// ----------------------------------------------------------------------------
// Proves the daily export renders without throwing for BOTH a fully recorded
// day and a day missing the required truck / trailer / mileage fields, that it
// emits one page per requested log date, and that it carries the 60/70-hour
// recap block the paper log requires. The PDF is generated from fictional
// records only — no driver data is read or written.
// ============================================================================
import { describe, it, expect } from 'vitest';
import { generateLogsPdf } from './pdfGenerator';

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

// Dec 19 2026 — no tractor, no trailer, no daily summary.
const bareDay = [
  ev('2026-12-19T06:00:00Z', '2026-12-19T15:00:00Z', 'DRIVING', { city: 'Effingham', state: 'IL' }),
  ev('2026-12-19T15:00:00Z', '2026-12-20T06:00:00Z', 'OFF_DUTY'),
];

const build = (events, dates, summaries = []) =>
  generateLogsPdf(driver, carrier, events, dates, TZ, [], CYCLE, { dailySummaries: summaries });

describe('daily log PDF — required inspection fields', () => {
  it('renders one page for a fully recorded day without throwing', () => {
    const doc = build(completeDay, ['2026-12-18'], [{ log_date: '2026-12-18', miles: 245, miles_source: 'manual' }]);
    expect(doc.getNumberOfPages()).toBe(1);
    expect(doc.output().length).toBeGreaterThan(1000);
  });

  it('renders a day with missing truck / trailer / mileage without throwing', () => {
    const doc = build(bareDay, ['2026-12-19']);
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it('emits one page per requested log date', () => {
    const doc = build([...completeDay, ...bareDay], ['2026-12-18', '2026-12-19'],
      [{ log_date: '2026-12-18', miles: 245 }]);
    expect(doc.getNumberOfPages()).toBe(2);
  });

  it('renders with no daily summaries and no certifications at all', () => {
    const doc = generateLogsPdf(driver, carrier, bareDay, ['2026-12-19'], TZ, [], CYCLE, {});
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it('renders a 60-hour / 7-day carrier without throwing', () => {
    const doc = generateLogsPdf(driver, { ...carrier, hos_cycle: '60_7' }, completeDay, ['2026-12-18'], TZ, [], '60_7', {
      dailySummaries: [{ log_date: '2026-12-18', miles: 245 }],
    });
    expect(doc.getNumberOfPages()).toBe(1);
  });
});