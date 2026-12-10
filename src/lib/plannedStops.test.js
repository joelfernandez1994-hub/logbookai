import { describe, it, expect, vi } from 'vitest';

// truckStopProvider imports base44Client, which reads window at import time.
vi.mock('@/api/base44Client', () => ({ base44: { functions: { invoke: vi.fn() } } }));
import {
  upsertPlannedStop, removePlannedStop, updatePlannedStop, dedupePlannedStops,
  isPlannedStopAdded, samePlannedSlot,
} from './plannedStops';
import { buildPlannedStopFromTruckStop } from './truckStopProvider';
import { buildTripStopRecords, tripStopRecordsToPlanned, buildItinerary } from './tripItinerary';
import { buildTripLogEvents } from './tripLogbook';

// Mirrors Trip.jsx truckStopItem(): a real truck stop picked for a route stop.
const pick = (hosStop, poi) => ({
  ...buildPlannedStopFromTruckStop(hosStop, poi, hosStop.type === 'restart' ? 'rest' : hosStop.type),
  mile: hosStop.mile,
  durationHours: hosStop.durationHours,
  lat: poi.lat, lng: poi.lng,
});

const BREAK = { type: 'break', mile: 275, durationHours: 0.5, reason: 'Your break plan' };
const SLEEP = { type: 'rest', mile: 605, durationHours: 10, reason: '11-hour limit' };
const PILOT = { name: 'Pilot', city: 'Grambling', state: 'LA', lat: 32.52, lng: -92.71, off_route_mi: 0.3 };
const LOVES = { name: "Love's", city: 'Ruston', state: 'LA', lat: 32.53, lng: -92.64, off_route_mi: 0.5 };
const TA = { name: 'TA', city: 'Tuscaloosa', state: 'AL', lat: 33.2, lng: -87.56, off_route_mi: 0.4 };

describe('planned stops — Joel: "adds it multiple times"', () => {
  it('tapping Add to Trip on the same truck stop 50 times keeps ONE copy', () => {
    let list = [];
    for (let i = 0; i < 50; i += 1) list = upsertPlannedStop(list, pick(BREAK, PILOT));
    expect(list).toHaveLength(1);
    expect(isPlannedStopAdded(list, pick(BREAK, PILOT))).toBe(true);
  });

  it('picking another truck stop for the same break replaces the earlier pick', () => {
    let list = upsertPlannedStop([], pick(BREAK, PILOT));
    list = upsertPlannedStop(list, pick(BREAK, LOVES));
    expect(list).toHaveLength(1);
    expect(list[0].city).toBe('Ruston, LA');
  });

  it('the break and the sleep stop are separate stops', () => {
    let list = upsertPlannedStop([], pick(BREAK, PILOT));
    list = upsertPlannedStop(list, pick(SLEEP, TA));
    list = upsertPlannedStop(list, pick(SLEEP, TA));
    expect(list).toHaveLength(2);
  });

  it('never mutates the previous list (safe React state)', () => {
    const before = [pick(BREAK, PILOT)];
    const frozen = Object.freeze(before.map((s) => Object.freeze({ ...s })));
    expect(() => upsertPlannedStop(frozen, pick(BREAK, LOVES))).not.toThrow();
    expect(() => updatePlannedStop(frozen, 0, { city: 'X' })).not.toThrow();
    expect(frozen[0].city).toBe('Grambling, LA');
  });
});

describe('planned stops — Joel: "doesn\'t let you delete it"', () => {
  it('removes the chosen stop only', () => {
    let list = upsertPlannedStop([], pick(BREAK, PILOT));
    list = upsertPlannedStop(list, pick(SLEEP, TA));
    list = removePlannedStop(list, 0);
    expect(list).toHaveLength(1);
    expect(list[0].type).toBe('rest');
    expect(isPlannedStopAdded(list, pick(BREAK, PILOT))).toBe(false); // can be added again
  });

  it('ignores a bad index instead of crashing', () => {
    const list = [pick(BREAK, PILOT)];
    expect(removePlannedStop(list, 5)).toBe(list);
    expect(removePlannedStop(list, -1)).toBe(list);
    expect(removePlannedStop(undefined, 0)).toEqual([]);
    expect(updatePlannedStop(list, 9, { city: 'x' })).toBe(list);
  });
});

describe('planned stops — stress: random add / remove / edit / save / reopen', () => {
  it('2,000 random actions never throw, never leave a copy, and survive save + reopen + logbook', () => {
    const hosStops = [BREAK, SLEEP, { type: 'fuel', mile: 500, durationHours: 0.25, reason: 'Fuel' }];
    const pois = [PILOT, LOVES, TA];
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    let list = [];
    const itinerary = buildItinerary({ departAt: new Date('2026-12-10T12:00:00Z'), totalMiles: 783, mph: 55, stops: hosStops });

    for (let step = 0; step < 2000; step += 1) {
      const action = rnd(6);
      if (action <= 2) list = upsertPlannedStop(list, pick(hosStops[rnd(3)], pois[rnd(3)]));
      else if (action === 3) list = removePlannedStop(list, rnd(list.length + 2) - 1);
      else if (action === 4) list = [...list, { type: 'fuel', city: '', note: '' }]; // manual Add
      else list = updatePlannedStop(list, rnd(list.length + 1), { city: rnd(2) ? 'Dallas, TX' : '' });

      // Invariant: never two copies of the same place for the same route stop.
      list.forEach((a, i) => list.forEach((b, j) => {
        if (i < j && a.mile != null) expect(samePlannedSlot(a, b)).toBe(false);
      }));

      if (step % 100 === 0) {
        const rows = buildTripStopRecords({ tripId: 't1', pickup: { city: 'Dallas', state: 'TX' }, delivery: { city: 'Atlanta', state: 'GA' }, stops: list, itinerary });
        const reopened = dedupePlannedStops(tripStopRecordsToPlanned(rows));
        expect(reopened.length).toBe(list.length);
        expect(() => buildTripLogEvents({ itinerary, leftAt: new Date('2026-12-10T12:00:00Z'), tz: 'America/Chicago', plannedStops: reopened, tripId: 't1' })).not.toThrow();
      }
    }
  });

  it('a trip saved with copies (old version) opens with one of each', () => {
    const copies = [pick(BREAK, PILOT), pick(BREAK, PILOT), pick(BREAK, PILOT), pick(SLEEP, TA), pick(SLEEP, TA)];
    const rows = buildTripStopRecords({ tripId: 't1', pickup: {}, delivery: {}, stops: copies });
    expect(dedupePlannedStops(tripStopRecordsToPlanned(rows))).toHaveLength(2);
  });
});
