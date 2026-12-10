// ============================================================================
// PLANNED STOPS LIST (Trip page "Planned Stops" card).
// ----------------------------------------------------------------------------
// One planned stop per route stop: the driver picks ONE place for each break,
// sleep or fuel stop the planner suggests. Tapping "Add" again on the same
// place does nothing, and picking a different truck stop for the same route
// stop replaces the earlier pick, so the list can never fill up with copies.
// Every helper returns a NEW array (React state is never mutated in place).
// Planning data only: nothing here touches the logbook.
// ============================================================================

// Two stops belong to the same route stop when they are the same kind of stop
// at (about) the same route mile.
const SLOT_MILES = 1;
const PLACE_DEGREES = 0.0005; // ~50 m

const sameKind = (a, b) => (a?.type || '') === (b?.type || '');
const hasMile = (s) => Number.isFinite(s?.mile);
const hasPoint = (s) => Number.isFinite(s?.lat) && Number.isFinite(s?.lng);

export function samePlannedSlot(a, b) {
  return !!a && !!b && sameKind(a, b) && hasMile(a) && hasMile(b) && Math.abs(a.mile - b.mile) <= SLOT_MILES;
}

// Same physical place: same coordinates, or (when either has none) the same
// city and note text.
export function samePlace(a, b) {
  if (!a || !b) return false;
  if (hasPoint(a) && hasPoint(b)) {
    return Math.abs(a.lat - b.lat) <= PLACE_DEGREES && Math.abs(a.lng - b.lng) <= PLACE_DEGREES;
  }
  if (hasPoint(a) !== hasPoint(b)) return false;
  return (a.city || '') === (b.city || '') && (a.note || '') === (b.note || '');
}

// Is this exact stop already in the list?
export function isPlannedStopAdded(list, item) {
  return (list || []).some((s) => samePlannedSlot(s, item) && samePlace(s, item));
}

// Add a stop. Already there: no change. Another place already picked for the
// same route stop: replaced. Otherwise appended.
export function upsertPlannedStop(list, item) {
  const prev = Array.isArray(list) ? list.filter(Boolean) : [];
  if (!item) return prev;
  if (isPlannedStopAdded(prev, item)) return prev;
  const slot = prev.findIndex((s) => samePlannedSlot(s, item));
  if (slot >= 0) return prev.map((s, i) => (i === slot ? { ...item } : s));
  return [...prev, { ...item }];
}

export function removePlannedStop(list, index) {
  const prev = Array.isArray(list) ? list : [];
  if (!Number.isInteger(index) || index < 0 || index >= prev.length) return prev;
  return prev.filter((_, i) => i !== index);
}

export function updatePlannedStop(list, index, patch) {
  const prev = Array.isArray(list) ? list : [];
  if (!Number.isInteger(index) || index < 0 || index >= prev.length) return prev;
  return prev.map((s, i) => (i === index ? { ...s, ...patch } : s));
}

// Drop exact copies (e.g. a trip saved while the old Add button allowed them).
export function dedupePlannedStops(list) {
  return (list || []).filter(Boolean).reduce((out, s) => {
    if (hasMile(s) && isPlannedStopAdded(out, s)) return out;
    return [...out, s];
  }, []);
}
