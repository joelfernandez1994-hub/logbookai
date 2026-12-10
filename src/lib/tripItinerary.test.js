import { describe, it, expect } from 'vitest';
import {
  zonedInputToDate, dateToZonedInput, resolveDeparture, projectHosAtDeparture,
  buildItinerary, timeAtMile, checkDeliveryAppointment, parseCityState,
  buildTripStopRecords, tripStopRecordsToPlanned, nextTripStatus, simplifyLine,
} from './tripItinerary';
import { planTripStops, withFuelOpportunities, FRESH_TRIP_HOS_BASIS } from './complianceStop';

const H = 3600000;
const NOW = new Date('2026-12-01T14:00:00Z');

describe('zoned datetime-local helpers', () => {
  it('interprets the form value in the log time zone, not the browser zone', () => {
    // 08:00 Central in December (CST, UTC-6) = 14:00 UTC.
    expect(zonedInputToDate('2026-12-01T08:00', 'America/Chicago').toISOString()).toBe('2026-12-01T14:00:00.000Z');
    // Summer (CDT, UTC-5).
    expect(zonedInputToDate('2026-07-01T08:00', 'America/Chicago').toISOString()).toBe('2026-07-01T13:00:00.000Z');
  });
  it('round-trips through dateToZonedInput', () => {
    const d = zonedInputToDate('2026-12-03T17:45', 'America/Los_Angeles');
    expect(dateToZonedInput(d, 'America/Los_Angeles')).toBe('2026-12-03T17:45');
  });
  it('returns null / empty for missing values', () => {
    expect(zonedInputToDate('', 'America/Chicago')).toBeNull();
    expect(dateToZonedInput(null, 'America/Chicago')).toBe('');
  });
});

describe('resolveDeparture', () => {
  it('departs now when no pickup time is set', () => {
    const r = resolveDeparture({ now: NOW });
    expect(r.departAt.getTime()).toBe(NOW.getTime());
    expect(r.gapHours).toBe(0);
  });
  it('departs at a future pickup appointment', () => {
    const pickupAt = new Date(NOW.getTime() + 3 * H);
    const r = resolveDeparture({ now: NOW, pickupAt });
    expect(r.departAt.getTime()).toBe(pickupAt.getTime());
    expect(r.gapHours).toBe(3);
  });
  it('a past pickup time departs now', () => {
    const r = resolveDeparture({ now: NOW, pickupAt: new Date(NOW.getTime() - 2 * H) });
    expect(r.departAt.getTime()).toBe(NOW.getTime());
    expect(r.pickupInPast).toBe(true);
  });
  it('never departs before a required rest', () => {
    const r = resolveDeparture({ now: NOW, pickupAt: new Date(NOW.getTime() + 2 * H), departureRest: { required: true, hours: 10 } });
    expect(r.gapHours).toBe(10);
    expect(r.delayedByRest).toBe(true);
  });
});

describe('projectHosAtDeparture', () => {
  const tired = {
    break30: { remainingBeforeBreakMs: 1 * H, drivingAccumulatedMs: 7 * H },
    driving: { drivingRemainingMs: 4 * H },
    window14: { remainingMs: 5 * H },
    cycle: { cycleRemainingHours: 20 },
  };
  it('no gap leaves clocks unchanged', () => {
    const p = projectHosAtDeparture(tired, 0);
    expect(p.window14.remainingMs).toBe(5 * H);
    expect(p.break30.remainingBeforeBreakMs).toBe(1 * H);
  });
  it('the 14-hour window keeps running during a short gap; 30+ min satisfies the break', () => {
    const p = projectHosAtDeparture(tired, 2);
    expect(p.window14.remainingMs).toBe(3 * H);
    expect(p.driving.drivingRemainingMs).toBe(4 * H);
    expect(p.break30.remainingBeforeBreakMs).toBe(8 * H);
  });
  it('a 10-hour gap resets driving/window but keeps the cycle', () => {
    const p = projectHosAtDeparture(tired, 10);
    expect(p.driving.drivingRemainingMs).toBe(11 * H);
    expect(p.window14.remainingMs).toBe(14 * H);
    expect(p.cycle.cycleRemainingHours).toBe(20);
  });
  it('a 34-hour gap restores the full cycle; an unknown cycle stays unknown', () => {
    expect(projectHosAtDeparture(tired, 34, '70_8').cycle.cycleRemainingHours).toBe(70);
    expect(projectHosAtDeparture(tired, 34, '60_7').cycle.cycleRemainingHours).toBe(60);
    expect(projectHosAtDeparture(FRESH_TRIP_HOS_BASIS, 34).cycle.cycleRemainingHours).toBeNull();
  });
});

describe('buildItinerary', () => {
  it('a short trip is one drive leg', () => {
    const it0 = buildItinerary({ departAt: NOW, totalMiles: 110, mph: 55 });
    expect(it0.steps.map((s) => s.kind)).toEqual(['depart', 'drive', 'arrive']);
    expect(it0.arriveAt.getTime()).toBe(NOW.getTime() + 2 * H);
  });
  it('inserts timed stops in route order and adds their dwell time', () => {
    const it0 = buildItinerary({
      departAt: NOW, totalMiles: 1100, mph: 55,
      stops: [{ type: 'rest', mile: 605, reason: '11-hour driving limit' }, { type: 'break', mile: 440, reason: '8-hour' }],
    });
    const kinds = it0.steps.map((s) => (s.kind === 'stop' ? s.type : s.kind));
    expect(kinds).toEqual(['depart', 'drive', 'break', 'drive', 'rest', 'drive', 'arrive']);
    // 20h driving + 0.5h break + 10h rest.
    expect(it0.drivingHours).toBeCloseTo(20, 5);
    expect(it0.totalHours).toBeCloseTo(30.5, 5);
    const rest = it0.steps.find((s) => s.type === 'rest');
    expect(rest.arriveAt.getTime()).toBe(NOW.getTime() + 11.5 * H);
  });
  it('shows a rest before departure when one is required', () => {
    const departAt = new Date(NOW.getTime() + 10 * H);
    const it0 = buildItinerary({ departAt, totalMiles: 55, mph: 55, restBefore: { from: NOW, hours: 10 } });
    expect(it0.steps[0]).toMatchObject({ kind: 'rest_before', hours: 10 });
  });
  it('ignores stops outside the route and returns null for bad input', () => {
    const it0 = buildItinerary({ departAt: NOW, totalMiles: 100, mph: 50, stops: [{ type: 'fuel', mile: 0 }, { type: 'fuel', mile: 150 }] });
    expect(it0.stopCount).toBe(0);
    expect(buildItinerary({ departAt: NOW, totalMiles: 0, mph: 55 })).toBeNull();
    expect(buildItinerary({ departAt: null, totalMiles: 10, mph: 55 })).toBeNull();
  });
  it('works end to end with the canonical stop planner', () => {
    const stops = withFuelOpportunities(planTripStops({ hos: FRESH_TRIP_HOS_BASIS, profileId: 'conservative', totalMiles: 1300 }), 1300, 500);
    const it0 = buildItinerary({ departAt: NOW, totalMiles: 1300, mph: 55, stops });
    expect(it0.stopCount).toBe(stops.length);
    expect(it0.steps.at(-1).kind).toBe('arrive');
    // Every drive leg stays within 11 hours.
    for (const s of it0.steps.filter((x) => x.kind === 'drive')) expect(s.hours).toBeLessThanOrEqual(11 + 1e-9);
  });
});

describe('timeAtMile', () => {
  const it0 = buildItinerary({ departAt: NOW, totalMiles: 220, mph: 55, stops: [{ type: 'break', mile: 110 }] });
  it('interpolates along a drive leg and matches a stop exactly', () => {
    expect(timeAtMile(it0, 55).getTime()).toBe(NOW.getTime() + 1 * H);
    expect(timeAtMile(it0, 110).getTime()).toBe(NOW.getTime() + 2 * H);
    expect(timeAtMile(it0, 220).getTime()).toBe(it0.arriveAt.getTime());
  });
});

describe('checkDeliveryAppointment', () => {
  it('on time with margin, late with negative margin, none without appointment', () => {
    expect(checkDeliveryAppointment(NOW, new Date(NOW.getTime() + 2 * H))).toEqual({ status: 'on_time', marginHours: 2 });
    expect(checkDeliveryAppointment(NOW, new Date(NOW.getTime() - 1.5 * H))).toEqual({ status: 'late', marginHours: -1.5 });
    expect(checkDeliveryAppointment(NOW, null).status).toBe('none');
  });
});

describe('parseCityState', () => {
  it('splits a trailing state code and never invents one', () => {
    expect(parseCityState('Dallas, TX')).toEqual({ city: 'Dallas', state: 'TX' });
    expect(parseCityState('Dallas')).toEqual({ city: 'Dallas', state: '' });
    expect(parseCityState('')).toEqual({ city: '', state: '' });
    expect(parseCityState('Fort Worth, tx')).toEqual({ city: 'Fort Worth', state: 'TX' });
  });
});

describe('TripStop records', () => {
  const itinerary = buildItinerary({ departAt: NOW, totalMiles: 660, mph: 55, stops: [{ type: 'break', mile: 440 }] });
  const rows = buildTripStopRecords({
    tripId: 't1',
    pickup: { city: 'Dallas', state: 'TX' },
    delivery: { city: 'Memphis', state: 'TN' },
    pickupAt: NOW,
    deliveryAt: new Date(NOW.getTime() + 20 * H),
    stops: [
      { type: 'fuel', city: 'Somewhere', note: 'manual' },
      { type: 'break', city: 'Texarkana, AR', note: 'route', mile: 440, lat: 33.4, lng: -94.0 },
    ],
    itinerary,
  });
  it('orders pickup, route-ordered stops, delivery with sequences', () => {
    expect(rows.map((r) => r.stop_type)).toEqual(['pickup', 'break', 'fuel', 'delivery']);
    expect(rows.map((r) => r.sequence)).toEqual([0, 1, 2, 3]);
    expect(rows.every((r) => r.trip_id === 't1')).toBe(true);
  });
  it('carries mile, coordinates and the planned ETA for a route stop', () => {
    const b = rows[1];
    expect(b).toMatchObject({ city: 'Texarkana', state: 'AR', mile: 440, latitude: 33.4, longitude: -94.0 });
    expect(b.appointment_time).toBe(new Date(NOW.getTime() + 8 * H).toISOString());
    expect(rows[2].appointment_time).toBeNull();
  });
  it('round-trips back into the planned stops list', () => {
    const planned = tripStopRecordsToPlanned(rows);
    expect(planned).toHaveLength(2);
    expect(planned[0]).toMatchObject({ type: 'break', city: 'Texarkana, AR', mile: 440, lat: 33.4, lng: -94.0 });
    expect(planned[1]).toMatchObject({ type: 'fuel', city: 'Somewhere' });
  });
});

describe('trip lifecycle and map helpers', () => {
  it('planned -> active -> completed', () => {
    expect(nextTripStatus('planned')).toBe('active');
    expect(nextTripStatus(undefined)).toBe('active');
    expect(nextTripStatus('active')).toBe('completed');
    expect(nextTripStatus('completed')).toBeNull();
  });
  it('simplifyLine keeps both ends and caps the size', () => {
    const line = Array.from({ length: 5000 }, (_, i) => [i, i]);
    const s = simplifyLine(line, 400);
    expect(s).toHaveLength(400);
    expect(s[0]).toEqual([0, 0]);
    expect(s.at(-1)).toEqual([4999, 4999]);
    expect(simplifyLine([[1, 2]], 400)).toEqual([[1, 2]]);
  });
});
