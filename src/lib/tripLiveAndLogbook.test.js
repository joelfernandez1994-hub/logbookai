import { describe, it, expect, vi } from 'vitest';
vi.mock('@/api/base44Client', () => ({ base44: { functions: { invoke: async () => ({}) } } }));
import { parseRouteGeometry, locateOnRoute, buildTripProgress, stopsAhead, buildDirectionsUrl } from './tripProgress';
import { buildTripLogEvents, splitAtMidnight, overlappingEvents } from './tripLogbook';
import { buildItinerary } from './tripItinerary';
import { planTripStops, normalizeBreakAfterHours, FRESH_TRIP_HOS_BASIS } from './complianceStop';
import { dateKeyInTz } from './hosEngine';

const H = 3600000;
// Straight east-west route along latitude 33, ~580 line miles.
const ROUTE = Array.from({ length: 21 }, (_, i) => [-97 + i * 0.5, 33]);

describe('break time chosen by the driver', () => {
  const plan = (breakAfterHours) => planTripStops({
    hos: FRESH_TRIP_HOS_BASIS, profileId: 'conservative', cycleType: '70_8', totalMiles: 783, breakAfterHours,
  });
  it('keeps the legal plan by default (break at 8 h, sleep at 11 h)', () => {
    const stops = plan(undefined);
    expect(stops.map((s) => s.type)).toEqual(['break', 'rest']);
    expect(stops[0].mile).toBeCloseTo(8 * 55, 0);
    expect(stops[1].mile).toBeCloseTo(11 * 55, 0);
  });
  it('puts the break where the driver wants it (5 h) and still sleeps at the 11-hour limit', () => {
    const stops = plan(5);
    expect(stops[0]).toMatchObject({ type: 'break' });
    expect(stops[0].mile).toBeCloseTo(5 * 55, 0);
    expect(stops[0].reason).toContain('after 5 hours');
    const sleep = stops.find((s) => s.type === 'rest');
    expect(sleep.mile).toBeCloseTo(11 * 55, 0);
  });
  it('drops a chosen break that would fall just before the sleep stop (no break 1 hr before a 10-hour rest)', () => {
    const stops = plan(5);
    // 5 h break at ~275, the next one would be at ~550 — only 55 mi before the
    // 11-hour sleep stop at ~605, and legally not needed (6 h since the break).
    expect(stops.map((s) => s.type)).toEqual(['break', 'rest']);
    expect(stops.some((s) => s.type === 'break' && s.mile > 500 && s.mile < 605)).toBe(false);
  });
  it('never drops the LEGAL break: an 8-hour budget reached before the rest still gets its break', () => {
    // 4 h choice: breaks at 4 h and 8 h; the 8 h one is 3 h before the 11 h rest, so it stays.
    const stops = plan(4);
    expect(stops.filter((s) => s.type === 'break').map((s) => Math.round(s.mile / 55))).toEqual([4, 8]);
  });
  it('a 6-hour choice also works, and nothing above the legal 8 hours is allowed', () => {
    expect(plan(6)[0].mile).toBeCloseTo(6 * 55, 0);
    expect(normalizeBreakAfterHours(10)).toBe(8);
    expect(normalizeBreakAfterHours('6')).toBe(6);
    expect(normalizeBreakAfterHours(null)).toBe(8);
  });
});

describe('live trip progress', () => {
  it('reads a saved route line from JSON and rejects junk', () => {
    expect(parseRouteGeometry(JSON.stringify(ROUTE))).toHaveLength(21);
    expect(parseRouteGeometry('not json')).toBeNull();
    expect(parseRouteGeometry([[1, 2]])).toBeNull();
  });
  it('places the driver on the route and scales to the trip road miles', () => {
    const loc = locateOnRoute(ROUTE, { lat: 33.01, lng: -92 }, 600);
    expect(loc.fraction).toBeCloseTo(0.5, 2);
    expect(loc.mile).toBeCloseTo(300, 0);
    expect(loc.remainingMiles).toBeCloseTo(300, 0);
    expect(loc.offRouteMiles).toBeLessThan(1);
  });
  it('flags the driver as off route when far from the line', () => {
    const p = buildTripProgress({ geometry: ROUTE, position: { lat: 34, lng: -92 }, totalMiles: 600 });
    expect(p.offRoute).toBe(true);
  });
  it('shows the next planned stop, ETA and whether the hours reach the sleep stop', () => {
    const now = new Date('2026-12-09T12:00:00Z');
    const stops = [
      { stop_type: 'pickup', mile: 0 },
      { stop_type: 'break', mile: 200, duration_hours: 0.5 },
      { stop_type: 'rest', mile: 450, duration_hours: 10 },
      { stop_type: 'delivery' },
    ];
    const p = buildTripProgress({ geometry: ROUTE, position: { lat: 33, lng: -93.5 }, totalMiles: 600, mph: 50, stops, now, driveRemainingHours: 2 });
    expect(p.next.type).toBe('rest');
    expect(p.milesToNext).toBeCloseTo(450 - p.mile, 5);
    expect(p.stopsAhead).toHaveLength(1);
    // 2 h * 50 mph = 100 mi of driving left, sleep stop is ~240 mi ahead
    expect(p.nextStopOutOfReach).toBe(true);
    const expectedEta = now.getTime() + (p.remainingMiles / 50 + 10) * H;
    expect(p.eta.getTime()).toBeCloseTo(expectedEta, -3);
  });
  it('never guesses reachability without current clocks', () => {
    const p = buildTripProgress({ geometry: ROUTE, position: { lat: 33, lng: -96 }, totalMiles: 600, stops: [{ type: 'rest', mile: 500 }] });
    expect(p.canDriveMiles).toBeNull();
    expect(p.nextStopOutOfReach).toBe(false);
    expect(stopsAhead([{ type: 'fuel', mile: 5 }, { type: 'break', mile: 50 }], 10).map((s) => s.mile)).toEqual([50]);
  });
  it('builds Google Maps directions to the delivery', () => {
    expect(buildDirectionsUrl({ lat: 33.749, lng: -84.388 })).toBe('https://www.google.com/maps/dir/?api=1&destination=33.749000%2C-84.388000&travelmode=driving');
    expect(buildDirectionsUrl({ city: 'Atlanta', state: 'GA' })).toContain('destination=Atlanta%2C%20GA');
    expect(buildDirectionsUrl(null)).toBeNull();
  });
});

describe('add a planned trip to the logbook', () => {
  const tz = 'America/Chicago';
  const departAt = new Date('2026-12-09T12:00:00Z'); // 6:00 AM Chicago
  const stops = [
    { type: 'break', mile: 440, durationHours: 0.5 },
    { type: 'rest', mile: 605, durationHours: 10, verified: true, city: 'Tuscaloosa', state: 'AL' },
  ];
  const itinerary = buildItinerary({ departAt, totalMiles: 783, mph: 55, stops });

  it('turns the plan into driving / break / sleeper entries starting when the driver left', () => {
    const leftAt = new Date('2026-12-09T13:00:00Z'); // left 1 hour later than planned
    const res = buildTripLogEvents({
      itinerary, leftAt, tz, tripId: 't1',
      pickup: { city: 'Dallas', state: 'TX' }, delivery: { city: 'Atlanta', state: 'GA' },
      plannedStops: [{ type: 'rest', mile: 600, city: 'Cottondale, AL', note: 'ONE9 Cottondale' }],
    });
    const statuses = res.events.map((e) => e.duty_status);
    expect(statuses[0]).toBe('DRIVING');
    expect(statuses).toContain('OFF_DUTY');
    expect(statuses).toContain('SLEEPER_BERTH');
    expect(res.events[0].start_timestamp).toBe(leftAt.toISOString());
    expect(res.events[0]).toMatchObject({ city: 'Dallas', state: 'TX', method_of_creation: 'Manual', is_ongoing: false });
    // The sleeper entry uses the truck stop the driver picked.
    const sleep = res.events.find((e) => e.duty_status === 'SLEEPER_BERTH');
    expect(sleep).toMatchObject({ city: 'Cottondale', state: 'AL' });
    expect(sleep.remark).toContain('ONE9 Cottondale');
    // Ends exactly at planned arrival + the 1 hour shift.
    expect(res.endAt.getTime()).toBe(itinerary.arriveAt.getTime() + H);
    // Entries are back to back, with no gaps or overlaps.
    for (let i = 1; i < res.events.length; i++) {
      expect(res.events[i].start_timestamp).toBe(res.events[i - 1].end_timestamp);
    }
    expect(res.proposalId).toBe(`trip:t1:${leftAt.getTime()}`);
  });
  it('splits entries at midnight so each one sits on its own log day', () => {
    const res = buildTripLogEvents({ itinerary, tz });
    for (const e of res.events) {
      expect(e.log_date).toBe(dateKeyInTz(new Date(e.start_timestamp), tz));
      expect(dateKeyInTz(new Date(new Date(e.end_timestamp).getTime() - 1), tz)).toBe(e.log_date);
    }
    expect(res.days.length).toBeGreaterThanOrEqual(2);
  });
  it('splitAtMidnight cuts at local midnight', () => {
    const s = new Date('2026-12-09T22:00:00-06:00').getTime();
    const e = new Date('2026-12-10T02:00:00-06:00').getTime();
    const parts = splitAtMidnight(s, e, tz);
    expect(parts).toHaveLength(2);
    expect(new Date(parts[0][1]).toISOString()).toBe('2026-12-10T06:00:00.000Z');
  });
  it('finds existing entries the trip would overlap', () => {
    const existing = [
      { id: 'a', start_timestamp: '2026-12-09T10:00:00Z', end_timestamp: '2026-12-09T12:30:00Z' }, // overlaps
      { id: 'b', start_timestamp: '2026-12-08T10:00:00Z', end_timestamp: '2026-12-08T12:00:00Z' }, // before
    ];
    expect(overlappingEvents(existing, departAt, itinerary.arriveAt).map((e) => e.id)).toEqual(['a']);
  });
  it('returns nothing without an itinerary', () => {
    expect(buildTripLogEvents({ itinerary: null }).events).toEqual([]);
  });
});
