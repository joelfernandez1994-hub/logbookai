// ============================================================================
// LogbookAI — TRIP PLANNER ITINERARY (planning only, deterministic, no AI).
// ----------------------------------------------------------------------------
// Turns the HOS-derived route stops that planTripStops() already produces
// (complianceStop.js) into a TIMED itinerary: when the driver departs, when
// each break / rest / fuel stop starts and ends, and when they arrive — then
// checks that arrival against the delivery appointment.
//
// Nothing here writes a DutyStatusEvent or claims to be an official RODS
// entry. Every time shown is a planning estimate at the driver's planning
// speed profile; the driver logs what actually happens when it happens.
//
// projectHosAtDeparture() is a deliberately simple PLANNING projection of the
// canonical clocks computed by hosEngine.computeHOS() forward to a later
// departure time, assuming the driver is off duty until then. It does not
// replace or re-derive any HOS rule for the stored log.
// ============================================================================

const H = 3600000;

// Default dwell time per stop type when a stop does not carry its own.
export const STOP_DURATION_HOURS = Object.freeze({
  break: 0.5,
  rest: 10,
  restart: 34,
  fuel: 1 / 3,
});

const toMs = (d) => {
  if (d == null || d === '') return null;
  const ms = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isFinite(ms) ? ms : null;
};

// ---------------------------------------------------------------------------
// Time zone helpers for <input type="datetime-local"> values. The trip form
// is interpreted in the driver's LOG time zone (carrier home terminal), the
// same zone every other LogbookAI time is shown in — not the browser's zone.
// ---------------------------------------------------------------------------
function tzOffsetMs(date, timezone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const map = {};
  dtf.formatToParts(date).forEach((p) => { if (p.type !== 'literal') map[p.type] = p.value; });
  const hour = map.hour === '24' ? 0 : Number(map.hour);
  const asIfUtc = Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), hour, Number(map.minute), Number(map.second));
  return asIfUtc - date.getTime();
}

// 'YYYY-MM-DDTHH:mm' in `timezone` -> Date (or null if empty/invalid).
export function zonedInputToDate(value, timezone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const guess = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  if (!timezone) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  let ms = guess - tzOffsetMs(new Date(guess), timezone);
  // Re-check once so a DST boundary between the guess and the answer resolves.
  const corrected = guess - tzOffsetMs(new Date(ms), timezone);
  if (corrected !== ms) ms = corrected;
  return new Date(ms);
}

// Date -> 'YYYY-MM-DDTHH:mm' in `timezone` (for loading a saved trip back
// into the form). Empty string for a missing/invalid date.
export function dateToZonedInput(date, timezone) {
  const ms = toMs(date);
  if (ms == null) return '';
  const parts = {};
  new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || undefined, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms)).forEach((p) => { if (p.type !== 'literal') parts[p.type] = p.value; });
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}`;
}

// ---------------------------------------------------------------------------
// Departure time. The trip departs from pickup at the pickup appointment, or
// now when no (future) appointment is set — but never before a rest the HOS
// engine says is required before driving (departureRestRequirement()).
// ---------------------------------------------------------------------------
/**
 * @param {{ now?: Date, pickupAt?: Date|string|null, departureRest?: { required?: boolean, hours?: number|null }|null }} [opts]
 */
export function resolveDeparture({ now = new Date(), pickupAt = null, departureRest = null } = {}) {
  const nowMs = toMs(now) ?? Date.now();
  const restHours = departureRest?.required && Number.isFinite(departureRest.hours) ? departureRest.hours : 0;
  const earliestMs = nowMs + restHours * H;
  const pickupMs = toMs(pickupAt);
  const departMs = pickupMs != null ? Math.max(pickupMs, earliestMs) : earliestMs;
  return {
    departAt: new Date(departMs),
    gapHours: (departMs - nowMs) / H,
    restBeforeDepartHours: restHours,
    pickupInPast: pickupMs != null && pickupMs < nowMs,
    delayedByRest: restHours > 0 && (pickupMs == null || departMs > pickupMs),
  };
}

// Projects the canonical remaining clocks forward to departure, assuming the
// driver is off duty from now until then:
//   >= 34h off  -> 34-hour restart: fresh day AND full cycle.
//   >= 10h off  -> 10-hour reset: fresh 11h / 14h / 8h-to-break; cycle kept.
//   <  10h off  -> the 14-hour window keeps running through the gap; 30+ min
//                  off duty satisfies the 30-minute break; driving unchanged.
// An unknown cycle (null) stays unknown — never assumed full.
export function projectHosAtDeparture(basis, gapHours, cycleType = '70_8') {
  if (!basis) return null;
  const gap = Math.max(0, Number(gapHours) || 0);
  const fullCycle = cycleType === '60_7' ? 60 : 70;
  const cycleNow = Number.isFinite(basis.cycle?.cycleRemainingHours) ? basis.cycle.cycleRemainingHours : null;
  const fresh = {
    break30: { remainingBeforeBreakMs: 8 * H, drivingAccumulatedMs: 0, breakRequired: false },
    driving: { drivingRemainingMs: 11 * H },
    window14: { remainingMs: 14 * H },
  };
  if (gap >= 34) return { ...fresh, cycle: { cycleRemainingHours: cycleNow == null ? null : fullCycle } };
  if (gap >= 10) return { ...fresh, cycle: { cycleRemainingHours: cycleNow } };

  const breakSatisfied = gap >= 0.5;
  return {
    break30: breakSatisfied
      ? { remainingBeforeBreakMs: 8 * H, drivingAccumulatedMs: 0, breakRequired: false }
      : { ...(basis.break30 || {}) },
    driving: { drivingRemainingMs: Math.max(0, basis.driving?.drivingRemainingMs ?? 0) },
    window14: { remainingMs: Math.max(0, (basis.window14?.remainingMs ?? 0) - gap * H) },
    cycle: { cycleRemainingHours: cycleNow },
  };
}

// ---------------------------------------------------------------------------
// Timed itinerary. `stops` are planTripStops()/withFuelOpportunities() output
// ({ type, mile, durationHours?, reason, city?, state?, verified? }). Driving
// time between stops uses the same planning mph the stop miles came from.
// ---------------------------------------------------------------------------
/**
 * @param {{ departAt?: Date|string|null, totalMiles?: number, mph?: number, stops?: any[], restBefore?: { from: Date|string, hours: number }|null }} [opts]
 */
export function buildItinerary({ departAt, totalMiles, mph, stops = [], restBefore = null } = {}) {
  const startMs = toMs(departAt);
  if (startMs == null || !(totalMiles > 0) || !(mph > 0)) return null;

  const steps = [];
  if (restBefore && restBefore.hours > 0 && toMs(restBefore.from) != null) {
    steps.push({ kind: 'rest_before', start: new Date(toMs(restBefore.from)), end: new Date(startMs), hours: restBefore.hours });
  }
  steps.push({ kind: 'depart', at: new Date(startMs), mile: 0 });

  const ordered = (stops || [])
    .filter((s) => Number.isFinite(s?.mile) && s.mile > 0 && s.mile < totalMiles)
    .sort((a, b) => a.mile - b.mile);

  let t = startMs;
  let mile = 0;
  let drivingHours = 0;
  const pushDrive = (toMile) => {
    const miles = toMile - mile;
    if (miles <= 0) return;
    const hours = miles / mph;
    steps.push({ kind: 'drive', start: new Date(t), end: new Date(t + hours * H), startMile: mile, endMile: toMile, miles, hours });
    t += hours * H;
    drivingHours += hours;
    mile = toMile;
  };

  for (const s of ordered) {
    pushDrive(s.mile);
    const dur = Number.isFinite(s.durationHours) ? s.durationHours : (STOP_DURATION_HOURS[s.type] ?? 0);
    steps.push({
      kind: 'stop', type: s.type, mile: s.mile, reason: s.reason || '',
      city: s.city || '', state: s.state || '', verified: !!s.verified,
      arriveAt: new Date(t), departAt: new Date(t + dur * H), durationHours: dur,
    });
    t += dur * H;
  }
  pushDrive(totalMiles);
  steps.push({ kind: 'arrive', at: new Date(t), mile: totalMiles });

  return {
    steps,
    departAt: new Date(startMs),
    arriveAt: new Date(t),
    drivingHours,
    totalHours: (t - startMs) / H,
    stopCount: ordered.length,
  };
}

// Planned arrival time at a given route mile (for saving stop ETAs).
export function timeAtMile(itinerary, mile) {
  if (!itinerary || !Number.isFinite(mile)) return null;
  for (const step of itinerary.steps) {
    if (step.kind === 'stop' && Math.abs(step.mile - mile) < 0.5) return step.arriveAt;
    if (step.kind === 'drive' && mile >= step.startMile && mile <= step.endMile) {
      const frac = step.miles > 0 ? (mile - step.startMile) / step.miles : 0;
      return new Date(step.start.getTime() + frac * step.hours * H);
    }
  }
  return mile <= 0 ? itinerary.departAt : (mile >= itinerary.steps[itinerary.steps.length - 1].mile ? itinerary.arriveAt : null);
}

// Delivery appointment check: 'none' (no appointment), 'on_time' or 'late',
// with the margin in hours (positive = early, negative = late).
export function checkDeliveryAppointment(arriveAt, deliveryAt) {
  const a = toMs(arriveAt);
  const d = toMs(deliveryAt);
  if (a == null || d == null) return { status: 'none', marginHours: null };
  const marginHours = (d - a) / H;
  return { status: marginHours >= 0 ? 'on_time' : 'late', marginHours };
}

// "Dallas, TX" -> { city: 'Dallas', state: 'TX' }. A trailing 2-letter part
// is the state; anything else stays in city. Never invents a value.
export function parseCityState(text) {
  const parts = String(text || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { city: '', state: '' };
  const last = parts[parts.length - 1];
  if (parts.length > 1 && /^[A-Za-z]{2}$/.test(last)) {
    return { city: parts.slice(0, -1).join(', '), state: last.toUpperCase() };
  }
  return { city: parts.join(', '), state: '' };
}

const STOP_TYPE_FOR_RECORD = { fuel: 'fuel', rest: 'rest', restart: 'rest', break: 'break' };

// TripStop rows for a saved trip: pickup, the driver's planned stops (in route
// order when their mile is known), then delivery. Planned ETAs come from the
// itinerary where a stop's route mile is known; otherwise left empty.
/**
 * @param {{ tripId?: string, pickup?: { city?: string, state?: string }, delivery?: { city?: string, state?: string }, pickupAt?: Date|string|null, deliveryAt?: Date|string|null, stops?: any[], itinerary?: any }} [opts]
 */
export function buildTripStopRecords({ tripId, pickup, delivery, pickupAt = null, deliveryAt = null, stops = [], itinerary = null } = {}) {
  const withIndex = (stops || []).map((s, i) => ({ s, i }));
  withIndex.sort((a, b) => {
    const am = Number.isFinite(a.s.mile) ? a.s.mile : Infinity;
    const bm = Number.isFinite(b.s.mile) ? b.s.mile : Infinity;
    return am === bm ? a.i - b.i : am - bm;
  });

  const iso = (d) => (toMs(d) != null ? new Date(toMs(d)).toISOString() : null);
  const rows = [{
    trip_id: tripId, stop_type: 'pickup', sequence: 0, planned: true,
    city: pickup?.city || '', state: pickup?.state || '',
    appointment_time: iso(pickupAt), mile: 0,
  }];
  withIndex.forEach(({ s }, idx) => {
    const { city, state } = parseCityState(s.city);
    const row = {
      trip_id: tripId,
      stop_type: STOP_TYPE_FOR_RECORD[s.type] || 'stop',
      sequence: idx + 1,
      planned: true,
      city, state,
      remark: s.note || '',
      appointment_time: Number.isFinite(s.mile) ? iso(timeAtMile(itinerary, s.mile)) : null,
    };
    if (Number.isFinite(s.mile)) row.mile = Math.round(s.mile);
    if (Number.isFinite(s.durationHours)) row.duration_hours = s.durationHours;
    if (Number.isFinite(s.lat) && Number.isFinite(s.lng)) { row.latitude = s.lat; row.longitude = s.lng; }
    rows.push(row);
  });
  rows.push({
    trip_id: tripId, stop_type: 'delivery', sequence: rows.length, planned: true,
    city: delivery?.city || '', state: delivery?.state || '',
    appointment_time: iso(deliveryAt),
  });
  return rows;
}

// Saved TripStop rows -> the Trip page's editable "Planned Stops" list
// (pickup/delivery are form fields, not list items).
export function tripStopRecordsToPlanned(records = []) {
  return [...(records || [])]
    .filter((r) => r && r.stop_type !== 'pickup' && r.stop_type !== 'delivery')
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
    .map((r) => {
      const item = {
        type: ['fuel', 'rest', 'break'].includes(r.stop_type) ? r.stop_type : 'fuel',
        city: [r.city, r.state].filter(Boolean).join(', '),
        note: r.remark || '',
      };
      if (Number.isFinite(r.mile)) item.mile = r.mile;
      if (Number.isFinite(r.duration_hours)) item.durationHours = r.duration_hours;
      if (Number.isFinite(r.latitude) && Number.isFinite(r.longitude)) { item.lat = r.latitude; item.lng = r.longitude; }
      return item;
    });
}

// Trip lifecycle: planned -> active -> completed. Returns the next status
// for the primary action on a saved trip, or null when there is none.
export function nextTripStatus(status) {
  if (!status || status === 'planned') return 'active';
  if (status === 'active') return 'completed';
  return null;
}

// Downsample a [lon,lat] route line to at most `maxPoints` (always keeping
// both ends) so the map payload stays small on long routes.
export function simplifyLine(coords, maxPoints = 400) {
  const list = Array.isArray(coords) ? coords.filter((c) => Array.isArray(c) && c.length >= 2) : [];
  if (list.length <= maxPoints) return list;
  const step = (list.length - 1) / (maxPoints - 1);
  const out = [];
  for (let i = 0; i < maxPoints; i++) out.push(list[Math.round(i * step)]);
  return out;
}
