import { describe, it, expect, vi } from 'vitest';
vi.mock('@/api/base44Client', () => ({ base44: { functions: { invoke: async () => ({}) } } }));
import {
  routeMileIndex, pointAtRouteMile, sampleCorridor, buildCorridorQuery, elementsToRoutePois,
  datasetToRoutePois, pickStopOptions, fetchRouteTruckStops, findRouteTruckStops, TRUCK_STOP_BRAND_RE,
} from './truckStopProvider';
import { buildParkingHandoff, buildMapsAreaSearch } from './parkingProvider';
import truckStops from '@/data/truckStops.json';

// A straight east-west route along latitude 33: 1 degree of longitude ~ 58 mi.
const ROUTE = Array.from({ length: 21 }, (_, i) => [-97 + i * 0.5, 33]); // ~580 mi

describe('route geometry helpers', () => {
  it('measures cumulative route miles', () => {
    const cum = routeMileIndex(ROUTE);
    expect(cum[0]).toBe(0);
    expect(cum.at(-1)).toBeGreaterThan(570);
    expect(cum.at(-1)).toBeLessThan(590);
  });
  it('finds the real point on the route at a mile', () => {
    const p = pointAtRouteMile(ROUTE, 0);
    expect(p).toEqual({ lat: 33, lng: -97 });
    const mid = pointAtRouteMile(ROUTE, routeMileIndex(ROUTE).at(-1) / 2);
    expect(mid.lng).toBeCloseTo(-92, 1);
    expect(pointAtRouteMile([], 10)).toBeNull();
  });
  it('samples a long route down to a small corridor, keeping both ends', () => {
    const long = Array.from({ length: 1000 }, (_, i) => [-97 + i * 0.01, 33]);
    const s = sampleCorridor(long, 50);
    expect(s).toHaveLength(50);
    expect(s[0]).toEqual(long[0]);
    expect(s.at(-1)).toEqual(long.at(-1));
  });
  it('builds ONE corridor query covering truck-stop tags', () => {
    const q = buildCorridorQuery(sampleCorridor(ROUTE, 5));
    expect(q).toContain('around:');
    expect(q).toContain('"hgv"="yes"');
    expect(q).toContain('"amenity"="truck_stop"');
    expect(q).toContain('Pilot');
  });
});

describe('placing truck stops along the route', () => {
  it('converts OSM elements to POIs with route mile and detour, dropping unnamed ones', () => {
    const pois = elementsToRoutePois([
      { type: 'node', id: 1, lat: 33.01, lon: -94, tags: { name: "Love's Travel Stop", amenity: 'fuel', hgv: 'yes' } },
      { type: 'node', id: 2, lat: 33.0, lon: -95, tags: { amenity: 'fuel' } }, // unnamed
      { type: 'way', id: 3, center: { lat: 33.0, lon: -92 }, tags: { brand: 'Pilot', amenity: 'fuel' } },
    ], ROUTE);
    expect(pois.map((p) => p.name)).toEqual(["Love's Travel Stop", 'Pilot']);
    expect(pois[0].is_named_truck_stop).toBe(true);
    expect(pois[0].off_route_mi).toBeLessThan(1);
    expect(pois[1].route_mile).toBeGreaterThan(pois[0].route_mile);
  });
  it('matches the built-in list only near the route', () => {
    const list = [
      { n: 'Pilot Travel Center', b: 'Pilot', c: 'Town A', s: 'TX', a: 33.005, o: -95 },   // on route
      { n: 'Far Away Stop', b: "Love's", c: 'Town B', s: 'OK', a: 35.5, o: -95 },          // ~170 mi off
    ];
    const pois = datasetToRoutePois(list, ROUTE);
    expect(pois).toHaveLength(1);
    expect(pois[0]).toMatchObject({ name: 'Pilot Travel Center', city: 'Town A', state: 'TX', is_named_truck_stop: true });
  });
  it('the shipped list holds real US truck stops and no excluded entries', () => {
    expect(truckStops.stops.length).toBeGreaterThan(1500);
    expect(truckStops.stops.every((s) => Number.isFinite(s.a) && Number.isFinite(s.o) && s.n)).toBe(true);
    expect(truckStops.stops.some((s) => /cardlock|speedco|buc-?ee/i.test(`${s.n} ${s.b}`))).toBe(false);
    expect(truckStops.stops.filter((s) => TRUCK_STOP_BRAND_RE.test(`${s.b} ${s.n}`)).length).toBeGreaterThan(1500);
  });
});

describe('pickStopOptions: real options BEFORE the limit point', () => {
  const pois = [
    { name: 'Too early', route_mile: 400, off_route_mi: 0.2, has_fuel: true, is_named_truck_stop: true },
    { name: 'A', route_mile: 560, off_route_mi: 0.5, has_fuel: true, is_named_truck_stop: true },
    { name: 'B', route_mile: 590, off_route_mi: 0.1, has_fuel: true, is_named_truck_stop: true },
    { name: 'Past the limit', route_mile: 620, off_route_mi: 0.1, has_fuel: true, is_named_truck_stop: true },
    { name: 'Big detour', route_mile: 595, off_route_mi: 9, has_fuel: true, is_named_truck_stop: true },
    { name: 'Pump only', route_mile: 600, off_route_mi: 0.1, has_fuel: true, is_named_truck_stop: false, has_parking_tag: false },
  ];
  it('for a sleep stop: full truck stops first, closest to the limit first, never past it', () => {
    const opts = pickStopOptions(pois, { type: 'rest', mile: 605 });
    expect(opts.map((p) => p.name)).toEqual(['B', 'A', 'Pump only']);
    expect(opts[0].before_stop_mi).toBe(15);
  });
  it('for a break: closest to the limit point first', () => {
    expect(pickStopOptions(pois, { type: 'break', mile: 605 }).map((p) => p.name)).toEqual(['Pump only', 'B', 'A']);
  });
  it('handles empty/bad input', () => {
    expect(pickStopOptions([], { type: 'rest', mile: 10 })).toEqual([]);
    expect(pickStopOptions(pois, null)).toEqual([]);
  });
});

describe('live fallback search', () => {
  const okBody = { elements: [{ type: 'node', id: 9, lat: 33, lon: -93, tags: { name: 'TA Example', amenity: 'fuel' } }] };
  it('tries the next mirror when one fails, and never throws', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (calls.length === 1) return { ok: false, status: 502 };
      return { ok: true, json: async () => okBody };
    };
    const res = await fetchRouteTruckStops(ROUTE, { fetchImpl, endpoints: ['https://a', 'https://b'], useCache: false });
    expect(calls).toEqual(['https://a', 'https://b']);
    expect(res.error).toBeNull();
    expect(res.pois[0].name).toBe('TA Example');
  });
  it('returns an honest empty result when every mirror fails', async () => {
    const res = await fetchRouteTruckStops(ROUTE, { fetchImpl: async () => { throw new Error('down'); }, endpoints: ['https://a'], useCache: false });
    expect(res).toEqual({ pois: [], error: 'network' });
  });
  it('uses the built-in list first and only falls back to live when it finds nothing', async () => {
    const live = vi.fn(async () => ({ pois: [{ name: 'Live' }], error: null }));
    const withBuiltIn = await findRouteTruckStops(ROUTE, { loadBuiltIn: async () => [{ n: 'Pilot', b: 'Pilot', c: 'X', s: 'TX', a: 33, o: -95 }], live });
    expect(withBuiltIn.source).toBe('built_in');
    expect(live).not.toHaveBeenCalled();
    const fallback = await findRouteTruckStops(ROUTE, { loadBuiltIn: async () => [], live });
    expect(fallback.source).toBe('live');
    expect(fallback.pois[0].name).toBe('Live');
  });
});

describe('Google Maps links (no Trucker Path needed)', () => {
  it('opens an exact truck stop location', () => {
    expect(buildParkingHandoff({ lat: 33.2, lng: -87.5 }, 'googleMaps').appUrl)
      .toBe('https://www.google.com/maps/search/?api=1&query=33.200000%2C-87.500000');
  });
  it('searches for truck stops around a real route point, and refuses a missing point', () => {
    expect(buildMapsAreaSearch({ lat: 33.2, lng: -87.5 })).toBe('https://www.google.com/maps/search/truck+stop/@33.20000,-87.50000,11z');
    expect(buildMapsAreaSearch(null)).toBeNull();
    expect(buildParkingHandoff({ lat: null, lng: 1 }, 'googleMaps')).toBeNull();
  });
});
