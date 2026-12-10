import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useDriverData } from '@/hooks/useDriverData';
import { computeHOS, fmtDur, fmtClock, dateKeyInTz } from '@/lib/hosEngine';
import { whatCanIDo } from '@/lib/logAssistant';
import { truckEtaHours, speedProfileLabel } from '@/lib/proposalValidation';
import { limitingClock, maxDriveMiles, buildComplianceEdits, withFuelOpportunities, planningMph, FRESH_TRIP_HOS_BASIS, normalizeBreakAfterHours } from '@/lib/complianceStop';
import { insertEventsBatch, applyTimelineOps } from '@/lib/timelineWriter';
import { buildTripLogEvents, overlappingEvents } from '@/lib/tripLogbook';
import { upsertPlannedStop, removePlannedStop, updatePlannedStop, dedupePlannedStops, isPlannedStopAdded, samePlannedSlot } from '@/lib/plannedStops';
import TripErrorBoundary from '@/components/trip/TripErrorBoundary';
import LiveTripCard from '@/components/trip/LiveTripCard';
import TripLogbookCard from '@/components/trip/TripLogbookCard';
import {
  zonedInputToDate, dateToZonedInput, resolveDeparture, projectHosAtDeparture, buildItinerary,
  checkDeliveryAppointment, buildTripStopRecords, tripStopRecordsToPlanned, nextTripStatus,
} from '@/lib/tripItinerary';
import TripItineraryCard, { fmtWhen } from '@/components/trip/TripItineraryCard';
import TripMap from '@/components/trip/TripMap';
import {
  TRIP_HOS_STATE, PLAN_BASIS, resolveTripHosState, resolvePlanBasis,
  departureRestRequirement, planTripStopsGuarded, buildStopLookupRequest,
} from '@/lib/tripStopPlanning';
import { buildParkingHandoff, buildMapsAreaSearch } from '@/lib/parkingProvider';
import { findRouteTruckStops, pickStopOptions, pointAtRouteMile, classifyFit, buildPlannedStopFromTruckStop } from '@/lib/truckStopProvider';
import { firstEventOfDay, loggedFuelStops, getFuelReceipts } from '@/lib/tripSync';
import { resolvePreferredMph } from '@/lib/mileageSpeed';
import DailyMilesCard from '@/components/DailyMilesCard';
import TimelineGapNotice from '@/components/TimelineGapNotice';
import BottomSelect from '@/components/BottomSelect';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import LocationInput from '@/components/LocationInput';
import { Switch } from '@/components/ui/switch';
import { Map, Clock, Check, Plus, MapPin, AlertTriangle, Sparkles, Moon, RefreshCw, Coffee, BedDouble, Fuel, Trash2, FolderOpen, Play, Flag, FilePlus, BookOpen } from 'lucide-react';

const BREAK_AFTER_KEY = 'logbook_break_after_hours';
const readBreakAfter = () => {
  try { return normalizeBreakAfterHours(localStorage.getItem(BREAK_AFTER_KEY)); } catch { return 8; }
};

// Always render durations as X hr YY min — never raw floating point.
const fmtHM = (h) => {
  if (h == null || isNaN(h)) return '—';
  const totalMin = Math.round(h * 60);
  const hh = Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  return `${hh} hr ${String(mm).padStart(2, '0')} min`;
};
// Labeled row for the structured rest-stop breakdown.
const Row = ({ label, value }) => (
  <div className="flex gap-2">
    <div className="w-28 shrink-0 text-muted-foreground">{label}</div>
    <div className="flex-1 text-card-foreground">{value}</div>
  </div>
);
// Strip AI/web citation markup, URLs and search brackets from provider notes.
const cleanNotes = (s) => (s || '')
  .replace(/\[+https?:[^\]]*\]+/g, '')
  .replace(/https?:\/\/\S+/g, '')
  .replace(/\[\d+\]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

// "New trip" remounts the planner with a fresh key — a complete, consistent
// reset of the form, estimate, resolved stops and opt-ins in one step.
export default function TripPage() {
  const { t } = useTranslation();
  const [formKey, setFormKey] = useState(0);
  const resetForm = () => setFormKey((k) => k + 1);
  // A render error must never leave the driver on a blank screen: the
  // boundary shows a message with "Try again" (fresh form) instead.
  return (
    <TripErrorBoundary
      resetKey={formKey}
      onReset={resetForm}
      labels={{ title: t('trip.pageErrorTitle'), body: t('trip.pageErrorBody'), retry: t('trip.pageErrorRetry'), reload: t('trip.pageErrorReload') }}
    >
      <Trip key={formKey} onNewTrip={resetForm} />
    </TripErrorBoundary>
  );
}

function Trip({ onNewTrip }) {
  const { t } = useTranslation();
  const { profile, carrier, events, loading, reload } = useDriverData(9);
  const [pickup, setPickup] = useState({ city: '', state: '' });
  const [delivery, setDelivery] = useState({ city: '', state: '' });
  const [pickupTime, setPickupTime] = useState('');
  const [deliveryTime, setDeliveryTime] = useState('');
  const [estimate, setEstimate] = useState(null);
  const [estimating, setEstimating] = useState(false);
  const [stops, setStops] = useState([]);
  const [trips, setTrips] = useState([]);
  const [fuelReceipts, setFuelReceipts] = useState([]);
  const [pickupTouched, setPickupTouched] = useState(false);
  const [stopsTouched, setStopsTouched] = useState(false);
  // Saved-trip management: which saved trip the form is editing (null = new).
  const [editingTripId, setEditingTripId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null); // 'saved' | 'error' | null
  const [busyTripId, setBusyTripId] = useState(null);
  // Driver's chosen 30-minute break point (hours of driving, max 8 by rule).
  const [breakAfterHours, setBreakAfterHours] = useState(readBreakAfter);
  useEffect(() => { try { localStorage.setItem(BREAK_AFTER_KEY, String(breakAfterHours)); } catch { /* storage blocked */ } }, [breakAfterHours]);
  // "Add to my logbook" flow (see TripLogbookCard).
  const [logbook, setLogbook] = useState(null); // { tripId, leftAt, alreadyLoggedAt } | null
  const [logbookAdding, setLogbookAdding] = useState(false);
  const [logbookDone, setLogbookDone] = useState(false);
  const [logbookError, setLogbookError] = useState(null);
  // Planned stops of the ACTIVE trip, for live progress.
  const [activeTripStops, setActiveTripStops] = useState([]);

  const tz =carrier?.home_terminal_timezone || 'America/Chicago';
  const cycleType = carrier?.hos_cycle || '70_8';
  const speedProfile = profile?.trip_planning_speed_profile || 'conservative';
  const now = new Date();
  const todayKey = dateKeyInTz(now, tz);
  const availability = whatCanIDo(events, cycleType, tz, now, profile?.entered_prior_history);
  // REGRESSION FIX: this used to also require `!availability.cycleUnverified`,
  // which silently disabled the ENTIRE stop-suggestion pipeline (auto AND the
  // manual "Suggest a Rest Stop" button) whenever the driver hadn't entered
  // prior cycle history — a common, normal state, not a broken timeline.
  // driveRemainingMs/windowRemainingMs/break30 are all valid independent of
  // cycle verification (see whatCanIDo in logAssistant.js — only
  // cycleRemainingHours becomes null when unverified). Only a genuinely
  // invalid/incomplete timeline (`availability.unavailable`) should block
  // feasibility and stop suggestions.
  const historyComplete = !availability.unavailable && !availability.cycleUnverified;
  const hos = computeHOS(events, cycleType, tz, now, { historyComplete });
  // Current-vs-historical HOS state (see tripStopPlanning.js): a trailing
  // unrecorded interval makes the clocks valid only THROUGH an earlier
  // timestamp, so they can never be presented as current driving eligibility.
  const hosState = resolveTripHosState(availability, hos);
  const [hypotheticalOptIn, setHypotheticalOptIn] = useState(false);
  const planBasis = resolvePlanBasis(hosState.state, hypotheticalOptIn);
  const currentVerified = planBasis === PLAN_BASIS.VERIFIED_NOW;
  const planAllowed = planBasis !== PLAN_BASIS.HIDDEN;
  // Only current clocks are planned against. A hypothetical plan uses the
  // standard fresh-day limits (cycle deliberately unknown), never the
  // historical balances availability happens to still show.
  const stopsHosBasis = currentVerified ? hos : FRESH_TRIP_HOS_BASIS;
  const departureRest = currentVerified ? departureRestRequirement(hos) : { required: false, hours: null, reasons: [] };

  // Departure-aware planning. Pickup/delivery times are entered in the LOG
  // time zone. The trip departs at the pickup appointment (or now), never
  // before a required rest; the canonical clocks are then projected forward
  // to that departure (off duty until then) so feasibility, the HOS stop plan
  // and the itinerary all describe the trip the driver will actually run.
  const pickupAt = zonedInputToDate(pickupTime, tz);
  const deliveryAt = zonedInputToDate(deliveryTime, tz);
  const departure = resolveDeparture({ now, pickupAt, departureRest });
  const departureBasis = projectHosAtDeparture(stopsHosBasis, departure.gapHours, cycleType);

  useEffect(() => { getFuelReceipts(30).then(setFuelReceipts); }, []);
  useEffect(() => {
    if (pickupTouched) return;
    const first = firstEventOfDay(events, todayKey, tz);
    if (first && first.city) setPickup({ city: first.city, state: first.state || '' });
  }, [events, todayKey, tz, pickupTouched]);
  useEffect(() => {
    if (stopsTouched) return;
    const fs = loggedFuelStops(events, fuelReceipts, todayKey, tz);
    setStops(fs.map(s => ({
      type: 'fuel',
      city: `${s.city}${s.state ? `, ${s.state}` : ''}`,
      note: s.source === 'receipt' ? t('trip.fromFuelReceipt') : t('trip.fromLoggedFuelEvent'),
    })));
  }, [events, fuelReceipts, todayKey, tz, stopsTouched]);

  const [autoAssist, setAutoAssist] = useState(() => localStorage.getItem('logbook_auto_compliance') !== 'false');
  useEffect(() => { localStorage.setItem('logbook_auto_compliance', autoAssist ? 'true' : 'false'); }, [autoAssist]);

  const [stopSugg, setStopSugg] = useState(null);
  const [stopLoading, setStopLoading] = useState(false);
  const [stopError, setStopError] = useState(null);
  const [stopBlocked, setStopBlocked] = useState(null);
  const [edits, setEdits] = useState(null);
  const [applied, setApplied] = useState(false);

  const loadTrips = async () => {
    const list = await base44.entities.Trip.list('-created_date', 20);
    setTrips(list || []);
  };
  useEffect(() => { loadTrips(); }, []);

  // `from`/`to` let Open Trip estimate a saved trip before React state for
  // the form has updated.
  const estimateRoute = async (from = pickup, to = delivery) => {
    setEstimating(true);
    setStopSugg(null); setEdits(null); setApplied(false); setStopError(null);
    try {
      const res = await base44.functions.invoke('tripEstimate', {
        origin: `${from.city}, ${from.state}`,
        destination: `${to.city}, ${to.state}`,
      });
      setEstimate(res.data);
    } catch (e) {
      setEstimate({ error: e.message });
    }
    setEstimating(false);
  };

  const checkFeasibility = () => {
    if (!estimate || !planAllowed || !departureBasis) return null;
    const neededHours = truckEtaHours(estimate, speedProfile) ?? estimate.hours;
    const drivingRemaining = (departureBasis.driving?.drivingRemainingMs ?? 0) / 3600000;
    const windowRemaining = (departureBasis.window14?.remainingMs ?? 0) / 3600000;
    const cycleRemaining = departureBasis.cycle?.cycleRemainingHours;
    // An unknown cycle (hypothetical basis) is not a limit we can check — it
    // must not silently make every trip "not achievable" (null <= x is false).
    const cycleOk = cycleRemaining == null || neededHours <= cycleRemaining;
    const achievable = neededHours <= drivingRemaining && neededHours <= windowRemaining && cycleOk;
    // A long trip that needs a rest on the way is normal, not an error: say
    // which rest it needs (34-hour restart when the cycle is the limit).
    const needsRestart = !cycleOk;
    return { neededHours, drivingRemaining, windowRemaining, cycleRemaining, achievable, needsRestart };
  };
  const feasibility = checkFeasibility();

  // Full-route multi-stop plan (breaks / rests / restarts / fuel) — restored
  // automatic suggestion pipeline. Reuses the SAME canonical HOS numbers
  // already computed above (hos.break30 / hos.driving / hos.window14 /
  // hos.cycle); planTripStops() only converts those hours into route miles —
  // it never recomputes an HOS rule of its own.
  //
  // When the driver's ACTUAL current HOS cannot be verified as of now (an
  // invalid log, or a trailing unrecorded stretch), this does NOT silently
  // produce reachable stops: the plan is hidden until the driver explicitly
  // opts into a hypothetical one, which then uses FRESH_TRIP_HOS_BASIS — the
  // standard property-carrying limits as if starting a fresh, fully-rested
  // day — and is labeled as an assumption (freshHosFallbackNote below). This
  // is still the ONE canonical planTripStops() function; only the input HOS
  // numbers differ, never a second implementation.
  const usingHypotheticalBasis = !!(estimate && !estimate.error && !currentVerified);
  // Reachable stop suggestions require HOS verified AS OF NOW. When it is only
  // verified through an earlier timestamp (or not at all), nothing is planned
  // until the driver explicitly opts into a hypothetical, labeled plan.
  // planTripStopsGuarded() reuses the canonical planTripStops() simulation and
  // only refuses a stop at ~mile 0 (a clock already exhausted at departure) —
  // that becomes an explicit "rest required before departure" state, never a
  // zero-distance lookup against the complianceStop API.
  const routePlan = (estimate && !estimate.error && planAllowed && departureBasis)
    ? planTripStopsGuarded({ hos: departureBasis, profileId: speedProfile, cycleType, totalMiles: estimate.miles, breakAfterHours })
    : { stops: [], departureRest };
  // Fuel range is a separate, non-HOS mileage heuristic — fills in fuel
  // opportunities on long stretches the break/rest cadence alone wouldn't cover.
  // Only once a plan is actually allowed: a hidden plan must not show a
  // fuel-only list, which looks like a finished plan with no break or sleep
  // stop (the HOS stops are empty while the plan is hidden).
  const routeStops = (estimate && !estimate.error && planAllowed)
    ? withFuelOpportunities(routePlan.stops, estimate.miles, 500)
    : [];

  // Real locations along the actual route (never invented) — resolved via the
  // same complianceStop backend already used for the single-stop suggestion
  // below, called once per planned stop mileage.
  const [resolvedStops, setResolvedStops] = useState([]);
  const [resolvingStops, setResolvingStops] = useState(false);
  const [resolveNonce, setResolveNonce] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function resolveLocations() {
      if (!routeStops.length || !pickup.city || !delivery.city) { setResolvedStops([]); return; }
      setResolvingStops(true);
      const originStr = `${pickup.city}, ${pickup.state}`;
      const destStr = `${delivery.city}, ${delivery.state}`;
      const out = [];
      for (const stop of routeStops) {
        if (cancelled) return;
        let city = '', state = '', verified = false, lat = null, lng = null, lookupFailed = false;
        // Never send a zero/negative distance: the API boundary rejects it and
        // there is nothing meaningful to look up. buildStopLookupRequest owns
        // that rule, so the page cannot drift from the backend's own check.
        const request = buildStopLookupRequest({ origin: originStr, destination: destStr, miles: stop.mile });
        if (request.ok) {
          try {
            const res = await base44.functions.invoke('complianceStop', request.payload);
            const s = res?.data || res;
            city = s?.stop_city || ''; state = s?.stop_state || ''; verified = !!s?.verified;
            lat = s?.stop_lat ?? null; lng = s?.stop_lng ?? null;
          } catch (e) { lookupFailed = true; /* leave unresolved — never fabricate a location */ }
        } else {
          lookupFailed = true;
        }
        // Truck-stop options come from ONE route-wide lookup (routeTruckStops
        // below), not a lookup per stop — per-stop calls overloaded the free
        // public map servers and drivers saw no options at all.
        out.push({ ...stop, city, state, verified, lat, lng, lookupFailed });
      }
      if (!cancelled) { setResolvedStops(out); setResolvingStops(false); }
    }
    resolveLocations();
    return () => { cancelled = true; };
  }, [estimate?.miles, planBasis, routeStops.length, resolveNonce, pickup.city, pickup.state, delivery.city, delivery.state]);

  const displayStops = resolvedStops.length === routeStops.length ? resolvedStops : routeStops;

  // Real truck stops along the WHOLE route, found once per route: the built-in
  // list of US truck stops (Pilot/Flying J, Love's, TA/Petro, ...) first —
  // instant and offline — with a live OpenStreetMap search only as fallback.
  // Each HOS stop then shows the options in the miles BEFORE its limit point.
  const [routeTruckStops, setRouteTruckStops] = useState({ status: 'idle', pois: [], error: null });
  const [truckStopNonce, setTruckStopNonce] = useState(0);
  const routeGeometry = Array.isArray(estimate?.geometry) && estimate.geometry.length >= 2 ? estimate.geometry : null;
  useEffect(() => {
    let cancelled = false;
    if (!routeGeometry) { setRouteTruckStops({ status: 'idle', pois: [], error: null }); return undefined; }
    setRouteTruckStops((s) => ({ ...s, status: 'loading', error: null }));
    findRouteTruckStops(routeGeometry).then((res) => {
      if (!cancelled) setRouteTruckStops({ status: res.error ? 'error' : 'ready', pois: res.pois || [], error: res.error });
    });
    return () => { cancelled = true; };
  }, [routeGeometry, truckStopNonce]);

  // Timed itinerary + delivery appointment check (tripItinerary.js). Uses the
  // same planning mph the HOS stop miles were computed with.
  const mph = planningMph(speedProfile);
  const itinerary = (estimate && !estimate.error && planAllowed)
    ? buildItinerary({
      departAt: departure.departAt,
      totalMiles: estimate.miles,
      mph,
      stops: displayStops,
      restBefore: departure.delayedByRest ? { from: now, hours: departure.restBeforeDepartHours } : null,
    })
    : null;
  const appointment = itinerary ? checkDeliveryAppointment(itinerary.arriveAt, deliveryAt) : null;

  const STOP_META = {
    break: { label: t('trip.stopBreakLabel'), icon: Coffee, addType: 'break' },
    rest: { label: t('trip.stopRestLabel'), icon: Moon, addType: 'rest' },
    restart: { label: t('trip.stopRestartLabel'), icon: BedDouble, addType: 'rest' },
    fuel: { label: t('trip.stopFuelLabel'), icon: Fuel, addType: 'fuel' },
  };

  // One planned stop per route stop: Add again does nothing, and picking another
  // truck stop for the same route stop replaces the earlier pick (plannedStops.js).
  const routeStopItem = (stop) => {
    const meta = STOP_META[stop.type] || STOP_META.break;
    return {
      type: meta.addType,
      city: stop.verified && stop.city ? `${stop.city}${stop.state ? `, ${stop.state}` : ''}` : '',
      note: t('trip.routeStopAddedNote', { label: meta.label, mile: Math.round(stop.mile), reason: stop.reason }),
      // Route position + real coordinates (when resolved) so the saved stop
      // gets a planned ETA and a map pin — never a guessed location.
      mile: stop.mile,
      durationHours: stop.durationHours,
      ...(stop.verified && Number.isFinite(stop.lat) && Number.isFinite(stop.lng) ? { lat: stop.lat, lng: stop.lng } : {}),
    };
  };
  const addRouteStopToPlan = (stop) => {
    const item = routeStopItem(stop);
    setStopsTouched(true);
    setStops((prev) => upsertPlannedStop(prev, item));
  };

  // Adds a SPECIFIC, real truck stop the driver picked from the discovery
  // list below — distinct from the generic mileage-only "Add" above, but
  // never a fabricated location: poi always comes from findTruckStopsNearStop
  // (OpenStreetMap/Overpass). Manual Add Stop (the Planned Stops card further
  // down) remains available either way.
  const truckStopItem = (hosStop, poi) => {
    const meta = STOP_META[hosStop.type] || STOP_META.break;
    return {
      ...buildPlannedStopFromTruckStop(hosStop, poi, meta.addType),
      mile: hosStop.mile,
      durationHours: hosStop.durationHours,
      ...(Number.isFinite(poi?.lat) && Number.isFinite(poi?.lng) ? { lat: poi.lat, lng: poi.lng } : {}),
    };
  };
  const addTruckStopToPlan = (hosStop, poi) => {
    const item = truckStopItem(hosStop, poi);
    setStopsTouched(true);
    setStops((prev) => upsertPlannedStop(prev, item));
  };
  const removeStop = (index) => { setStopsTouched(true); setStops((prev) => removePlannedStop(prev, index)); };
  const editStop = (index, patch) => { setStopsTouched(true); setStops((prev) => updatePlannedStop(prev, index, patch)); };

  const fetchComplianceStop = async () => {
    if (!estimate || !pickup.city || !delivery.city || !currentVerified) return;
    setStopError(null); setStopBlocked(null);
    // Zero (or negative) remaining distance is resolved LOCALLY: there is no
    // stop to look up, so the complianceStop API is never called with it.
    const request = buildStopLookupRequest({
      origin: `${pickup.city}, ${pickup.state}`,
      destination: `${delivery.city}, ${delivery.state}`,
      miles: maxDriveMiles(hos, speedProfile),
    });
    if (!request.ok) {
      setStopSugg(null); setEdits(null); setApplied(false);
      setStopBlocked(request.error);
      setStopLoading(false);
      return;
    }
    setStopLoading(true);
    try {
      const res = await base44.functions.invoke('complianceStop', request.payload);
      const s = res?.data || res;
      if (!s || s.error) { setStopError(s?.error || t('trip.noStopFound')); setStopSugg(null); setEdits(null); }
      else {
        setStopSugg(s);
        setEdits(buildComplianceEdits({
          origin: `${pickup.city}, ${pickup.state}`,
          destination: `${delivery.city}, ${delivery.state}`,
          stop: s, hos, profileId: speedProfile, cycleType,
        }));
      }
    } catch (e) { setStopError(e.message); }
    setStopLoading(false);
  };

  useEffect(() => {
    // Single-stop suggestions are current-eligibility only: they are never
    // produced from historical clocks or a hypothetical basis.
    if (currentVerified && autoAssist && estimate && feasibility && !feasibility.achievable && !stopSugg && !stopLoading && !stopError && !stopBlocked) {
      fetchComplianceStop();
    }
    if (!currentVerified || feasibility?.achievable) { setStopSugg(null); setEdits(null); setApplied(false); setStopError(null); setStopBlocked(null); }
  }, [estimate, feasibility?.achievable, autoAssist, currentVerified]);

  const applyEdits = () => {
    if (!edits) return;
    setStopsTouched(true);
    setStops(prev => upsertPlannedStop(prev, {
      type: 'rest', city: edits.stopEvent.city, note: edits.stopEvent.note,
      mile: edits.stopEvent.miles_from_origin, durationHours: edits.restHours,
      ...(stopSugg?.verified && Number.isFinite(stopSugg?.stop_lat) && Number.isFinite(stopSugg?.stop_lng) ? { lat: stopSugg.stop_lat, lng: stopSugg.stop_lng } : {}),
    }));
    setApplied(true);
  };

  // Save (or update) the trip AND its planned stops. Pickup/delivery times are
  // stored as real instants (interpreted in the log time zone); planned
  // departure/arrival come from the itinerary. Trip planning data only —
  // never touches DutyStatusEvent / RODS.
  const saveTrip = async () => {
    setSaving(true); setSaveStatus(null);
    try {
      const data = {
        pickup_city: pickup.city, pickup_state: pickup.state,
        pickup_appointment: pickupAt ? pickupAt.toISOString() : null,
        delivery_city: delivery.city, delivery_state: delivery.state,
        delivery_appointment: deliveryAt ? deliveryAt.toISOString() : null,
        mileage: estimate?.miles, estimated_travel_hours: estimate?.hours,
        estimated_route: estimate?.notes || '',
        is_achievable: feasibility?.achievable,
        feasibility_note: feasibility ? (feasibility.achievable ? 'Likely achievable under current HOS.' : `Needs a ${feasibility.needsRestart ? '34-hour restart' : '10-hour rest'} on the way. Limiting clock: ${feasibility.neededHours > feasibility.drivingRemaining ? '11-hour driving' : feasibility.neededHours > feasibility.windowRemaining ? '14-hour window' : 'cycle'}.`) : '',
        break_after_hours: breakAfterHours,
        ...(routeGeometry ? { route_geometry_json: JSON.stringify(routeGeometry) } : {}),
        ...(Number.isFinite(estimate?.destination_point?.lat) && Number.isFinite(estimate?.destination_point?.lng)
          ? { destination_lat: estimate.destination_point.lat, destination_lng: estimate.destination_point.lng } : {}),
        planned_departure: itinerary ? itinerary.departAt.toISOString() : null,
        estimated_arrival: itinerary ? itinerary.arriveAt.toISOString() : null,
        total_trip_hours: itinerary ? Math.round(itinerary.totalHours * 100) / 100 : null,
        delivery_on_time: appointment && appointment.status !== 'none' ? appointment.status === 'on_time' : null,
      };
      let tripId = editingTripId;
      if (tripId) {
        await base44.entities.Trip.update(tripId, data);
        const old = await base44.entities.TripStop.filter({ trip_id: tripId });
        for (const s of old || []) await base44.entities.TripStop.delete(s.id);
      } else {
        const created = await base44.entities.Trip.create({ ...data, status: 'planned', commodity: '' });
        tripId = created?.id;
        setEditingTripId(tripId || null);
      }
      if (tripId) {
        const rows = buildTripStopRecords({ tripId, pickup, delivery, pickupAt, deliveryAt, stops, itinerary });
        for (const row of rows) await base44.entities.TripStop.create(row);
      }
      setSaveStatus('saved');
    } catch {
      setSaveStatus('error');
    }
    setSaving(false);
    loadTrips();
  };

  // Start a fresh trip form: remount the planner (see TripPage below) so every
  // piece of form/plan state resets together. Saved trips are untouched.
  const newTrip = () => { if (onNewTrip) onNewTrip(); };

  // Load a saved trip (and its planned stops) back into the form, then
  // re-run the route so the itinerary reflects the driver's CURRENT clocks.
  const openTrip = async (trip) => {
    setBusyTripId(trip.id);
    try {
      const from = { city: trip.pickup_city || '', state: trip.pickup_state || '' };
      const to = { city: trip.delivery_city || '', state: trip.delivery_state || '' };
      setPickupTouched(true);
      setPickup(from); setDelivery(to);
      setPickupTime(dateToZonedInput(trip.pickup_appointment, tz));
      setDeliveryTime(dateToZonedInput(trip.delivery_appointment, tz));
      const rows = await base44.entities.TripStop.filter({ trip_id: trip.id });
      setStopsTouched(true);
      setStops(dedupePlannedStops(tripStopRecordsToPlanned(rows || [])));
      setEditingTripId(trip.id); setSaveStatus(null);
      if (Number.isFinite(trip.break_after_hours)) setBreakAfterHours(normalizeBreakAfterHours(trip.break_after_hours));
      window.scrollTo({ top: 0, behavior: 'smooth' });
      if (from.city && to.city) await estimateRoute(from, to);
    } finally {
      setBusyTripId(null);
    }
  };

  const activeTrip = trips.find((tr) => tr.status === 'active') || null;

  // Planned stops of the active trip (for the live progress card).
  useEffect(() => {
    let cancelled = false;
    if (!activeTrip?.id) { setActiveTripStops([]); return undefined; }
    base44.entities.TripStop.filter({ trip_id: activeTrip.id })
      .then((rows) => { if (!cancelled) setActiveTripStops(rows || []); })
      .catch(() => { if (!cancelled) setActiveTripStops([]); });
    return () => { cancelled = true; };
  }, [activeTrip?.id]);

  // The saved route line a trip needs for live progress. Uses the route on
  // screen when it is this trip, else routes the trip once. {} when unknown.
  const routePatchFor = async (trip) => {
    /** @type {Record<string, any>} */
    const patch = {};
    if (trip.route_geometry_json) return patch;
    if (editingTripId === trip.id && routeGeometry) {
      patch.route_geometry_json = JSON.stringify(routeGeometry);
      return patch;
    }
    try {
      const res = await base44.functions.invoke('tripEstimate', {
        origin: `${trip.pickup_city}, ${trip.pickup_state}`,
        destination: `${trip.delivery_city}, ${trip.delivery_state}`,
      });
      const est = res?.data;
      if (Array.isArray(est?.geometry) && est.geometry.length >= 2) patch.route_geometry_json = JSON.stringify(est.geometry);
      if (Number.isFinite(est?.destination_point?.lat)) { patch.destination_lat = est.destination_point.lat; patch.destination_lng = est.destination_point.lng; }
      if (!trip.mileage && Number.isFinite(est?.miles)) patch.mileage = est.miles;
    } catch { /* progress card explains a missing route */ }
    return patch;
  };

  // A trip that was started before routes were saved (or whose routing
  // failed at start) gets its route once, automatically.
  const routeFixTried = useRef(null);
  useEffect(() => {
    if (!activeTrip || activeTrip.route_geometry_json || routeFixTried.current === activeTrip.id) return;
    routeFixTried.current = activeTrip.id;
    (async () => {
      const patch = await routePatchFor(activeTrip);
      if (patch.route_geometry_json) {
        await base44.entities.Trip.update(activeTrip.id, patch);
        loadTrips();
      }
    })();
  }, [activeTrip?.id, activeTrip?.route_geometry_json]);

  // Start Trip: one active trip at a time, with a saved route line so live
  // progress works.
  const startTrip = async (trip) => {
    if (activeTrip && activeTrip.id !== trip.id) { window.alert(t('trip.startTripOnlyOne')); return; }
    setBusyTripId(trip.id);
    try {
      const patch = { status: 'active', started_at: new Date().toISOString(), ...(await routePatchFor(trip)) };
      await base44.entities.Trip.update(trip.id, patch);
    } finally { setBusyTripId(null); }
    await loadTrips();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const completeTrip = async (trip) => {
    setBusyTripId(trip.id);
    try { await base44.entities.Trip.update(trip.id, { status: 'completed', completed_at: new Date().toISOString() }); } finally { setBusyTripId(null); }
    loadTrips();
  };

  // "Add to my logbook": load the saved trip (re-plans it with the current
  // break choice), then show the review card with "I left at" prefilled.
  const openLogbook = async (trip) => {
    setLogbookDone(false); setLogbookError(null);
    if (trip) await openTrip(trip);
    // A log gap hides the plan; the logbook entries then use the labeled
    // fresh-day assumption (the same opt-in the driver can tap themselves).
    if (!currentVerified) setHypotheticalOptIn(true);
    // "I left at" is a time that already happened: default to the planned or
    // started time when it is in the past, otherwise to now.
    const candidate = trip?.logged_departure || trip?.started_at || trip?.planned_departure || (itinerary ? itinerary.departAt : null);
    const candidateMs = candidate ? new Date(candidate).getTime() : NaN;
    const leftFrom = Number.isFinite(candidateMs) && candidateMs <= Date.now() ? candidate : new Date();
    setLogbook({
      tripId: trip?.id || editingTripId || null,
      leftAt: dateToZonedInput(leftFrom, tz),
      alreadyLoggedAt: trip?.logged_at || (trips.find((tr) => tr.id === editingTripId)?.logged_at ?? null),
    });
    setTimeout(() => document.querySelector('[data-testid="trip-logbook-card"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  const closeLogbook = () => { setLogbook(null); setLogbookDone(false); setLogbookError(null); };

  const logbookLeftAtDate = logbook ? zonedInputToDate(logbook.leftAt, tz) : null;
  // Locations for the entries: truck stops the driver picked first, then the
  // closest real truck stop the planner found before each stop's limit point
  // (never an invented place; the driver can edit any entry afterwards).
  const logbookPlaces = logbook
    ? [
      ...stops,
      ...displayStops.map((s) => {
        const poi = pickStopOptions(routeTruckStops.pois, s)[0];
        return poi && poi.city ? { mile: s.mile, city: [poi.city, poi.state].filter(Boolean).join(', '), note: poi.name } : null;
      }).filter(Boolean),
    ]
    : [];
  const logbookPlan = logbook && itinerary
    ? buildTripLogEvents({ itinerary, leftAt: logbookLeftAtDate, tz, pickup, delivery, plannedStops: logbookPlaces, tripId: logbook.tripId })
    : null;
  // The page's timeline only holds entries up to now, so a trip's later
  // (future) entries from an earlier add would be invisible to the writer and
  // stay overlapping. Load the stored records for the trip's days (and the day
  // before, for an entry crossing midnight) so overlaps are resolved properly.
  const logbookDayKeys = logbookPlan?.startAt
    ? [...new Set([dateKeyInTz(new Date(logbookPlan.startAt.getTime() - 24 * 3600000), tz), ...logbookPlan.days])]
    : [];
  const logbookDaysSig = logbookDayKeys.join(',');
  const [logbookStored, setLogbookStored] = useState([]);
  const loadStoredForDays = async (days) => {
    const out = [];
    for (const d of days) {
      try { out.push(...((await base44.entities.DutyStatusEvent.filter({ log_date: d })) || [])); } catch { /* best effort */ }
    }
    return out;
  };
  useEffect(() => {
    let cancelled = false;
    if (!logbookDaysSig) { setLogbookStored([]); return undefined; }
    loadStoredForDays(logbookDaysSig.split(',')).then((rows) => { if (!cancelled) setLogbookStored(rows); });
    return () => { cancelled = true; };
  }, [logbookDaysSig, logbookDone]);
  const mergeEvents = (a, b) => {
    const byId = new globalThis.Map();
    for (const e of [...(a || []), ...(b || [])]) if (e && e.id && !byId.has(e.id)) byId.set(e.id, e);
    return [...byId.values()];
  };
  const logbookOverlaps = logbookPlan ? overlappingEvents(mergeEvents(events, logbookStored), logbookPlan.startAt, logbookPlan.endAt, now) : [];
  // The logbook records what happened: the departure must be now or earlier
  // (one minute of grace for the clock ticking while the card is open).
  const logbookStartsInFuture = !!logbookPlan?.startAt && logbookPlan.startAt.getTime() > now.getTime() + 60000;

  // Writes the reviewed entries through the canonical timeline writer: the
  // engine resolves overlaps, and any already-certified day it touches loses
  // its certification so the driver must sign it again.
  const confirmLogbook = async () => {
    if (!logbookPlan?.events.length || logbookAdding || logbookStartsInFuture) return;
    setLogbookAdding(true); setLogbookError(null);
    try {
      let already = false;
      try {
        const found = await base44.entities.DutyStatusEvent.filter({ proposal_id: logbookPlan.proposalId }, { limit: 1 });
        already = (Array.isArray(found) ? found : found?.items || []).length > 0;
      } catch { /* best-effort; the writer also skips exact duplicates */ }
      if (!already) {
        // Fresh read of the stored records for these days, merged with the
        // canonical timeline, so the engine sees every entry it may overlap.
        let allEvents = mergeEvents(events, await loadStoredForDays(logbookDayKeys));
        // An earlier Trip Planner copy (entries tagged trip:…) of this trip, or
        // any earlier Trip Planner copy that overlaps the new times, is removed
        // in FULL first — trimming it would leave leftover slivers that look
        // like impossible driving. Entries the driver logged themselves are
        // never touched here; the timeline engine handles those overlaps.
        {
          const isPlanEntry = (e) => String(e.proposal_id || '').startsWith('trip:') && e.proposal_id !== logbookPlan.proposalId;
          const startMs = logbookPlan.startAt.getTime();
          const endMs = logbookPlan.endAt.getTime();
          const groups = new Set(allEvents.filter((e) => isPlanEntry(e) && (
            (logbook.tripId && e.proposal_id.startsWith(`trip:${logbook.tripId}:`))
            || (new Date(e.start_timestamp).getTime() < endMs && new Date(e.end_timestamp || e.start_timestamp).getTime() > startMs)
          )).map((e) => e.proposal_id));
          const stale = allEvents.filter((e) => isPlanEntry(e) && groups.has(e.proposal_id));
          if (stale.length) {
            await applyTimelineOps({ creates: [], updates: [], deletes: stale.map((e) => e.id) }, allEvents, {
              editedBy: profile?.legal_name, reason: 'Trip re-added to logbook',
            });
            const staleIds = new Set(stale.map((e) => e.id));
            allEvents = allEvents.filter((e) => !staleIds.has(e.id));
          }
        }
        const res = await insertEventsBatch(allEvents, logbookPlan.events, {
          carrierName: carrier?.carrier_name,
          methodOfCreation: 'Manual',
          editedBy: profile?.legal_name,
          reason: 'Trip plan added to logbook',
        });
        if (res?.error) throw new Error(res.error);
      }
      if (logbook.tripId) {
        await base44.entities.Trip.update(logbook.tripId, {
          logged_at: new Date().toISOString(),
          logged_departure: logbookPlan.startAt.toISOString(),
        });
      }
      setLogbookDone(true);
      reload();
      loadTrips();
    } catch (e) {
      setLogbookError(e?.message || 'unknown error');
    }
    setLogbookAdding(false);
  };

  const deleteTrip = async (trip) => {
    if (!window.confirm(t('trip.deleteTripConfirm'))) return;
    setBusyTripId(trip.id);
    try {
      const rows = await base44.entities.TripStop.filter({ trip_id: trip.id });
      for (const s of rows || []) await base44.entities.TripStop.delete(s.id);
      await base44.entities.Trip.delete(trip.id);
    } finally { setBusyTripId(null); }
    // Deleting the trip being edited starts a fresh form (which reloads the list).
    if (editingTripId === trip.id) { newTrip(); return; }
    loadTrips();
  };

  if (loading) return <div className="flex justify-center h-screen items-center"><div className="w-8 h-8 border-4 border-muted border-t-foreground rounded-full animate-spin" /></div>;

  return (
    <div className="px-4 pt-6">
      <h1 className="text-xl font-bold mb-3 text-foreground">{t('trip.title')}</h1>
      <p className="text-xs text-muted-foreground mb-4">{t('trip.intro')}</p>

      {editingTripId && (
        <div className="rounded-xl border border-primary/40 bg-card p-3 mb-4 flex items-center justify-between gap-2" data-testid="trip-editing-banner">
          <div className="text-xs text-card-foreground">
            <span className="font-semibold">{t('trip.editingTrip')}</span>
            {pickup.city && delivery.city ? ` · ${pickup.city}, ${pickup.state} → ${delivery.city}, ${delivery.state}` : ''}
          </div>
          <Button size="sm" variant="outline" className="h-7 px-2 shrink-0" onClick={newTrip}>
            <FilePlus className="w-3.5 h-3.5 mr-1" /> {t('trip.newTrip')}
          </Button>
        </div>
      )}

      {activeTrip && (
        <LiveTripCard
          trip={activeTrip}
          stops={activeTripStops}
          mph={mph}
          driveRemainingHours={currentVerified && Number.isFinite(availability.driveRemainingMs) ? availability.driveRemainingMs / 3600000 : null}
          tz={tz}
          stopLabels={Object.fromEntries(Object.entries(STOP_META).map(([k, v]) => [k, v.label]))}
          busy={busyTripId === activeTrip.id}
          onComplete={() => completeTrip(activeTrip)}
          onAddToLogbook={() => openLogbook(activeTrip)}
        />
      )}

      <TimelineGapNotice events={events} dateStr={todayKey} tz={tz} now={now} />
      <DailyMilesCard events={events} dateStr={todayKey} tz={tz} averageMph={resolvePreferredMph(profile)} />

      <div className="rounded-xl border border-border bg-card p-3 mb-4 flex items-center justify-between">
        <div className="flex items-start gap-2">
          <Sparkles className="w-4 h-4 text-success mt-0.5" />
          <div>
            <div className="text-sm font-medium text-card-foreground">{t('trip.autoAssistTitle')}</div>
            <div className="text-[11px] text-muted-foreground">{t('trip.autoAssistDescription')}</div>
          </div>
        </div>
        <Switch checked={autoAssist} onCheckedChange={setAutoAssist} />
      </div>

      {availability.unavailable && (
        <div className="rounded-xl border border-warning/50 bg-warning-surface p-3 mb-4 text-warning-surface-foreground">
          <div className="text-sm font-semibold">{t('trip.availabilityUnavailable')}</div>
          <p className="text-xs mt-1">{availability.unavailableReason}</p>
          <Button asChild variant="outline" size="sm" className="mt-2 bg-transparent"><Link to="/logs">{t('trip.correctTimeline')}</Link></Button>
        </div>
      )}

      {hosState.state === TRIP_HOS_STATE.VERIFIED_THROUGH && (
        <div className="rounded-xl border border-warning/50 bg-warning-surface p-3 mb-4 text-warning-surface-foreground">
          <div className="text-sm font-semibold">{t('trip.verifiedThroughTitle')}</div>
          <p className="text-xs mt-1">{t('trip.verifiedThroughBody', { time: fmtClock(hosState.lastVerifiedAt, tz) })}</p>
        </div>
      )}

      {departureRest.required && (
        <div className="rounded-xl border border-error/40 bg-error-surface p-3 mb-4 text-error-surface-foreground">
          <div className="text-sm font-semibold flex items-center gap-1">
            <AlertTriangle className="w-4 h-4" /> {t('trip.restRequiredBeforeDepartureTitle')}
          </div>
          <p className="text-xs mt-1">
            {t('trip.restRequiredBeforeDepartureBody', {
              clocks: departureRest.reasons.map((r) => t(`trip.clock_${r}`)).join(', '),
              rest: fmtHM(departureRest.hours),
            })}
          </p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 mb-4">
        <div className="rounded-xl border border-border bg-card p-3 text-sm">
          <div className="text-xs text-muted-foreground">{t('trip.drivingAvailable')}</div>
          <div data-testid="trip-driving-available" className="font-bold text-card-foreground">{availability.unavailable ? '--' : fmtDur(availability.driveRemainingMs)}</div>
          {!availability.unavailable && availability.driveRemainingMs === 0 && <div className="text-[10px] text-muted-foreground mt-1">{availability.driveBlockers.find(b => b.rule === '11-hour driving limit')?.message}</div>}
        </div>
        <div className="rounded-xl border border-border bg-card p-3 text-sm">
          <div className="text-xs text-muted-foreground">{t('trip.windowAvailable')}</div>
          <div data-testid="trip-window-available" className="font-bold text-card-foreground">{availability.unavailable ? '--' : fmtDur(availability.windowRemainingMs)}</div>
          {!availability.unavailable && availability.windowRemainingMs === 0 && <div className="text-[10px] text-muted-foreground mt-1">{availability.driveBlockers.find(b => b.rule === '14-hour window')?.message}</div>}
        </div>
        <div className="rounded-xl border border-border bg-card p-3 text-sm">
          <div className="text-xs text-muted-foreground">{t('trip.cycleAvailable')}</div>
          <div data-testid="trip-cycle-available" className="font-bold text-card-foreground">{availability.cycleRemainingHours == null ? '--' : fmtHM(availability.cycleRemainingHours)}</div>
          {availability.cycleUnverified && <div className="text-[10px] text-muted-foreground mt-1">{availability.cycleUnverifiedReason}</div>}
          {!availability.unavailable && !availability.cycleUnverified && availability.cycleRemainingHours === 0 && <div className="text-[10px] text-muted-foreground mt-1">{availability.driveBlockers.find(b => b.rule.includes('cycle'))?.message}</div>}
        </div>
      </div>
      {!currentVerified && (
        <p className="text-[11px] text-muted-foreground mb-4 -mt-2">{t('trip.clocksNotCurrentNote')}</p>
      )}
      {hos.split.status === 'active' && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-2 mb-4 text-xs text-blue-800">
          {t('trip.splitSleeperActiveNote')}
        </div>
      )}

      <div className="rounded-xl border border-border bg-card p-4 mb-4 space-y-3">
        <div className="font-medium text-sm text-card-foreground">{t('trip.pickup')}</div>
        <LocationInput value={pickup} onChange={(patch) => { setPickupTouched(true); setPickup((current) => ({ ...current, ...patch })); }} />
        <Input type="datetime-local" value={pickupTime} onChange={(e) => setPickupTime(e.target.value)} />
        <div className="font-medium text-sm pt-2 text-card-foreground">{t('trip.delivery')}</div>
        <LocationInput value={delivery} onChange={(patch) => setDelivery((current) => ({ ...current, ...patch }))} />
        <Input type="datetime-local" value={deliveryTime} onChange={(e) => setDeliveryTime(e.target.value)} />
        <div className="pt-2" data-testid="trip-break-after">
          <div className="font-medium text-sm text-card-foreground mb-1 flex items-center gap-1"><Coffee className="w-4 h-4" /> {t('trip.breakAfterLabel')}</div>
          <BottomSelect
            className="w-full p-2 text-sm"
            value={String(breakAfterHours)}
            onChange={(v) => setBreakAfterHours(normalizeBreakAfterHours(v))}
            options={[4, 5, 6, 7, 8].map((h) => ({ value: String(h), label: h === 8 ? t('trip.breakAfterLegal') : t('trip.breakAfterOption', { hours: h }) }))}
          />
          <p className="text-[11px] text-muted-foreground mt-1">{t('trip.breakAfterNote')}</p>
        </div>
        <Button className="w-full" disabled={!pickup.city || !delivery.city || estimating} onClick={() => estimateRoute()}>
          {estimating ? t('trip.estimating') : t('trip.estimateButton')}
        </Button>
      </div>

      {estimate && !estimate.error && (
        <div className="rounded-xl border border-border bg-card p-4 mb-4">
          <div className="font-medium text-sm text-card-foreground mb-1">{pickup.city}, {pickup.state} → {delivery.city}, {delivery.state}</div>
          <div className="grid grid-cols-2 gap-2 text-sm mb-2 text-card-foreground">
            <div><Map className="w-4 h-4 inline mr-1" /> {Math.round(estimate.miles)} mi</div>
            <div><Clock className="w-4 h-4 inline mr-1" /> {fmtHM(estimate.hours)}</div>
          </div>
          <p className="text-xs text-muted-foreground mb-1">{t('trip.planningProfile', { profile: speedProfileLabel(speedProfile) })}</p>
          {estimate.notes && <p className="text-xs text-muted-foreground mb-3">{cleanNotes(estimate.notes)}</p>}
          {feasibility && (
            <div className={`rounded-lg p-3 ${feasibility.achievable ? 'bg-success-surface border border-success/40' : 'bg-warning-surface border border-warning/50'}`} data-testid="trip-feasibility">
              <div className={`font-bold flex items-center gap-1 ${feasibility.achievable ? 'text-success-surface-foreground' : 'text-warning-surface-foreground'}`}>
                {feasibility.achievable
                  ? <><Check className="w-4 h-4" /> {t('trip.likelyAchievable')}</>
                  : <><Moon className="w-4 h-4" /> {feasibility.needsRestart ? t('trip.needsRestartOnTheWay') : t('trip.notAchievable')}</>}
              </div>
              <div className="text-xs text-muted-foreground mt-1">
                {t('trip.feasibilityNeedHave', { needed: fmtHM(feasibility.neededHours), driving: fmtHM(feasibility.drivingRemaining), window: fmtHM(feasibility.windowRemaining), cycle: fmtHM(feasibility.cycleRemaining) })}
              </div>
              {!feasibility.achievable && (
                <div className="text-xs text-warning-surface-foreground mt-1">{t('trip.restRequiredNote')}</div>
              )}
              {!currentVerified && (
                <div className="text-[11px] text-muted-foreground mt-1">{t('trip.assumptionPlanBanner')}</div>
              )}
            </div>
          )}
          {Array.isArray(estimate.geometry) && estimate.geometry.length >= 2 && (
            <div className="mt-3">
              <TripMap
                geometry={estimate.geometry}
                origin={estimate.origin_point}
                destination={estimate.destination_point}
                stops={displayStops.map((s) => ({
                  type: s.type,
                  mile: s.mile,
                  lat: s.verified ? s.lat : null,
                  lng: s.verified ? s.lng : null,
                  label: `${STOP_META[s.type]?.label || s.type} · ${t('trip.approxMileOnly', { mile: Math.round(s.mile) })}`,
                }))}
                labels={{ pickup: `${t('trip.pickup')}: ${pickup.city}, ${pickup.state}`, delivery: `${t('trip.delivery')}: ${delivery.city}, ${delivery.state}` }}
              />
              <p className="text-[10px] text-muted-foreground mt-1">{t('trip.mapNote')}</p>
            </div>
          )}
          <Button variant="outline" className="w-full mt-3" onClick={saveTrip} disabled={saving}>
            {saving ? t('trip.savingTrip') : (editingTripId ? t('trip.updatePlannedTrip') : t('trip.savePlannedTrip'))}
          </Button>
          <Button variant="outline" className="w-full mt-2" onClick={() => openLogbook(null)} disabled={!!logbook} data-testid="trip-add-to-logbook">
            <BookOpen className="w-4 h-4 mr-1" /> {t('trip.addToLogbook')}
          </Button>
          {saveStatus === 'saved' && <div className="text-xs text-success mt-2 flex items-center gap-1"><Check className="w-3.5 h-3.5" /> {t('trip.tripSaved')}</div>}
          {saveStatus === 'error' && <div className="text-xs text-error mt-2">{t('trip.tripSaveError')}</div>}
        </div>
      )}
      {estimate?.error && <div className="text-xs text-error mb-3">{t('trip.routeEstimateError')}</div>}

      {estimate && !estimate.error && !currentVerified && (
        <div className="rounded-xl border border-border bg-card p-3 mb-4">
          {planBasis === PLAN_BASIS.HIDDEN ? (
            <>
              <div className="text-sm font-semibold text-card-foreground">{t('trip.assumptionOptInTitle')}</div>
              <p className="text-xs text-muted-foreground mt-1">{t('trip.assumptionOptInBody')}</p>
              <Button size="sm" variant="outline" className="mt-2" onClick={() => setHypotheticalOptIn(true)}>
                {t('trip.assumptionOptInButton')}
              </Button>
            </>
          ) : (
            <div className="flex items-start justify-between gap-2">
              <p className="text-xs text-warning-surface-foreground">{t('trip.assumptionPlanBanner')}</p>
              <Button size="sm" variant="ghost" className="h-7 px-2 shrink-0 text-[11px]" onClick={() => setHypotheticalOptIn(false)}>
                {t('trip.assumptionUseLogOnly')}
              </Button>
            </div>
          )}
        </div>
      )}

      {currentVerified && estimate && !estimate.error && feasibility && !feasibility.achievable && autoAssist && (
        <div className="rounded-xl border border-warning/50 bg-warning-surface p-4 mb-4">
          <div className="flex items-center gap-2 font-semibold text-sm text-warning-surface-foreground mb-2">
            <MapPin className="w-4 h-4" /> {t('trip.hosRestStopSuggestion')}
          </div>
          <div className="text-xs text-warning-surface-foreground mb-2">
            {t('trip.limitingClockNote', { limiter: limitingClock(hos).limiter.label, profile: speedProfileLabel(speedProfile), miles: Math.round(maxDriveMiles(hos, speedProfile)) })}
          </div>

          {stopLoading && <div className="text-xs text-muted-foreground flex items-center gap-2"><RefreshCw className="w-3.5 h-3.5 animate-spin" /> {t('trip.findingRestStop')}</div>}
          {stopBlocked === 'no_drive_distance' && <div className="text-xs text-error-surface-foreground mb-1">{t('trip.noDriveDistance')}</div>}
          {stopError && <div className="text-xs text-error mb-1">{t('trip.stopResolveError', { error: stopError })} <button className="underline" onClick={fetchComplianceStop}>{t('common.retry')}</button></div>}

          {stopSugg && edits && (
            <div className="mt-2 space-y-2">
              <div className="rounded-lg border border-warning/40 bg-card p-3">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{t('trip.suggestedStoppingArea')}</div>
                <div className="text-sm font-medium text-card-foreground">
                  {stopSugg.verified
                    ? `${stopSugg.stop_city}${stopSugg.stop_state ? ', ' + stopSugg.stop_state : ''}`
                    : t('trip.suggestedStoppingRange')}
                </div>
                <div className="text-[11px] text-muted-foreground mt-0.5">
                  {stopSugg.verified
                    ? t('trip.verifiedAreaNote')
                    : (stopSugg.note ? cleanNotes(stopSugg.note) : t('trip.unverifiedAreaNote'))}
                </div>
              </div>

              <div className="rounded-lg border border-border bg-card p-3 space-y-1.5 text-xs">
                <Row label={t('trip.milesIntoTrip')} value={`~${Math.round(stopSugg.miles_from_origin)} mi`} />
                <Row label={t('trip.leg1')} value={`${pickup.city}, ${pickup.state} → ${edits.stopEvent.city || t('trip.stopFallback')} · ~${Math.round(edits.leg1Miles)} mi · ${fmtHM(edits.leg1Hours)}`} />
                <Row label={t('trip.rest')} value={fmtHM(edits.restHours)} />
                <Row label={t('trip.leg2')} value={`${edits.stopEvent.city || t('trip.stopFallback')} → ${delivery.city}, ${delivery.state} · ~${Math.round(edits.leg2Miles)} mi · ${fmtHM(edits.leg2Hours)}`} />
                <Row label={t('trip.estimatedRemainingMileage')} value={`~${Math.round(stopSugg.miles_remaining)} mi`} />
              </div>

              <div className={`rounded-lg p-2 text-xs ${edits.overallOk ? 'bg-success-surface border border-success/40 text-success-surface-foreground' : 'bg-error-surface border border-error/40 text-error-surface-foreground'}`}>
                {edits.overallOk
                  ? <><Check className="w-3.5 h-3.5 inline mr-1" />{t('trip.planFitsNote')}</>
                  : <><AlertTriangle className="w-3.5 h-3.5 inline mr-1" />{t('trip.planNeedsMoreRestNote')}</>}
              </div>

              {edits.needsCycleFix && (
                <div className="rounded-lg border border-error/40 bg-error-surface p-3 text-xs text-error-surface-foreground">
                  <div className="font-medium flex items-center gap-1"><AlertTriangle className="w-3.5 h-3.5" /> {t('trip.reviewPreviousTrips')}</div>
                  <div className="mt-1">{t('trip.cycleBottleneckNote', { rest: fmtHM(edits.restHours) })}</div>
                  <Link to="/log-assistant" className="inline-block mt-2 underline font-medium">{t('trip.goToAssistant')}</Link>
                </div>
              )}

              {applied
                ? <div className="text-xs text-success font-medium flex items-center gap-1"><Check className="w-3.5 h-3.5" /> {t('trip.restStopAdded')}</div>
                : <Button size="sm" className="w-full" onClick={applyEdits}><Moon className="w-3.5 h-3.5 mr-1" />{t('trip.approveAddStop')}</Button>}
            </div>
          )}
        </div>
      )}

      {currentVerified && estimate && !estimate.error && feasibility && !feasibility.achievable && !autoAssist && !stopSugg && (
        <div className="rounded-xl border border-border bg-card p-3 mb-4">
          <Button size="sm" variant="outline" className="w-full" onClick={fetchComplianceStop} disabled={stopLoading}>
            <MapPin className="w-3.5 h-3.5 mr-1" /> {stopLoading ? t('trip.findingRestStopShort') : t('trip.suggestRestStop')}
          </Button>
        </div>
      )}

      {estimate && !estimate.error && routeStops.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-4 mb-4">
          <div className="flex items-center gap-2 font-semibold text-sm text-card-foreground mb-1">
            <Clock className="w-4 h-4" /> {t('trip.suggestedStopsAlongRoute')}
          </div>
          <p className="text-[11px] text-muted-foreground mb-3">{t('trip.suggestedStopsIntro')}</p>
          {usingHypotheticalBasis && (
            <div className="rounded-lg border border-warning/40 bg-warning-surface p-2 text-[11px] text-warning-surface-foreground mb-3">
              {t('trip.freshHosFallbackNote')}
            </div>
          )}
          {resolvingStops && (
            <div className="text-[11px] text-muted-foreground flex items-center gap-2 mb-2"><RefreshCw className="w-3 h-3 animate-spin" /> {t('trip.resolvingLocations')}</div>
          )}
          <div className="space-y-2">
            {displayStops.map((stop, i) => {
              const meta = STOP_META[stop.type];
              const Icon = meta.icon;
              const locationLabel = stop.verified && stop.city
                ? `${stop.city}${stop.state ? `, ${stop.state}` : ''}`
                : t('trip.approxMileOnly', { mile: Math.round(stop.mile) });
              // HOS (planTripStops) already decided WHEN/roughly WHERE the stop
              // is needed. topStops are REAL truck stops from the route-wide
              // lookup, only in the miles BEFORE that limit point so the driver
              // reaches one before the clock runs out. "Map" opens the exact
              // place in Google Maps. LogbookAI never shows live parking counts.
              const topStops = pickStopOptions(routeTruckStops.pois, stop);
              const isSleep = stop.type === 'rest' || stop.type === 'restart';
              const stopPoint = (stop.verified && Number.isFinite(stop.lat) && Number.isFinite(stop.lng))
                ? { lat: stop.lat, lng: stop.lng }
                : (routeGeometry ? pointAtRouteMile(routeGeometry, stop.mile) : null);
              const areaSearchUrl = buildMapsAreaSearch(stopPoint);
              const showTruckStops = stop.type === 'break' || stop.type === 'rest' || stop.type === 'restart' || stop.type === 'fuel';
              return (
                <div key={i} className={`rounded-lg border p-2.5 text-xs ${isSleep ? 'border-violet-500/50 bg-violet-500/10' : 'border-border bg-accent/30'}`} data-testid={isSleep ? 'trip-sleep-stop' : undefined}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-start gap-2">
                      <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${isSleep ? 'text-violet-500' : 'text-muted-foreground'}`} />
                      <div>
                        <div className="font-medium text-card-foreground">
                          {isSleep ? t('trip.sleepStopTitle', { label: meta.label }) : meta.label} — {t('trip.nearLocation', { location: locationLabel })}
                        </div>
                        <div className={isSleep ? 'font-medium text-violet-600 dark:text-violet-300' : 'text-muted-foreground'}>
                          {t('trip.stopByMile', { mile: Math.round(stop.mile), time: fmtHM(stop.mile / mph) })}
                        </div>
                        <div className="text-muted-foreground">{stop.reason}</div>
                      </div>
                    </div>
                    {stops.some((p) => samePlannedSlot(p, routeStopItem(stop))) ? (
                      <span className="inline-flex items-center h-7 px-2 shrink-0 rounded-md border border-success/50 text-success text-xs font-medium" data-testid="trip-stop-added">
                        <Check className="w-3 h-3 mr-1" /> {t('trip.stopAdded')}
                      </span>
                    ) : (
                      <Button size="sm" variant="outline" className="h-7 px-2 shrink-0" onClick={() => addRouteStopToPlan(stop)}>
                        <Plus className="w-3 h-3 mr-1" /> {t('common.add')}
                      </Button>
                    )}
                  </div>
                  {stop.lookupFailed && (
                    <div className="text-[10px] text-muted-foreground italic mt-1">
                      {t('trip.stopLookupUnavailable', { mile: Math.round(stop.mile) })}
                    </div>
                  )}
                  {showTruckStops && (
                    <div className="mt-2 pt-2 border-t border-border/60" data-testid="trip-truck-stop-options">
                      {routeTruckStops.status === 'loading' ? (
                        <div className="text-[10px] text-muted-foreground flex items-center gap-1"><RefreshCw className="w-3 h-3 animate-spin" /> {t('trip.findingTruckStops')}</div>
                      ) : topStops.length > 0 ? (
                        <>
                          <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">{t('trip.truckStopsBeforeThisPoint')}</div>
                          <div className="space-y-1.5">
                            {topStops.map((poi, j) => {
                              const fit = classifyFit(poi);
                              const maps = buildParkingHandoff(poi, 'googleMaps');
                              const where = [poi.city, poi.state].filter(Boolean).join(', ');
                              return (
                                <div key={`${poi.name}-${poi.lat}-${j}`} className="flex items-center justify-between gap-2 rounded-md bg-card border border-border/60 p-1.5">
                                  <div className="min-w-0">
                                    <div className="font-medium text-card-foreground truncate">{poi.name}{where ? ` · ${where}` : ''}</div>
                                    <div className="text-[10px] text-muted-foreground">
                                      {t('trip.truckStopBeforeDistance', { before: Math.round(poi.before_stop_mi), off: Number.isFinite(poi.off_route_mi) ? poi.off_route_mi.toFixed(1) : '?' })}
                                      {fit.tenHourRest ? ` · ${t('trip.goodForOvernight')}` : (fit.fuelPlusBreak ? ` · ${t('trip.goodForFuelBreak')}` : '')}
                                    </div>
                                  </div>
                                  <div className="flex gap-1 shrink-0">
                                    {maps && (
                                      <a href={maps.appUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border text-[10px] font-medium text-card-foreground hover:bg-accent">
                                        <MapPin className="w-3 h-3" /> {t('trip.openInMaps')}
                                      </a>
                                    )}
                                    {isPlannedStopAdded(stops, truckStopItem(stop, poi)) ? (
                                      <span className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-success/50 text-[10px] font-medium text-success" data-testid="trip-truck-stop-added">
                                        <Check className="w-3 h-3" /> {t('trip.stopAdded')}
                                      </span>
                                    ) : (
                                      <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => addTruckStopToPlan(stop, poi)}>
                                        {t('trip.addToTrip')}
                                      </Button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </>
                      ) : (
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-[10px] text-muted-foreground italic">
                            {routeTruckStops.status === 'error' ? t('trip.truckStopsUnavailable') : t('trip.noTruckStopsInWindow', { miles: 80 })}
                          </div>
                          {areaSearchUrl && (
                            <a href={areaSearchUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border text-[10px] font-medium text-card-foreground hover:bg-accent shrink-0">
                              <MapPin className="w-3 h-3" /> {t('trip.searchTruckStopsHere')}
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {displayStops.some((s) => s.lookupFailed) && (
            <Button size="sm" variant="outline" className="w-full mt-2" onClick={() => setResolveNonce((n) => n + 1)}>
              <RefreshCw className="w-3.5 h-3.5 mr-1" /> {t('trip.retryLocations')}
            </Button>
          )}
          {routeTruckStops.status === 'error' && (
            <Button size="sm" variant="outline" className="w-full mt-2" onClick={() => setTruckStopNonce((n) => n + 1)}>
              <RefreshCw className="w-3.5 h-3.5 mr-1" /> {t('trip.retryTruckStops')}
            </Button>
          )}
          <p className="text-[10px] text-muted-foreground mt-2">{t('trip.truckStopsSourceNote')}</p>
        </div>
      )}

      <TripItineraryCard
        itinerary={itinerary}
        appointment={appointment}
        tz={tz}
        mph={mph}
        departure={departure}
        pickupLabel={`${pickup.city}, ${pickup.state}`}
        deliveryLabel={`${delivery.city}, ${delivery.state}`}
        stopLabels={Object.fromEntries(Object.entries(STOP_META).map(([k, v]) => [k, v.label]))}
      />

      {logbook && (
        <TripLogbookCard
          tz={tz}
          leftAt={logbook.leftAt}
          onLeftAtChange={(v) => setLogbook((lb) => (lb ? { ...lb, leftAt: v } : lb))}
          plan={logbookPlan}
          overlapCount={logbookOverlaps.length}
          futurePart={!!logbookPlan?.endAt && logbookPlan.endAt.getTime() > now.getTime()}
          startsInFuture={logbookStartsInFuture}
          freshNote={!currentVerified}
          alreadyLoggedAt={logbook.alreadyLoggedAt}
          adding={logbookAdding}
          done={logbookDone}
          error={logbookError}
          onConfirm={confirmLogbook}
          onCancel={closeLogbook}
        />
      )}

      <div className="rounded-xl border border-border bg-card p-3 mb-4">
        <div className="flex items-center justify-between mb-2">
          <div className="font-medium text-sm text-card-foreground">{t('trip.plannedStops')}</div>
          <Button size="sm" variant="outline" onClick={() => { setStopsTouched(true); setStops((prev) => [...prev, { type: 'fuel', city: '', note: '' }]); }}>
            <Plus className="w-3.5 h-3.5 mr-1" /> {t('common.add')}
          </Button>
        </div>
        {stops.length === 0 && <p className="text-[11px] text-muted-foreground mb-1">{t('trip.plannedStopsEmpty')}</p>}
        {stops.map((s, i) => (
          <div key={`${i}-${s.type}-${s.mile ?? 'm'}`} className="mb-2 rounded-lg border border-border/60 p-2" data-testid="trip-planned-stop">
            <div className="flex gap-2 items-center">
              <BottomSelect className="w-24 p-1 text-xs" value={s.type}
                onChange={(v) => editStop(i, { type: v })}
                options={[{ value: 'fuel', label: t('trip.fuel') }, { value: 'rest', label: t('trip.rest') }, { value: 'break', label: t('trip.break') }]} />
              <Input placeholder={t('trip.cityStatePlaceholder')} value={s.city || ''} onChange={(e) => editStop(i, { city: e.target.value })} className="text-xs" />
              <Button size="sm" variant="outline" className="h-8 w-8 p-0 shrink-0" onClick={() => removeStop(i)} aria-label={t('trip.removeStop')} title={t('trip.removeStop')} data-testid="trip-remove-stop">
                <Trash2 className="w-3.5 h-3.5" />
              </Button>
            </div>
            {s.note && <div className="text-[10px] text-muted-foreground mt-1 break-words">{s.note}</div>}
          </div>
        ))}
        <p className="text-[11px] text-muted-foreground mt-1">{t('trip.plannedStopsNote')}</p>
      </div>

      <div className="mb-6" data-testid="saved-trips">
        <div className="font-medium text-sm text-foreground mb-2">{t('trip.savedTrips')}</div>
        {trips.length === 0 && <p className="text-xs text-muted-foreground">{t('trip.noSavedTrips')}</p>}
        {[
          { key: 'current', title: t('trip.tripsCurrent'), list: trips.filter((tr) => tr.status !== 'completed') },
          { key: 'history', title: t('trip.tripsHistory'), list: trips.filter((tr) => tr.status === 'completed') },
        ].map((group) => (trips.length === 0 ? null : (
        <div key={group.key} className="mb-3" data-testid={`saved-trips-${group.key}`}>
        <div className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">{group.title}</div>
        {group.key === 'history' && group.list.length === 0 && <p className="text-xs text-muted-foreground">{t('trip.tripsHistoryEmpty')}</p>}
        <div className="space-y-2">
          {group.list.map((trip) => {
            const status = trip.status || 'planned';
            const next = nextTripStatus(status);
            const busy = busyTripId === trip.id;
            const statusClass = status === 'active'
              ? 'bg-success-surface text-success-surface-foreground border-success/40'
              : status === 'completed'
                ? 'bg-accent text-muted-foreground border-border'
                : 'bg-card text-card-foreground border-border';
            return (
              <div key={trip.id} className={`rounded-xl border bg-card p-3 text-sm ${editingTripId === trip.id ? 'border-primary/60' : 'border-border'}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="font-medium text-card-foreground">{trip.pickup_city}, {trip.pickup_state} → {trip.delivery_city}, {trip.delivery_state}</div>
                  <span className={`text-[10px] font-semibold uppercase tracking-wide rounded-full border px-2 py-0.5 shrink-0 ${statusClass}`}>{t(`trip.status_${status}`)}</span>
                </div>
                <div className="text-xs text-muted-foreground">
                  {trip.mileage ? `${Math.round(trip.mileage)} mi · ${fmtHM(trip.estimated_travel_hours)} · ` : ''}{trip.is_achievable ? t('trip.likelyAchievable') : t('trip.needsRestShort')}
                  {trip.logged_at && <span className="text-success"> · {t('trip.savedLoggedShort')}</span>}
                </div>
                {(trip.started_at || trip.completed_at) && (
                  <div className="text-xs text-muted-foreground">
                    {trip.started_at ? t('trip.savedStarted', { time: fmtWhen(trip.started_at, tz) }) : ''}
                    {trip.started_at && trip.completed_at ? ' · ' : ''}
                    {trip.completed_at ? t('trip.savedCompleted', { time: fmtWhen(trip.completed_at, tz) }) : ''}
                  </div>
                )}
                {trip.estimated_arrival && (
                  <div className="text-xs text-muted-foreground">
                    {t('trip.savedEta', { time: fmtWhen(trip.estimated_arrival, tz) })}
                    {trip.delivery_on_time === true && <span className="text-success"> · {t('trip.onTimeShort')}</span>}
                    {trip.delivery_on_time === false && <span className="text-error"> · {t('trip.lateShort')}</span>}
                  </div>
                )}
                <div className="flex flex-wrap gap-2 mt-2">
                  <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy} onClick={() => openTrip(trip)}>
                    <FolderOpen className="w-3.5 h-3.5 mr-1" /> {t('trip.openTrip')}
                  </Button>
                  {next && (
                    <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy || (next === 'active' && !!activeTrip)} onClick={() => (next === 'active' ? startTrip(trip) : completeTrip(trip))} data-testid={next === 'active' ? 'trip-start' : 'trip-complete'}>
                      {next === 'active' ? <Play className="w-3.5 h-3.5 mr-1" /> : <Flag className="w-3.5 h-3.5 mr-1" />}
                      {next === 'active' ? t('trip.startTrip') : t('trip.completeTrip')}
                    </Button>
                  )}
                  <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy} onClick={() => openLogbook(trip)} data-testid="trip-saved-add-to-logbook">
                    <BookOpen className="w-3.5 h-3.5 mr-1" /> {t('trip.addToLogbook')}
                  </Button>
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-error" disabled={busy} onClick={() => deleteTrip(trip)}>
                    <Trash2 className="w-3.5 h-3.5 mr-1" /> {t('trip.deleteTrip')}
                  </Button>
                </div>
                {next === 'active' && activeTrip && activeTrip.id !== trip.id && (
                  <div className="text-[10px] text-muted-foreground mt-1">{t('trip.startTripOnlyOne')}</div>
                )}
              </div>
            );
          })}
        </div>
        </div>
        )))}
      </div>
    </div>
  );
}