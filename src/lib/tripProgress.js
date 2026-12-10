// ============================================================================
// LogbookAI — LIVE TRIP PROGRESS (planning aid only, deterministic, no AI).
// ----------------------------------------------------------------------------
// While a trip is active, the driver's GPS position is placed on the saved
// route line to show how far along the trip they are, what is left, and which
// planned stop comes next. Nothing here writes a DutyStatusEvent: progress is
// a display, the logbook is still written only by the driver
// (timelineWriter.js).
// ============================================================================

import { havMi, routeMileIndex } from './truckStopProvider';

const H = 3600000;
const toRad = (d) => (d * Math.PI) / 180;

// Parse a saved route line (JSON string or array of [lon, lat]). Returns null
// when there is no usable line.
export function parseRouteGeometry(value) {
  let g = value;
  if (typeof g === 'string') {
    try { g = JSON.parse(g); } catch { return null; }
  }
  if (!Array.isArray(g)) return null;
  const clean = g.filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  return clean.length >= 2 ? clean : null;
}

// Closest point on segment a-b to p, all [lon, lat]. Uses a local flat
// projection (fine for the few-mile segments of a simplified route line).
function projectOnSegment(p, a, b) {
  const kx = Math.cos(toRad(p[1]));
  const ax = a[0] * kx, ay = a[1], bx = b[0] * kx, by = b[1], px = p[0] * kx, py = p[1];
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return { t, point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] };
}

// Places a GPS position on the route: route mile reached (scaled to the
// trip's road miles) and how far off the route line the driver is.
/**
 * @param {Array<[number, number]>} geometry route line as [lon, lat]
 * @param {{ lat: number, lng: number }} position
 * @param {number} [totalMiles] the trip's road miles (route line miles are scaled to it)
 */
export function locateOnRoute(geometry, position, totalMiles) {
  const g = parseRouteGeometry(geometry);
  if (!g || !position || !Number.isFinite(position.lat) || !Number.isFinite(position.lng)) return null;
  const p = [position.lng, position.lat];
  const cum = routeMileIndex(g);
  const lineMiles = cum[cum.length - 1];
  let best = null;
  for (let i = 1; i < g.length; i++) {
    const { t, point } = projectOnSegment(p, g[i - 1], g[i]);
    const off = havMi(p, point);
    if (!best || off < best.off) best = { off, mile: cum[i - 1] + (cum[i] - cum[i - 1]) * t };
  }
  const scale = Number.isFinite(totalMiles) && totalMiles > 0 && lineMiles > 0 ? totalMiles / lineMiles : 1;
  const tripMiles = lineMiles * scale;
  const mile = Math.max(0, Math.min(tripMiles, best.mile * scale));
  return {
    mile,
    offRouteMiles: best.off,
    totalMiles: tripMiles,
    remainingMiles: Math.max(0, tripMiles - mile),
    fraction: tripMiles > 0 ? mile / tripMiles : 0,
  };
}

// More than this far from the route line counts as "off the planned route".
export const OFF_ROUTE_MILES = 5;

const DEFAULT_STOP_HOURS = { break: 0.5, rest: 10, restart: 34, fuel: 1 / 3 };

// Planned stops still ahead of `mile` (saved TripStop rows or planner stops;
// pickup/delivery excluded), nearest first.
export function stopsAhead(stops, mile) {
  return (stops || [])
    .map((s) => ({ ...s, type: s.type || s.stop_type }))
    .filter((s) => s && Number.isFinite(s.mile) && s.type !== 'pickup' && s.type !== 'delivery' && s.mile > mile + 0.5)
    .sort((a, b) => a.mile - b.mile);
}

// The live progress summary shown on the active trip card.
/**
 * @param {{ geometry?: any, position?: { lat: number, lng: number }|null, totalMiles?: number, mph?: number, stops?: any[], now?: Date, driveRemainingHours?: number|null }} [opts]
 */
export function buildTripProgress({ geometry, position, totalMiles, mph = 55, stops = [], now = new Date(), driveRemainingHours = null } = {}) {
  const loc = locateOnRoute(geometry, position, totalMiles);
  if (!loc) return null;
  const ahead = stopsAhead(stops, loc.mile);
  const next = ahead[0] || null;
  const stopHoursLeft = ahead.reduce((sum, s) => {
    const d = Number.isFinite(s.duration_hours) ? s.duration_hours : (Number.isFinite(s.durationHours) ? s.durationHours : DEFAULT_STOP_HOURS[s.type] ?? 0);
    return sum + d;
  }, 0);
  const driveHoursLeft = mph > 0 ? loc.remainingMiles / mph : null;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const eta = driveHoursLeft != null ? new Date(nowMs + (driveHoursLeft + stopHoursLeft) * H) : null;
  const milesToNext = next ? next.mile - loc.mile : null;
  // Whether the driver's own remaining driving time reaches the next sleep
  // stop. Only when current clocks are known (null otherwise — never guessed).
  const canDriveMiles = Number.isFinite(driveRemainingHours) && mph > 0 ? driveRemainingHours * mph : null;
  return {
    ...loc,
    offRoute: loc.offRouteMiles > OFF_ROUTE_MILES,
    percent: Math.round(loc.fraction * 100),
    next,
    milesToNext,
    hoursToNext: next && mph > 0 ? milesToNext / mph : null,
    stopsAhead: ahead,
    eta,
    canDriveMiles,
    nextStopOutOfReach: next != null && canDriveMiles != null && (next.type === 'rest' || next.type === 'restart') && milesToNext > canDriveMiles,
  };
}

// Google Maps driving directions to the delivery (opens the Maps app on a phone).
export function buildDirectionsUrl(destination) {
  if (!destination) return null;
  if (Number.isFinite(destination.lat) && Number.isFinite(destination.lng)) {
    return `https://www.google.com/maps/dir/?api=1&destination=${destination.lat.toFixed(6)}%2C${destination.lng.toFixed(6)}&travelmode=driving`;
  }
  const text = [destination.city, destination.state].filter(Boolean).join(', ');
  return text ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(text)}&travelmode=driving` : null;
}
