// ============================================================================
// LogbookAI — TRUCK-STOP DISCOVERY provider abstraction.
// ----------------------------------------------------------------------------
// Separate concern from parkingProvider.js (which only builds the Trucker
// Path deep-link for a live parking CHECK). This module answers a different
// question: "which real, named truck stops actually exist near the route
// point where the HOS engine says a stop is needed?" — using only supported,
// public data. Today that's OpenStreetMap/Overpass, reached through the
// truckStopSearch backend function (base44/functions/truckStopSearch/entry.ts).
// No scraping of Trucker Path or any private/undocumented endpoint.
//
//   Route + HOS  →  planTripStops() picks the mile  →  findTruckStopsNearStop()
//   asks a supported POI source what's really there  →  rankTruckStops() /
//   pickTopStopsForType() decide which 2-3 are worth showing.
//
// HOS decides WHEN/roughly WHERE (complianceStop.js). This module NEVER
// moves that point — it only orders and filters real POIs found near it,
// favoring minimal detour over brand preference, and it never fabricates
// live parking or fuel-price data: only tags a real data source actually set
// are ever surfaced.
//
// A second discovery provider (another POI API, or an in-house truck-stop
// database) only needs to expose the same POI shape — { name, lat, lng,
// has_fuel, has_parking_tag, is_named_truck_stop, off_route_mi,
// distance_from_stop_mi } — and be wired in here; Trip.jsx never changes.
// ============================================================================

import { base44 } from '@/api/base44Client';

// Fetches candidate truck-stop POIs near a specific mile along the real
// route (see truckStopSearch/entry.ts — currently backed by OpenStreetMap's
// public Overpass API). Returns the raw response; call rankTruckStops() to
// order/filter it before showing anything to the driver.
export async function findTruckStopsNearStop({ origin, destination, targetMiles, radiusMiles = 12 } = {}) {
  const res = await base44.functions.invoke('truckStopSearch', {
    origin, destination, target_miles: targetMiles, radius_miles: radiusMiles,
  });
  return res?.data || res;
}

// Ranking, per product spec — in priority order:
//   1. proximity to the route (off_route_mi)          — primary sort key
//   2. closeness to the required HOS stop point        — tiebreaker
//   3. minimal detour                                   — hard bound via maxDetourMiles
//   4. truck suitability (named chain / hgv tag / etc.) — tiebreaker
//   5/6. parking / fuel availability, if the source has the tag           — folds into suitability
// A POI requiring a large backtrack is never preferred just for being a
// familiar/preferred chain — maxDetourMiles is only relaxed when NOTHING
// found fits within it (better to show a farther real option than none).
export function rankTruckStops(pois, { maxDetourMiles = 5 } = {}) {
  if (!Array.isArray(pois)) return [];
  const scored = pois.map((p) => ({
    ...p,
    suitabilityScore: (p.is_named_truck_stop ? 2 : 0) + (p.has_fuel ? 1 : 0) + (p.has_parking_tag ? 1 : 0),
  }));
  const withinDetour = scored.filter((p) => (p.off_route_mi ?? Infinity) <= maxDetourMiles);
  const pool = withinDetour.length ? withinDetour : scored;
  return [...pool].sort((a, b) =>
    (a.off_route_mi ?? Infinity) - (b.off_route_mi ?? Infinity) ||
    (a.distance_from_stop_mi ?? Infinity) - (b.distance_from_stop_mi ?? Infinity) ||
    (b.suitabilityScore - a.suitabilityScore)
  );
}

// Whether a given real truck stop is a practical fit for each stop purpose.
// A bare fuel pump island with no truck parking is a poor fit for an
// overnight rest even if it happens to be the closest thing to the road.
export function classifyFit(poi) {
  const isFullStop = !!(poi?.is_named_truck_stop || (poi?.has_fuel && poi?.has_parking_tag));
  return {
    thirtyMinBreak: true, // any real fuel/service-area POI works for a short break
    fuelPlusBreak: !!poi?.has_fuel,
    tenHourRest: isFullStop,
  };
}

// Picks the 2-3 options worth showing for a given HOS stop type. For an
// overnight rest/restart, full-service truck stops (real parking, per OSM
// tags) are prioritized ahead of a fuel-only stop even if slightly farther,
// since a small fuel-only pump island is a poor overnight fit — but ranking
// order (route proximity first) is preserved within each group, so this
// never reaches past a bounded detour just to prefer a chain.
export function pickTopStopsForType(rankedPois, stopType, count = 3) {
  if (!Array.isArray(rankedPois) || !rankedPois.length) return [];
  if (stopType !== 'rest' && stopType !== 'restart') return rankedPois.slice(0, count);
  const full = rankedPois.filter((p) => classifyFit(p).tenHourRest);
  const rest = rankedPois.filter((p) => !classifyFit(p).tenHourRest);
  return [...full, ...rest].slice(0, count);
}

// Pure helper: builds a Planned Stops entry from a specific, real truck stop
// the driver picked — never a fabricated location. Distinct from the
// existing generic "Add" (mileage-only) path in Trip.jsx, which stays
// available for when the driver doesn't want a specific chain.
export function buildPlannedStopFromTruckStop(hosStop, poi, addType) {
  const name = poi?.name || 'Truck stop';
  const detour = Number.isFinite(poi?.off_route_mi) ? ` (~${poi.off_route_mi.toFixed(1)} mi off route)` : '';
  const cityState = [poi?.city, poi?.state].filter(Boolean).join(', ');
  return {
    type: addType,
    city: cityState,
    note: `${name}${detour} — ${hosStop?.reason || ''}. Planning suggestion — not yet logged.`,
  };
}

// ============================================================================
// ROUTE-WIDE TRUCK-STOP SEARCH (one lookup per trip, not one per stop).
// ----------------------------------------------------------------------------
// The per-stop lookup above calls the backend once per HOS stop, and each call
// re-geocodes, re-routes and queries Overpass: a 3-stop trip fired ~20 public
// map requests in a few seconds, and the public Overpass server often timed out
// or answered 502, so drivers saw "no truck stops found". This path asks
// OpenStreetMap ONCE for truck stops along the whole route corridor (with a
// timeout and mirror fallback), from the driver's own device so requests don't
// pile up on one server IP. HOS still decides WHERE a stop is needed; this only
// lists REAL, tagged truck stops in the miles BEFORE that point.
// ============================================================================

export const OVERPASS_ENDPOINTS = Object.freeze([
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]);

// US truck-stop chains. Used to recognise real truck stops in OSM data and to
// mark them suitable for an overnight rest, never to invent a location.
export const TRUCK_STOP_BRAND_RE = /pilot|flying\s*j|love'?s|\bta\b|travel\s*centers?\s*of\s*america|travelcenters|petro\b|road\s*ranger|rip\s*griffin|kwik\s*trip|sapp\s*bros|bosselman|ambest|am\s*best|stuckey|town\s*pump|maverik|buc-?ee/i;
const TRUCK_STOP_BRAND_PATTERN = 'Pilot|Flying J|Love.s|Loves|TA |TravelCenters|Petro|Road Ranger|Rip Griffin|Kwik Trip|Sapp Bros|Bosselman|AMBEST|Stuckey|Town Pump|Maverik|Buc-ee';

const R_MI = 3958.8;
const toRad = (x) => (x * Math.PI) / 180;

// Great-circle miles between two [lon, lat] points.
export function havMi(a, b) {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Cumulative route miles at each [lon, lat] vertex of the route line.
export function routeMileIndex(geometry) {
  const g = Array.isArray(geometry) ? geometry : [];
  const cum = new Array(g.length).fill(0);
  for (let i = 1; i < g.length; i++) cum[i] = cum[i - 1] + havMi(g[i - 1], g[i]);
  return cum;
}

// Real point on the route line at `mile` (linear between vertices), or null.
export function pointAtRouteMile(geometry, mile) {
  const g = Array.isArray(geometry) ? geometry : [];
  if (g.length < 2 || !Number.isFinite(mile)) return null;
  const cum = routeMileIndex(g);
  const m = Math.max(0, Math.min(mile, cum[cum.length - 1]));
  for (let i = 1; i < g.length; i++) {
    if (cum[i] >= m) {
      const seg = cum[i] - cum[i - 1];
      const f = seg > 0 ? (m - cum[i - 1]) / seg : 0;
      return { lng: g[i - 1][0] + f * (g[i][0] - g[i - 1][0]), lat: g[i - 1][1] + f * (g[i][1] - g[i - 1][1]) };
    }
  }
  const last = g[g.length - 1];
  return { lng: last[0], lat: last[1] };
}

// Evenly spaced corridor points (by distance) so the Overpass query stays small.
export function sampleCorridor(geometry, maxPoints = 120) {
  const g = Array.isArray(geometry) ? geometry.filter((c) => Array.isArray(c) && c.length >= 2) : [];
  if (g.length <= maxPoints) return g;
  const cum = routeMileIndex(g);
  const total = cum[cum.length - 1];
  const out = [g[0]];
  let j = 1;
  for (let k = 1; k < maxPoints - 1; k++) {
    const target = (total * k) / (maxPoints - 1);
    while (j < g.length - 1 && cum[j] < target) j++;
    out.push(g[j]);
  }
  out.push(g[g.length - 1]);
  return out;
}

// One Overpass query for truck stops within `radiusMiles` of the whole route.
export function buildCorridorQuery(corridor, radiusMiles = 2) {
  const r = Math.round(radiusMiles * 1609.344);
  const line = corridor.map(([lon, lat]) => `${lat.toFixed(5)},${lon.toFixed(5)}`).join(',');
  const a = `(around:${r},${line})`;
  return '[out:json][timeout:50];(' +
    `nwr${a}["amenity"="fuel"]["hgv"="yes"];` +
    `nwr${a}["amenity"="fuel"]["fuel:HGV_diesel"="yes"];` +
    `nwr${a}["amenity"="fuel"]["brand"~"${TRUCK_STOP_BRAND_PATTERN}",i];` +
    `nwr${a}["amenity"="fuel"]["name"~"${TRUCK_STOP_BRAND_PATTERN}",i];` +
    `nwr${a}["highway"="services"];` +
    `nwr${a}["amenity"="truck_stop"];` +
    ');out center tags;';
}

// Overpass elements -> POIs in the shape rankTruckStops()/classifyFit() use,
// plus `route_mile` (where along the route the stop sits). Unnamed entries are
// dropped (an unnamed pump island is not a useful suggestion).
export function elementsToRoutePois(elements, geometry) {
  const g = Array.isArray(geometry) ? geometry : [];
  if (!Array.isArray(elements) || g.length < 2) return [];
  const cum = routeMileIndex(g);
  const seen = new Set();
  const out = [];
  for (const el of elements) {
    const tags = el?.tags || {};
    const lat = el?.lat ?? el?.center?.lat;
    const lng = el?.lon ?? el?.center?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const name = tags.name || tags.brand || null;
    if (!name) continue;
    const key = `${el.type || ''}${el.id ?? `${lat},${lng}`}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let best = Infinity;
    let idx = 0;
    for (let i = 0; i < g.length; i++) {
      const d = havMi([lng, lat], g[i]);
      if (d < best) { best = d; idx = i; }
    }
    const brandHit = TRUCK_STOP_BRAND_RE.test(`${tags.brand || ''} ${tags.name || ''}`);
    out.push({
      name,
      lat, lng,
      city: tags['addr:city'] || null,
      state: tags['addr:state'] || null,
      has_fuel: tags.amenity === 'fuel' || tags.fuel === 'yes' || !!tags['fuel:diesel'] || !!tags['fuel:HGV_diesel'],
      has_parking_tag: tags.hgv === 'yes' || tags.truck === 'yes' || tags['parking:hgv'] === 'yes' || tags.amenity === 'truck_stop',
      is_named_truck_stop: brandHit || tags.amenity === 'truck_stop' || tags.highway === 'services' || tags.hgv === 'yes' || tags['fuel:HGV_diesel'] === 'yes',
      off_route_mi: best,
      route_mile: cum[idx],
      osm_id: el.id ?? null,
    });
  }
  return out.sort((a, b) => a.route_mile - b.route_mile);
}

// Up to `count` real truck stops for one HOS stop: only places in the
// `windowMiles` BEFORE the stop point (so the driver reaches one before the
// limiting clock runs out), within a small detour. `before_stop_mi` says how
// far before the limit point each option is. Overnight stops prefer full
// truck stops (classifyFit), then the one closest to the limit point.
export function pickStopOptions(routePois, stop, { windowMiles = 80, maxDetourMiles = 3, count = 3 } = {}) {
  if (!Array.isArray(routePois) || !stop || !Number.isFinite(stop.mile)) return [];
  const inWindow = routePois
    .filter((p) => p.route_mile <= stop.mile + 1 && p.route_mile >= stop.mile - windowMiles)
    .filter((p) => (p.off_route_mi ?? Infinity) <= maxDetourMiles)
    .map((p) => ({ ...p, before_stop_mi: Math.max(0, stop.mile - p.route_mile), distance_from_stop_mi: Math.abs(stop.mile - p.route_mile) }));
  const closestFirst = (a, b) => a.before_stop_mi - b.before_stop_mi || a.off_route_mi - b.off_route_mi;
  if (stop.type === 'rest' || stop.type === 'restart') {
    const full = inWindow.filter((p) => classifyFit(p).tenHourRest).sort(closestFirst);
    const other = inWindow.filter((p) => !classifyFit(p).tenHourRest).sort(closestFirst);
    return [...full, ...other].slice(0, count);
  }
  return inWindow.sort(closestFirst).slice(0, count);
}

// ---------------------------------------------------------------------------
// BUILT-IN TRUCK STOP LIST (primary source). src/data/truckStops.json holds
// real US truck stops (Pilot/Flying J, Love's, TA/Petro, Road Ranger, ...)
// from the chains' own store locators via All The Places (CC0); rebuild it
// with scripts/build-truck-stops.mjs. Matching a route against it is instant
// and needs no network, so suggestions don't disappear when a free public map
// server is busy. Live OSM search stays as a fallback.
// ---------------------------------------------------------------------------

// Built-in list entries {n,b,c,s,a,o} -> POIs (same shape as above) within
// `maxOffRouteMiles` of the route line, each with its `route_mile`.
export function datasetToRoutePois(stops, geometry, { maxOffRouteMiles = 3 } = {}) {
  const g = Array.isArray(geometry) ? geometry : [];
  if (!Array.isArray(stops) || g.length < 2) return [];
  const pad = maxOffRouteMiles / 50 + 0.05; // degrees
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const [lng, lat] of g) {
    if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng; if (lng > maxLng) maxLng = lng;
  }
  const cum = routeMileIndex(g);
  const out = [];
  for (const s of stops) {
    const lat = s?.a, lng = s?.o;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < minLat - pad || lat > maxLat + pad || lng < minLng - pad || lng > maxLng + pad) continue;
    let best = Infinity, idx = 0;
    for (let i = 0; i < g.length; i++) {
      const d = havMi([lng, lat], g[i]);
      if (d < best) { best = d; idx = i; }
    }
    if (best > maxOffRouteMiles) continue;
    out.push({
      name: s.n,
      brand: s.b || null,
      lat, lng,
      city: s.c || null,
      state: s.s || null,
      has_fuel: true,
      has_parking_tag: true,          // chain travel centers with truck parking
      is_named_truck_stop: true,
      off_route_mi: best,
      route_mile: cum[idx],
      osm_id: null,
      source: 'built_in',
    });
  }
  return out.sort((a, b) => a.route_mile - b.route_mile);
}

let builtInPromise = null;
// Lazy-loads the built-in list (kept out of the main bundle).
export function loadBuiltInTruckStops() {
  if (!builtInPromise) {
    builtInPromise = import('@/data/truckStops.json')
      .then((m) => (m.default || m).stops || [])
      .catch(() => { builtInPromise = null; return []; });
  }
  return builtInPromise;
}

// Truck stops along a route: built-in list first (instant, offline); only if
// it has nothing near the route at all, fall back to the live OSM search.
export async function findRouteTruckStops(geometry, opts = {}) {
  const { loadBuiltIn = loadBuiltInTruckStops, live = fetchRouteTruckStops } = opts;
  const stops = await loadBuiltIn();
  const builtIn = datasetToRoutePois(stops, geometry);
  if (builtIn.length) return { pois: builtIn, error: null, source: 'built_in' };
  const res = await live(geometry, opts);
  return { pois: res.pois || [], error: res.error || null, source: res.error ? null : 'live' };
}

const corridorCache = new Map();

// Fetches truck stops along the route ONCE (cached per route), trying each
// Overpass mirror with a timeout. Never throws; on failure returns
// { pois: [], error } so the page can offer a retry, never fabricated data.
export async function fetchRouteTruckStops(geometry, {
  fetchImpl = (typeof fetch !== 'undefined' ? fetch : null),
  timeoutMs = 25000,
  endpoints = OVERPASS_ENDPOINTS,
  useCache = true,
} = {}) {
  const g = Array.isArray(geometry) ? geometry : [];
  if (g.length < 2 || !fetchImpl) return { pois: [], error: 'no_route' };
  const key = `${g.length}:${g[0]}:${g[g.length - 1]}:${g[Math.floor(g.length / 2)]}`;
  if (useCache && corridorCache.has(key)) return corridorCache.get(key);
  const body = 'data=' + encodeURIComponent(buildCorridorQuery(sampleCorridor(g)));
  let lastError = 'unavailable';
  for (const url of endpoints) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: ctrl?.signal,
      });
      if (!res.ok) { lastError = `http_${res.status}`; continue; }
      const json = await res.json();
      const result = { pois: elementsToRoutePois(json?.elements || [], g), error: null, source: url };
      if (useCache) corridorCache.set(key, result);
      return result;
    } catch (e) {
      lastError = e?.name === 'AbortError' ? 'timeout' : 'network';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return { pois: [], error: lastError };
}
