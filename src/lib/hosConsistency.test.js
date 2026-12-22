// ============================================================================
// LogbookAI — 60/70-HOUR RECAP CONSISTENCY ACROSS SURFACES
// ----------------------------------------------------------------------------
// The same engine result must produce the same cycle numbers on every surface:
//   Today / Logs        → hos.cycle (rendered by the screens)
//   Inspection Mode     → <CycleRecap> (reads hos.cycle, calculates nothing)
//   AI + inspection text→ deriveHosDisplay(hos).cycle
//   PDF export          → computeCycle inside pdfGenerator
// This suite pins all of them to one fixture, and proves that a historical
// edit recalculates the balance while a verified 34-hour restart keeps
// pre-restart hours out of it. Fictional records only.
// ============================================================================
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeHOS, hasSufficientCycleHistory, shiftDateKey, dateKeyInTz } from './hosEngine';
import { deriveHosDisplay } from './proposalValidation';
import { recapSummaryLine } from './pdfGenerator';
import CycleRecap from '../components/CycleRecap';

const TZ = 'America/Chicago';
const CYCLE = '70_8';
const NOW = new Date('2026-12-22T07:35:00Z'); // Tue 01:35 local (Chicago)

const ev = (s, e, st, extra = {}) => ({ start_timestamp: s, end_timestamp: e, duty_status: st, is_current_version: true, ...extra });

// 36 hours off duty (a qualifying 34-hour restart) ending Mon Dec 21 00:00 CST,
// with 6h driving BEFORE it (must not count) and 9h on duty AFTER it.
const base = [
  ev('2026-12-18T12:00:00Z', '2026-12-19T12:00:00Z', 'OFF_DUTY'),
  ev('2026-12-19T12:00:00Z', '2026-12-19T18:00:00Z', 'DRIVING', { tractor_number: '1042', trailer_numbers: 'TR-8891', city: 'Joliet', state: 'IL' }),
  ev('2026-12-19T18:00:00Z', '2026-12-21T06:00:00Z', 'OFF_DUTY'),   // 36h — qualifying restart
  ev('2026-12-21T06:00:00Z', '2026-12-21T12:00:00Z', 'ON_DUTY', { tractor_number: '1042', trailer_numbers: 'TR-8891', city: 'Champaign', state: 'IL' }),
  ev('2026-12-21T12:00:00Z', '2026-12-21T18:00:00Z', 'OFF_DUTY'),
  ev('2026-12-21T18:00:00Z', '2026-12-21T21:00:00Z', 'DRIVING', { tractor_number: '1042', trailer_numbers: 'TR-8891', city: 'Effingham', state: 'IL' }),
  ev('2026-12-21T21:00:00Z', null, 'OFF_DUTY', { is_ongoing: true }),
];

const hosFor = (events) => computeHOS(events, CYCLE, TZ, NOW, { historyComplete: true });

describe('60/70-hour recap — one authoritative set of numbers', () => {
  it('excludes hours worked before a verified 34-hour restart', () => {
    const hos = hosFor(base);
    expect(hos.calculable).toBe(true);
    expect(hos.cycle.restartApplied).toBe(true);
    // 6h Driving on Dec 19 precedes the restart and must not count; only the
    // 6h On Duty + 3h Driving after it do.
    expect(hos.cycle.cycleUsedHours).toBeCloseTo(9, 5);
    expect(hos.cycle.cycleRemainingHours).toBeCloseTo(61, 5);
    expect(hos.cycle.returningTomorrowHours).toBeCloseTo(61, 5);
  });

  it('uses real rolling calendar days, one row per day, never a repeated date', () => {
    const hos = hosFor(base);
    const dates = hos.cycle.dailyTotals.map((d) => d.date);
    expect(dates).toHaveLength(8);
    expect(new Set(dates).size).toBe(8);
    expect(dates[dates.length - 1]).toBe(dateKeyInTz(NOW, TZ));
    expect(dates[0]).toBe(shiftDateKey(dateKeyInTz(NOW, TZ), -7));
    const sum = hos.cycle.dailyTotals.reduce((s, d) => s + d.onDutyHours, 0);
    expect(sum).toBeCloseTo(hos.cycle.cycleUsedHours, 5);
  });

  it('renders the same numbers on the Inspection recap, in the AI display and in the PDF', () => {
    const hos = hosFor(base);
    const used = hos.cycle.cycleUsedHours;
    const rem = hos.cycle.cycleRemainingHours;
    const back = hos.cycle.returningTomorrowHours;

    // Inspection Mode card (Today and Logs read the same hos.cycle object).
    const markup = renderToStaticMarkup(React.createElement(CycleRecap, { hos, historyComplete: true, timezone: TZ }));
    expect(markup).toContain('70-Hour / 8-Day Recap');
    expect(markup).toContain('Used: 9 hr 00 min');
    expect(markup).toContain('Available: 61 hr 00 min');
    expect(markup).toContain('Back tomorrow: 61 hr 00 min');
    expect(markup).toContain('34-hour restart applied');

    // AI answer / inspection text.
    const display = deriveHosDisplay(hos, true);
    expect(display.cycle.value).toBe(`${rem.toFixed(1)} hr`);
    expect(display.cycle.note).toBe(`${used.toFixed(1)} used`);

    // PDF export — the exact recap line the document prints, from this cycle.
    expect(recapSummaryLine(hos.cycle, true)).toBe(
      `Used ${used.toFixed(2)} hr · Available ${rem.toFixed(2)} hr · Back tomorrow ${back.toFixed(2)} hr`
    );
    expect(recapSummaryLine(hos.cycle, false)).toContain('Cycle balance unverified');
    expect(hos.cycle.restartApplied).toBe(true);
  });

  it('recalculates the balance after a historical edit inside the window', () => {
    const before = hosFor(base).cycle;
    // Two extra On Duty hours recorded on the restart day itself.
    const edited = [
      ...base.filter((e) => e.start_timestamp !== '2026-12-21T12:00:00Z' && !e.is_ongoing),
      ev('2026-12-21T12:00:00Z', '2026-12-21T14:00:00Z', 'ON_DUTY', { city: 'Champaign', state: 'IL' }),
      ev('2026-12-21T14:00:00Z', '2026-12-21T18:00:00Z', 'OFF_DUTY'),
      ev('2026-12-21T21:00:00Z', null, 'OFF_DUTY', { is_ongoing: true }),
    ];
    const after = hosFor(edited).cycle;
    expect(after.cycleUsedHours).toBeCloseTo(before.cycleUsedHours + 2, 5);
    expect(after.cycleRemainingHours).toBeCloseTo(before.cycleRemainingHours - 2, 5);
    expect(after.dailyTotals[after.dailyTotals.length - 2].onDutyHours).toBeCloseTo(11, 5);
  });

  it('keeps a historical edit BEFORE the restart out of the balance', () => {
    const before = hosFor(base).cycle;
    const edited = [
      ...base.filter((e) => e.start_timestamp !== '2026-12-19T12:00:00Z'),
      ev('2026-12-19T12:00:00Z', '2026-12-19T17:00:00Z', 'DRIVING', { city: 'Joliet', state: 'IL' }),
    ];
    const after = hosFor(edited).cycle;
    expect(after.restartApplied).toBe(true);
    expect(after.cycleUsedHours).toBeCloseTo(before.cycleUsedHours, 5);
  });

  it('withholds the balance everywhere when the history cannot support it', () => {
    const events = [ev('2026-12-21T06:00:00Z', '2026-12-21T12:00:00Z', 'ON_DUTY', { city: 'Champaign', state: 'IL' }), ev('2026-12-21T12:00:00Z', null, 'OFF_DUTY', { is_ongoing: true })];
    const complete = hasSufficientCycleHistory(events, CYCLE, false, TZ, NOW);
    expect(complete).toBe(false);
    const hos = computeHOS(events, CYCLE, TZ, NOW, { historyComplete: complete });
    expect(deriveHosDisplay(hos, complete).cycle.value).toBe('--');
    const markup = renderToStaticMarkup(React.createElement(CycleRecap, { hos, historyComplete: complete, timezone: TZ }));
    expect(markup).toContain('Used: --');
    expect(markup).toContain('Available: --');
  });
});