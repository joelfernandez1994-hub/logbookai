// ============================================================================
// LogbookAI — TRIP PLAN -> LOGBOOK ("Add to my logbook").
// ----------------------------------------------------------------------------
// Turns a planned trip's itinerary into duty-status entries, starting at the
// time the driver says they LEFT ("I left at 6:00"). The driver reviews the
// entries first and can edit any of them afterwards on the Logs page.
//
// This module only BUILDS the entries. Writing them goes through the canonical
// timelineWriter.insertEventsBatch() (the single DB-write chokepoint), so
// overlaps are resolved by the timeline engine and any day that was already
// certified loses its certification and must be signed again.
// ============================================================================

import { startOfDayInTz, dateKeyInTz } from './hosEngine';
import { parseCityState } from './tripItinerary';

const H = 3600000;

// Duty status and remark for each planned step.
export const STOP_LOG_STATUS = Object.freeze({
  break: { duty_status: 'OFF_DUTY', remark: '30-minute break' },
  rest: { duty_status: 'SLEEPER_BERTH', remark: '10-hour rest' },
  restart: { duty_status: 'OFF_DUTY', remark: '34-hour restart' },
  fuel: { duty_status: 'ON_DUTY', remark: 'Fuel' },
});

const toMs = (d) => {
  if (d == null || d === '') return null;
  const ms = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isFinite(ms) ? ms : null;
};

// Split [startMs, endMs) at each local midnight in `tz`, so every entry sits
// on exactly one log day (certification is per log day).
export function splitAtMidnight(startMs, endMs, tz) {
  const out = [];
  let s = startMs;
  let guard = 0;
  while (s < endMs && guard++ < 60) {
    const dayStart = startOfDayInTz(new Date(s), tz).getTime();
    // Next local midnight: from noon tomorrow back to that day's start (DST-safe).
    const nextMidnight = startOfDayInTz(new Date(dayStart + 36 * H), tz).getTime();
    const e = Math.min(endMs, nextMidnight);
    out.push([s, e]);
    s = e;
  }
  return out;
}

// The location for a planned stop: a named place the driver picked (from the
// Planned Stops list, matched by route mile), else the verified area, else
// nothing — never an invented city.
function stopLocation(step, plannedStops) {
  const near = (plannedStops || []).find((p) => Number.isFinite(p.mile) && Math.abs(p.mile - step.mile) <= 15 && p.city);
  if (near) return { ...parseCityState(near.city), place: near.note || '' };
  if (step.verified && step.city) return { city: step.city, state: step.state || '', place: '' };
  return { city: '', state: '', place: '' };
}

// Build the log entries for a trip.
//   itinerary     buildItinerary() output (planned times)
//   leftAt        when the driver actually left pickup (entries shift to it)
//   plannedStops  the driver's Planned Stops (for named truck-stop locations)
// Returns { events, startAt, endAt, days }.
/**
 * @param {{ itinerary: any, leftAt?: Date|string|null, tz?: string, pickup?: { city?: string, state?: string }, delivery?: { city?: string, state?: string }, plannedStops?: any[], tripId?: string|null }} opts
 */
export function buildTripLogEvents({ itinerary, leftAt = null, tz = 'America/Chicago', pickup = {}, delivery = {}, plannedStops = [], tripId = null }) {
  if (!itinerary || !Array.isArray(itinerary.steps)) return { events: [], startAt: null, endAt: null, days: [] };
  const plannedStart = toMs(itinerary.departAt);
  const start = toMs(leftAt) ?? plannedStart;
  const shift = start - plannedStart;
  const tripLabel = [
    [pickup.city, pickup.state].filter(Boolean).join(', '),
    [delivery.city, delivery.state].filter(Boolean).join(', '),
  ].filter(Boolean).join(' → ');
  const proposalId = `trip:${tripId || 'unsaved'}:${start}`;

  const events = [];
  let here = { city: pickup.city || '', state: pickup.state || '', place: '' };
  const push = (duty_status, sMs, eMs, loc, remark) => {
    if (!(eMs > sMs)) return;
    for (const [a, b] of splitAtMidnight(sMs, eMs, tz)) {
      events.push({
        log_date: dateKeyInTz(new Date(a), tz),
        start_timestamp: new Date(a).toISOString(),
        end_timestamp: new Date(b).toISOString(),
        duty_status,
        city: loc.city || '',
        state: loc.state || '',
        remark: `${remark}${loc.place ? ` · ${loc.place}` : ''}${tripLabel ? ` · Trip ${tripLabel}` : ''}`,
        method_of_creation: 'Manual',
        is_ongoing: false,
        proposal_id: proposalId,
      });
    }
  };

  for (const step of itinerary.steps) {
    if (step.kind === 'drive') {
      push('DRIVING', toMs(step.start) + shift, toMs(step.end) + shift, here,
        `Driving ~${Math.round(step.miles)} mi`);
    } else if (step.kind === 'stop') {
      const meta = STOP_LOG_STATUS[step.type] || STOP_LOG_STATUS.break;
      const loc = stopLocation(step, plannedStops);
      push(meta.duty_status, toMs(step.arriveAt) + shift, toMs(step.departAt) + shift, loc,
        `${meta.remark} (planned, ~mile ${Math.round(step.mile)})`);
      if (loc.city) here = { ...loc, place: '' };
      else here = { city: '', state: '', place: '' };
    }
  }
  const endAt = toMs(itinerary.arriveAt) + shift;
  return {
    events,
    startAt: new Date(start),
    endAt: new Date(endAt),
    days: [...new Set(events.map((e) => e.log_date))],
    proposalId,
  };
}

// Existing log entries the trip would overlap (they would be shortened or
// replaced by the timeline engine). The driver is warned before adding.
export function overlappingEvents(existing, startAt, endAt, now = new Date()) {
  const s = toMs(startAt), e = toMs(endAt);
  if (s == null || e == null) return [];
  const nowMs = toMs(now) ?? Date.now();
  return (existing || []).filter((ev) => {
    if (!ev || !ev.start_timestamp) return false;
    const es = toMs(ev.start_timestamp);
    const ee = ev.end_timestamp ? toMs(ev.end_timestamp) : (ev.is_ongoing ? Math.max(es, nowMs) : es);
    return es < e && ee > s;
  });
}
