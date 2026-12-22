// ============================================================================
// LogbookAI Deterministic HOS Engine
// US Interstate Property-Carrying Standard Federal Rules (FMCSA 49 CFR 395)
// ----------------------------------------------------------------------------
// This module is PURE DETERMINISTIC APPLICATION LOGIC. It contains NO AI/LLM
// calls. All Hours of Service calculations derive from stored DutyStatusEvents.
// AI may explain results produced here but may never be the source of the math.
//
// SPLIT SLEEPER BERTH (49 CFR 395.1(g)):
// A valid split-sleeper pairing recalculates BOTH the 11-hour driving limit and
// the 14-hour driving window. For a valid selected pairing, each clock's
// calculation period begins at the END OF THE FIRST qualifying rest period of
// the pair (the applicable reference point). The paired qualifying rest
// periods themselves do not count against the 14-hour window; driving between
// and after the paired periods counts toward the 11-hour limit. Completion of
// the second qualifying period is NEVER a fresh reset for either clock. When a
// subsequent qualifying rest period forms a new valid pair, the calculation
// point advances per FMCSA's rolling split-sleeper methodology. The 60/7-70/8
// cycle (actual On-Duty + Driving) and the 30-minute break (actual cumulative
// driving since the last qualifying interruption) are NOT reduced by split
// treatment; only 10 consecutive qualifying off-duty hours gives a full reset.
//
// Pairing selection follows FMCSA order: fewest/least-severe violations first
// (nominal <15 min -> violation -> OOS/egregious), then most available on-duty
// and driving time moving forward as the tiebreak.
// ============================================================================

import { normalizedSegments, dailyTotals as canonicalDailyTotals, validateTimeline, findPartialHosAnchor, nextLocalMidnightInTz } from './timelineEngine';

const MS = {
  MINUTE: 60 * 1000,
  HOUR: 3600000,
  DRIVE_LIMIT: 11 * 3600000,       // 11-hour driving limit
  WINDOW: 14 * 3600000,            // 14-hour driving window
  BREAK_GAP: 8 * 3600000,          // 8 cumulative driving hours before break
  BREAK_REQ: 30 * 60000,           // 30-minute qualifying interruption
  QUAL_REST: 10 * 3600000,         // 10 consecutive hours off duty (full reset)
  RESTART: 34 * 3600000,           // 34-hour restart
  SPLIT_MIN: 2 * 3600000,          // minimum qualifying split period
  SPLIT_FULL: 10 * 3600000,        // combined split minimum
  SPLIT_SLEEPER: 7 * 3600000,       // one period must contain >=7h consecutive sleeper
  NOMINAL: 15 * 60000,            // overrun < 15 min = nominal
  VIOLATION: 60 * 60000,          // overrun 15-60 min = violation; > 60 min = egregious
};

const CYCLES = {
  '60_7': { limit: 60, days: 7 },
  '70_8': { limit: 70, days: 8 },
};

const REST_STATUSES = ['OFF_DUTY', 'SLEEPER_BERTH'];

// ---------------------------------------------------------------------------
// Timezone helpers
// ---------------------------------------------------------------------------
function tzOffsetMs(date, timezone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = dtf.formatToParts(date);
  const map = {};
  parts.forEach(p => { if (p.type !== 'literal') map[p.type] = p.value; });
  let h = Number(map.hour);
  if (map.hour === '24') h = 0;
  const asIfUtc = Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), h, Number(map.minute), Number(map.second));
  return asIfUtc - date.getTime();
}

export function startOfDayInTz(date, timezone) {
  const d = date instanceof Date ? date : new Date(date);
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = fmt.formatToParts(d);
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  const dd = parts.find(p => p.type === 'day').value;
  const utcMidnight = Date.UTC(Number(y), Number(m) - 1, Number(dd));
  const offset = tzOffsetMs(new Date(utcMidnight), timezone);
  return new Date(utcMidnight - offset);
}

export function dateKeyInTz(date, timezone) {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// Shift a local YYYY-MM-DD date key by whole CALENDAR days. Deliberately not
// `midnight - n * 24h`: a DST transition makes one local day 23 or 25 hours
// long, and 24-hour arithmetic then lands an hour either side of midnight —
// producing a duplicate date key, a missing one, and hours counted in the
// wrong day (or counted twice). Every 7/8-day cycle window walks its days
// with this helper so the recap is DST-correct.
export function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

// The instant of local midnight for a YYYY-MM-DD date key in `timezone`.
export function localDayStart(dateKey, timezone) {
  return startOfDayInTz(new Date(`${dateKey}T12:00:00Z`), timezone);
}

// ---------------------------------------------------------------------------
// Normalize raw events into a sorted, DEDUPED, NON-OVERLAPPING segment list.
// Delegates to the canonical Timeline Engine so the graph, event list, daily
// totals, and HOS engine all read from ONE source of truth (no duplicates, no
// overlaps — "one status at any instant"). Each segment: { start, end, status,
// city, state, remark, ... }.
// ---------------------------------------------------------------------------
export function normalizeEvents(rawEvents, now = new Date()) {
  if (!rawEvents || rawEvents.length === 0) return [];
  return normalizedSegments(rawEvents, now);
}

// ---------------------------------------------------------------------------
// Build continuous rest blocks (consecutive OFF_DUTY / SLEEPER_BERTH, even
// across midnight). Tracks the longest run of consecutive SLEEPER_BERTH within
// each block (needed for the >=7h-sleeper split requirement). Ongoing rest is
// capped at `now`.
// ---------------------------------------------------------------------------
export function buildRestBlocksWithSleeper(segments, now = new Date()) {
  const blocks = [];
  let cur = null;
  let curSleeperRun = 0;
  for (const seg of segments) {
    const isRest = REST_STATUSES.includes(seg.duty_status);
    if (isRest) {
      const rawEnd = seg.end > now ? now : seg.end;
      const segStart = seg.start < now ? seg.start : now;
      const segDur = Math.max(0, rawEnd - segStart);
      if (segDur <= 0) continue;
      const contiguous = cur && cur.end.getTime() >= segStart.getTime() - 60000;
      if (contiguous) {
        cur.end = new Date(Math.max(cur.end.getTime(), rawEnd.getTime()));
        cur.duration = cur.end - cur.start;
        cur.isOngoing = cur.isOngoing || seg.end > now;
        if (seg.duty_status === 'SLEEPER_BERTH') {
          curSleeperRun += segDur;
        } else {
          curSleeperRun = 0;
        }
        cur.sleeperRunMs = Math.max(cur.sleeperRunMs, curSleeperRun);
        cur.hasSleeper = cur.hasSleeper || seg.duty_status === 'SLEEPER_BERTH';
        cur.isSleeperOnly = cur.isSleeperOnly && seg.duty_status === 'SLEEPER_BERTH';
      } else {
        if (cur) blocks.push(cur);
        cur = {
          start: new Date(segStart),
          end: new Date(rawEnd),
          duration: segDur,
          sleeperRunMs: seg.duty_status === 'SLEEPER_BERTH' ? segDur : 0,
          hasSleeper: seg.duty_status === 'SLEEPER_BERTH',
          isSleeperOnly: seg.duty_status === 'SLEEPER_BERTH',
          isOngoing: seg.end > now,
        };
        curSleeperRun = cur.sleeperRunMs;
      }
    } else {
      if (cur) { blocks.push(cur); cur = null; curSleeperRun = 0; }
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

// Simple rest blocks (no sleeper tracking) — used by break/restart calcs.
export function buildRestBlocks(segments) {
  const blocks = [];
  let current = null;
  for (const seg of segments) {
    if (REST_STATUSES.includes(seg.duty_status)) {
      if (current && current.end >= seg.start - 60000) {
        current.end = new Date(Math.max(current.end, seg.end));
        current.duration = current.end - current.start;
      } else {
        if (current) blocks.push(current);
        current = { start: new Date(seg.start), end: new Date(seg.end), duration: seg.end - seg.start };
      }
    } else {
      if (current) { blocks.push(current); current = null; }
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function periodInfo(b) {
  if (!b) return null;
  return {
    start: b.start,
    end: b.end,
    duration: b.duration,
    status: b.hasSleeper ? 'SLEEPER_BERTH' : 'OFF_DUTY',
    sleeperRunMs: b.sleeperRunMs,
    isOngoing: !!b.isOngoing,
  };
}

// ---------------------------------------------------------------------------
// SPLIT SLEEPER — enumerate all valid pairings.
// A pairing is two rest blocks (first earlier, second later), each >= 2h and
// < 10h, where at least one contains >= 7 consecutive hours of Sleeper Berth,
// and the two combined >= 10h. Both must occur after the last full 10h reset.
// ---------------------------------------------------------------------------
export function enumerateValidPairings(blocks, now, tFullMs) {
  const eligible = blocks.filter(
    b => b.duration >= MS.SPLIT_MIN &&
         b.duration < MS.QUAL_REST &&
         b.end.getTime() > tFullMs &&
         b.end.getTime() <= now.getTime() + 1
  );
  const pairings = [];
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i];
      const b = eligible[j];
      const combined = a.duration + b.duration;
      if (combined < MS.SPLIT_FULL) continue;
      const seven = a.sleeperRunMs >= MS.SPLIT_SLEEPER || b.sleeperRunMs >= MS.SPLIT_SLEEPER;
      if (!seven) continue;
      pairings.push({
        first: a,
        second: b,
        combinedMs: combined,
        referenceTime: a.end,   // end of FIRST qualifying period
        effectiveTime: b.end,   // end of second period
      });
    }
  }
  return pairings;
}

// ---------------------------------------------------------------------------
// Compute the split-recalculated clocks for a single candidate pairing.
// Reference point = end of the FIRST qualifying period.
//   14h countable = (now - referenceTime) - secondPeriodDuration
//   11h driving   = driving accumulated between and after the paired periods
// ----------------------------------------------------------------------------
export function computeClocksForPairing(segments, pairing, now) {
  const ref = pairing.first.end;
  const secondDur = pairing.second.duration;
  const wallElapsed = Math.max(0, now - ref);
  const windowCountable = Math.max(0, wallElapsed - secondDur);
  const windowRemaining = MS.WINDOW - windowCountable;
  let drivingUsed = 0;
  for (const seg of segments) {
    if (seg.duty_status !== 'DRIVING') continue;
    if (seg.end <= ref) continue;
    const s = seg.start < ref ? ref : seg.start;
    const e = seg.end > now ? now : seg.end;
    if (e > s) drivingUsed += (e - s);
  }
  const drivingRemaining = MS.DRIVE_LIMIT - drivingUsed;
  const violations = [];
  if (drivingRemaining < 0) {
    const over = -drivingRemaining;
    violations.push({ rule: '11-Hour Driving Limit', severity: severityFor(over), overMs: over });
  }
  if (windowRemaining < 0) {
    const over = -windowRemaining;
    violations.push({ rule: '14-Hour Driving Window', severity: severityFor(over), overMs: over });
  }
  return {
    referenceTime: ref,
    secondDuration: secondDur,
    drivingUsedMs: drivingUsed,
    drivingRemainingMs: drivingRemaining,
    windowCountableMs: windowCountable,
    windowRemainingMs: windowRemaining,
    violations,
  };
}

function severityFor(overMs) {
  if (overMs < MS.NOMINAL) return 'nominal';
  if (overMs < MS.VIOLATION) return 'violation';
  return 'egregious';
}

// ---------------------------------------------------------------------------
// FMCSA pairing selection: fewest/least-severe violations first (egregious >
// violation > nominal), then most available on-duty+driving time forward,
// then latest effective time (rolling) as the final tiebreak.
// ---------------------------------------------------------------------------
export function selectAuthoritativeSplit(pairings, segments, now) {
  if (!pairings || pairings.length === 0) return null;
  const scored = pairings.map(p => {
    const clocks = computeClocksForPairing(segments, p, now);
    let e = 0, v = 0, n = 0;
    clocks.violations.forEach(vi => {
      if (vi.severity === 'egregious') e++;
      else if (vi.severity === 'violation') v++;
      else n++;
    });
    const availableForward = Math.min(
      Math.max(0, clocks.drivingRemainingMs),
      Math.max(0, clocks.windowRemainingMs)
    );
    return { pairing: p, clocks, e, v, n, availableForward };
  });
  scored.sort((a, b) => {
    if (a.e !== b.e) return a.e - b.e;
    if (a.v !== b.v) return a.v - b.v;
    if (a.n !== b.n) return a.n - b.n;
    if (b.availableForward !== a.availableForward) return b.availableForward - a.availableForward;
    return b.pairing.effectiveTime - a.pairing.effectiveTime;
  });
  return scored[0];
}

// ---------------------------------------------------------------------------
// Detect a SINGLE qualifying split-sleeper period (>=7h consecutive sleeper)
// that has not yet been paired. Per FMCSA §395.1(g) the split is an OPTIONAL
// optimization, never a requirement — so this is reported as INFORMATIONAL
// ("Split Sleeper Available"), not a warning. The driver is told how much
// additional qualifying rest would complete a pairing and what the 11-hr /
// 14-hr availability is projected to become at completion. Nothing is applied.
// ---------------------------------------------------------------------------
export function detectIncompleteSplit(blocks, tFullMs, segments, now) {
  const eligible = blocks.filter(
    b => b.duration >= MS.SPLIT_MIN && b.duration < MS.QUAL_REST && b.end.getTime() > tFullMs
  );
  for (let i = eligible.length - 1; i >= 0; i--) {
    const c = eligible[i];
    if (c.sleeperRunMs < MS.SPLIT_SLEEPER) continue;
    let partialSecond = null;
    let completed = false;
    for (let j = i + 1; j < eligible.length; j++) {
      const s = eligible[j];
      if (s.duration >= MS.SPLIT_MIN && c.duration + s.duration >= MS.SPLIT_FULL) {
        completed = true;
        break;
      }
      partialSecond = s;
    }
    if (!completed) {
      const required = MS.SPLIT_FULL - c.duration;
      const already = partialSecond ? partialSecond.duration : 0;
      const moreNeeded = Math.max(0, required - already);
      // Project the 11h/14h availability IF the driver completes the pairing by
      // taking the minimum additional qualifying rest now. Reference point
      // remains the end of the FIRST qualifying period (§395.1(g)).
      const projSecond = { duration: required, end: new Date(now), start: new Date(now.getTime() - required) };
      const proj = computeClocksForPairing(
        segments,
        { first: c, second: projSecond, combinedMs: c.duration + required, referenceTime: c.end, effectiveTime: now },
        now
      );
      const note = partialSecond
        ? `Split Sleeper Available — you have a ${fmtDur(c.duration)} qualifying period with ${fmtDur(already)} toward the second. Complete ${fmtDur(moreNeeded)} more qualifying rest to activate the split. This is optional; a full 10-hour rest always works too.`
        : `Split Sleeper Available — you have a ${fmtDur(c.duration)} qualifying period. Complete a second qualifying period of at least ${fmtDur(required)} to activate the split. This is optional; a full 10-hour rest always works too.`;
      return {
        firstPeriod: periodInfo(c),
        secondPeriod: partialSecond ? periodInfo(partialSecond) : null,
        completedPeriodMs: c.duration,
        requiredSecondMs: required,
        additionalMs: moreNeeded,
        projectedDrivingRemainingMs: proj.drivingRemainingMs,
        projectedWindowRemainingMs: proj.windowRemainingMs,
        note,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Evaluate the split-sleeper state for the current timeline.
// Returns { status: 'active'|'available'|'none', ... }.
//   active:   a valid pairing governs; 11h & 14h recalculated from the first
//             qualifying period. An OPTIONAL optimization, not a requirement.
//   available: a single qualifying period exists; reported INFORMATIONALLY so
//             the driver knows what rest would complete a pairing and what the
//             projected availability becomes. Never a warning, never mandatory.
//   none:     no qualifying split-sleeper periods.
// ---------------------------------------------------------------------------
export function evaluateSplitSleeper(segments, now = new Date(), blocksArg) {
  const blocks = blocksArg || buildRestBlocksWithSleeper(segments, now);
  let fullReset = null;
  for (const b of blocks) {
    if (b.duration >= MS.QUAL_REST && b.end <= now) fullReset = b;
  }
  const tFull = fullReset ? fullReset.end.getTime() : -Infinity;
  const pairings = enumerateValidPairings(blocks, now, tFull);
  if (pairings.length > 0) {
    const selected = selectAuthoritativeSplit(pairings, segments, now);
    if (selected) {
      const p = selected.pairing;
      return {
        status: 'active',
        hasCandidate: true,
        isValid: true,
        pairing: p,
        firstPeriod: periodInfo(p.first),
        secondPeriod: periodInfo(p.second),
        referenceTime: p.first.end,
        effectiveTime: p.second.end,
        secondDuration: p.second.duration,
        combinedMs: p.combinedMs,
        clocks: selected.clocks,
        note: 'Split Sleeper Active (optional optimization) — the 11-hour driving limit and 14-hour window were recalculated using the qualifying paired periods (reference: end of the first qualifying period). The 60/70-hour cycle and 30-minute break are unchanged.',
      };
    }
  }
  const available = detectIncompleteSplit(blocks, tFull, segments, now);
  if (available) {
    return {
      status: 'available',
      hasCandidate: true,
      isValid: false,
      pairing: null,
      referenceTime: null,
      effectiveTime: null,
      secondDuration: null,
      clocks: null,
      ...available,
    };
  }
  return {
    status: 'none',
    hasCandidate: false,
    isValid: false,
    pairing: null,
    referenceTime: null,
    effectiveTime: null,
    secondDuration: null,
    clocks: null,
    note: 'No valid split-sleeper pairing.',
  };
}

// ---------------------------------------------------------------------------
// REACHABILITY — how far back from `now` the logged segments form an
// unbroken (gap-free) run. A rest block on the far side of an unlogged gap
// must never silently become the 11h/14h anchor: an ancient qualifying reset
// reached through days/weeks of silence produces a 14-hour window that looks
// like it started long before the driver's actual current duty stretch (the
// exact "cross-day 50h+ 14h-window artifact" computeContiguousGoverningReset
// already guards against for AI-proposal construction). This generalizes
// that same protection to computeGoverningReset itself, so every caller of
// the live engine — Today, compliance checks, Trip Planner — shares it,
// since they all read the same canonical timeline.
// `reachedStart: true` with no gap ever found means the walk ran out of
// history entirely (this IS the first segment ever logged for the driver),
// which is a different situation from a genuine gap in a longer record —
// see the 'implied' branch below.
// ---------------------------------------------------------------------------
const REACH_TOL_MS = 60000; // matches buildRestBlocksWithSleeper's own contiguity tolerance

function reachableRegion(segments, now) {
  const sorted = [...(segments || [])].sort((a, b) => a.start.getTime() - b.start.getTime());
  if (!sorted.length) return { startMs: -Infinity, reachedStart: false, sorted };
  let idx = sorted.length - 1;
  while (idx > 0 && sorted[idx].start.getTime() > now.getTime()) idx--;
  let cursor = idx;
  let reachedStart = true;
  for (let i = idx; i > 0; i--) {
    const prevEnd = sorted[i - 1].end.getTime();
    const curStart = sorted[i].start.getTime();
    if (Math.abs(prevEnd - curStart) <= REACH_TOL_MS) {
      cursor = i - 1;
    } else {
      reachedStart = false;
      break;
    }
  }
  return { startMs: sorted[cursor].start.getTime(), reachedStart, sorted };
}

// ---------------------------------------------------------------------------
// GOVERNING RESET — the reset that anchors the current 11h and 14h clocks.
// A valid split (after the last full reset) governs over the full reset;
// otherwise the most recent 10h off-duty rest governs; otherwise none — but
// only ever searching the CONTIGUOUS region reaching back from `now` (see
// reachableRegion above).
// ----------------------------------------------------------------------------
export function computeGoverningReset(segments, now = new Date()) {
  const region = reachableRegion(segments, now);
  const reachableSegments = region.sorted.filter(s => s.end.getTime() >= region.startMs);
  const blocks = buildRestBlocksWithSleeper(reachableSegments, now);
  const split = evaluateSplitSleeper(reachableSegments, now, blocks);
  if (split.status === 'active' && split.referenceTime) {
    return {
      type: 'split',
      referenceTime: split.referenceTime,
      effectiveTime: split.effectiveTime,
      secondDuration: split.secondDuration,
      split,
      block: null,
    };
  }
  let fullReset = null;
  for (const b of blocks) {
    if (b.duration >= MS.QUAL_REST && b.end <= now) fullReset = b;
  }
  if (fullReset) {
    return {
      type: 'full',
      referenceTime: fullReset.end,
      effectiveTime: fullReset.end,
      secondDuration: 0,
      split,
      block: fullReset,
    };
  }
  // No qualifying reset reachable contiguously back to `now`. If the region
  // truly reaches the very first segment ever logged (nothing earlier exists
  // to weigh against it — a brand-new record, not a gap in a longer one),
  // imply the anchor from the record's own leading rest run: there is no
  // logged history at all to contradict a reset, so don't report "unverified"
  // for a driver whose very first entry IS this duty day.
  if (region.reachedStart && region.sorted.length) {
    let i = 0;
    while (i < region.sorted.length && REST_STATUSES.includes(region.sorted[i].duty_status)) i++;
    const implied = i > 0 ? region.sorted[i - 1].end : null;
    if (implied) {
      return { type: 'implied', referenceTime: implied, effectiveTime: implied, secondDuration: 0, split, block: null, historyComplete: false };
    }
    return { type: 'none', referenceTime: null, effectiveTime: null, secondDuration: 0, split, block: null };
  }
  // The contiguous region stops at a genuine gap, with older (possibly
  // qualifying) history beyond it — never reach through it silently.
  return {
    type: 'unverified', referenceTime: null, effectiveTime: null, secondDuration: 0, split, block: null,
    unverified: true,
    reason: 'No qualifying split-sleeper pair or ≥10-hour reset found in the contiguous timeline back to now — the current duty stretch appears to extend across an unlogged gap in the record.',
  };
}

// ---------------------------------------------------------------------------
// CONTIGUOUS GOVERNING RESET — proposal-only 14h/11h anchor (no fixed hour
// cutoff; ~1s tolerance). Walks BACKWARD from the first proposed Driving event
// through the chronologically contiguous normalized timeline, stopping at the
// first unresolved gap, same-start conflict, or other continuity boundary.
// Within the reached contiguous region, the MOST RECENT valid split-sleeper
// pair wins (current FMCSA §395.1(g)(1)(ii): ≥7h consecutive Sleeper Berth +
// ≥2h Off Duty/Sleeper, combined ≥10h), then the most recent single ≥10h
// reset as fallback. If neither is reached contiguously, returns 'unverified'
// — never reaching through a discontinuity to an older reset (the source of the
// cross-day 50h+ 14h-window artifact). Reuses the existing split-sleeper
// engine (enumerateValidPairings / selectAuthoritativeSplit) — no new math.
// SPLIT-AMBIGUITY: a rest block whose qualifying duration/sleeper-run depends
// on an inferred boundary cannot confirm a split member → skipped (then
// unverified if nothing else qualifies).
// ---------------------------------------------------------------------------
const CONTIG_TOL_MS = 1000; // engine ~1s gap/continuity tolerance

function blockConfirmableForSplit(block, regionSegs) {
  // A split member is only confirmable when none of its constituent rest
  // segments rely on an inferred start or end (an inferred boundary makes the
  // ≥7h-sleeper / ≥2h / ≥10h membership a guess).
  const blockSegs = regionSegs.filter(s =>
    REST_STATUSES.includes(s.duty_status) &&
    s.start.getTime() >= block.start.getTime() - CONTIG_TOL_MS &&
    s.end.getTime() <= block.end.getTime() + CONTIG_TOL_MS
  );
  return !blockSegs.some(s =>
    s.field_provenance &&
    (s.field_provenance.start_time === 'inferred' || s.field_provenance.end_time === 'inferred')
  );
}

export function computeContiguousGoverningReset(segments, firstDriveStart, now = new Date(), conflicts = []) {
  const t = now instanceof Date ? now : new Date(now);
  const fds = firstDriveStart instanceof Date ? firstDriveStart.getTime() : new Date(firstDriveStart).getTime();
  const sorted = [...(segments || [])].sort((a, b) => a.start.getTime() - b.start.getTime());
  const unverified = (reason) => ({
    type: 'unverified', referenceTime: null, effectiveTime: null, secondDuration: 0,
    block: null, split: null, inferredRestNote: null, unverified: true, reason,
  });
  if (!sorted.length || !Number.isFinite(fds)) return unverified('No driving event in the timeline.');

  // Segment containing or starting at firstDriveStart.
  let startIdx = -1;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (s.start.getTime() <= fds && s.end.getTime() > fds) { startIdx = i; break; }
    if (s.start.getTime() >= fds) { startIdx = i; break; }
  }
  if (startIdx === -1) return unverified('Driving event not found in timeline.');

  // Backward contiguous walk: each step requires prev.end ≈ cur.start (within
  // ~1s) and no same-start conflict at cur.start. Stop at the first boundary.
  const conflictStarts = new Set((conflicts || []).map(c => new Date(c.start).getTime()));
  let regionStartIdx = startIdx;
  for (let i = startIdx; i > 0; i--) {
    const cur = sorted[i];
    if (conflictStarts.has(cur.start.getTime())) break;
    const prev = sorted[i - 1];
    if (Math.abs(prev.end.getTime() - cur.start.getTime()) <= CONTIG_TOL_MS) {
      regionStartIdx = i - 1;
    } else {
      break;
    }
  }

  const regionSegs = sorted.slice(regionStartIdx, startIdx + 1);
  const fdsDate = new Date(fds);
  const blocks = buildRestBlocksWithSleeper(regionSegs, fdsDate);

  // Most recent ≥10h rest in the contiguous region (single-reset fallback).
  let fullReset = null;
  for (const b of blocks) {
    if (b.duration >= MS.QUAL_REST && b.end.getTime() <= fds) fullReset = b;
  }
  const tFull = fullReset ? fullReset.end.getTime() : -Infinity;

  // Split pairings — only confirmable blocks (no inferred boundaries).
  const confirmable = blocks.filter(b => blockConfirmableForSplit(b, regionSegs));
  const pairings = enumerateValidPairings(confirmable, fdsDate, tFull);
  let splitSel = null;
  if (pairings.length) splitSel = selectAuthoritativeSplit(pairings, regionSegs, fdsDate);

  let governing;
  if (splitSel) {
    const p = splitSel.pairing;
    governing = {
      type: 'split', referenceTime: p.first.end, effectiveTime: p.second.end,
      secondDuration: p.second.duration, block: null, split: { status: 'active', pairing: p, clocks: splitSel.clocks },
      unverified: false,
    };
  } else if (fullReset) {
    governing = {
      type: 'full', referenceTime: fullReset.end, effectiveTime: fullReset.end,
      secondDuration: 0, block: fullReset, split: null, unverified: false,
    };
  } else {
    return unverified('No qualifying split-sleeper pair or ≥10h reset found in the contiguous timeline before driving.');
  }

  // Inferred-rest note: the rest segment ending at firstDrive whose start was
  // inferred. When a qualifying anchor (split or ≥10h) was found contiguously
  // (not unverified), flag the inferred start for driver verification.
  const preDriveRestSeg = regionSegs.find(s =>
    REST_STATUSES.includes(s.duty_status) && Math.abs(s.end.getTime() - fds) <= CONTIG_TOL_MS
  );
  if (preDriveRestSeg && preDriveRestSeg.field_provenance && preDriveRestSeg.field_provenance.start_time === 'inferred') {
    governing.inferredRestNote = 'Rest period start was inferred — verify.';
  }
  return governing;
}

// ---------------------------------------------------------------------------
// 11-HOUR DRIVING LIMIT (split-aware)
// Driving accumulated from the governing reference point to now. Under a split,
// this includes driving between and after the paired periods.
// ---------------------------------------------------------------------------
export function computeDrivingLimit(segments, now = new Date(), governing) {
  if (!governing) governing = computeGoverningReset(segments, now);
  if (!governing || governing.type === 'none' || !governing.referenceTime) {
    return { applicable: false, referenceType: 'none', drivingUsedMs: 0, drivingRemainingMs: MS.DRIVE_LIMIT, expiresAt: null, tourStart: null };
  }
  const ref = governing.referenceTime;
  let drivingUsed = 0;
  for (const seg of segments) {
    if (seg.duty_status !== 'DRIVING') continue;
    if (seg.end <= ref) continue;
    const s = seg.start < ref ? ref : seg.start;
    const e = seg.end > now ? now : seg.end;
    if (e > s) drivingUsed += (e - s);
  }
  const remaining = Math.max(0, MS.DRIVE_LIMIT - drivingUsed);
  return {
    applicable: true,
    referenceType: governing.type,
    tourStart: ref,
    drivingUsedMs: drivingUsed,
    drivingRemainingMs: remaining,
    expiresAt: null,
  };
}

// ---------------------------------------------------------------------------
// 14-HOUR DRIVING WINDOW (split-aware)
// Under a full reset: wall-clock elapsed from the reference (no exclusions).
// Under a split: wall-clock elapsed from the end of the first qualifying
// period, minus the second qualifying period's rest (the paired rest does not
// count). The first period is before the reference point and so is excluded.
// ---------------------------------------------------------------------------
export function compute14HourWindow(segments, now = new Date(), governing) {
  if (!governing) governing = computeGoverningReset(segments, now);
  if (!governing || governing.type === 'none' || !governing.referenceTime) {
    return { applicable: false, referenceType: 'none', windowStart: null, elapsedMs: 0, excludedMs: 0, remainingMs: MS.WINDOW, expiresAt: null };
  }
  const ref = governing.referenceTime;
  const wallElapsed = Math.max(0, now - ref);
  let countable = wallElapsed;
  let excluded = 0;
  if (governing.type === 'split') {
    excluded = governing.secondDuration || 0;
    countable = Math.max(0, wallElapsed - excluded);
  }
  const remaining = Math.max(0, MS.WINDOW - countable);
  const expiresAt = new Date(ref.getTime() + MS.WINDOW + excluded);
  return {
    applicable: true,
    referenceType: governing.type,
    windowStart: ref,
    elapsedMs: countable,
    excludedMs: excluded,
    remainingMs: remaining,
    expiresAt,
  };
}

// ---------------------------------------------------------------------------
// 30-MINUTE BREAK
// After 8 CUMULATIVE DRIVING hours without a qualifying 30-minute interruption
// (Off Duty / Sleeper / On-Duty-Not-Driving with no driving during the 30
// consecutive minutes), driving must stop. Based on actuals — NOT reduced by
// split-sleeper treatment.
// ---------------------------------------------------------------------------
export function compute30MinBreak(segments, now = new Date()) {
  const restBlocks = buildRestBlocks(segments);
  let lastQualRestEnd = null;
  for (const b of restBlocks) {
    if (b.duration >= MS.QUAL_REST && b.end <= now) lastQualRestEnd = b.end;
  }
  let drivingSinceBreak = 0;
  let breakEnd = lastQualRestEnd ? new Date(lastQualRestEnd) : null;
  for (const seg of segments) {
    if (seg.end <= (breakEnd || 0)) continue;
    const s = seg.start < breakEnd ? breakEnd : seg.start;
    const e = seg.end > now ? now : seg.end;
    if (e <= s) continue;
    if (seg.duty_status === 'DRIVING') {
      drivingSinceBreak += (e - s);
    } else if (seg.duty_status === 'ON_DUTY' || REST_STATUSES.includes(seg.duty_status)) {
      if ((e - s) >= MS.BREAK_REQ) {
        breakEnd = new Date(e);
        drivingSinceBreak = 0;
      }
    }
  }
  return {
    drivingAccumulatedMs: drivingSinceBreak,
    remainingBeforeBreakMs: Math.max(0, MS.BREAK_GAP - drivingSinceBreak),
    satisfied: drivingSinceBreak < MS.BREAK_GAP,
    breakRequired: drivingSinceBreak >= MS.BREAK_GAP,
  };
}

// ---------------------------------------------------------------------------
// 60/7 and 70/8 CYCLE — total ON_DUTY + DRIVING across the lookback window.
// Based on actuals; NOT reduced by split-sleeper treatment.
// ---------------------------------------------------------------------------
// Daily On-Duty (Driving + On Duty Not Driving) totals for the last `numDays`
// local calendar days ending on `now`'s local date.
//
// Day boundaries are resolved per CALENDAR DATE (shiftDateKey → local midnight
// → next local midnight), never as midnight ± 24h, so a DST transition inside
// the window cannot shift a day's window by an hour, duplicate a date key, or
// count the same hour twice. `opts.notBeforeMs` clips the window's start (used
// for a qualifying 34-hour restart: nothing before the restart counts).
export function getDailyTotals(segments, timezone, numDays, now = new Date(), opts = {}) {
  const t = now instanceof Date ? now : new Date(now);
  const notBeforeMs = Number.isFinite(opts.notBeforeMs) ? opts.notBeforeMs : null;
  const todayKey = dateKeyInTz(t, timezone);
  const totals = [];
  for (let i = numDays - 1; i >= 0; i--) {
    const key = shiftDateKey(todayKey, -i);
    const dayStart = localDayStart(key, timezone);
    const dayEnd = nextLocalMidnightInTz(key, timezone);
    // A day window never starts before the restart boundary. It is not
    // clamped to `now`: normalized segments already stop at `now` (an ongoing
    // status ends there and future-started events are excluded), so clamping
    // here would only truncate a PAST day's window when the caller evaluates
    // that day at a mid-day instant.
    const fromMs = notBeforeMs != null ? Math.max(dayStart.getTime(), notBeforeMs) : dayStart.getTime();
    const toMs = dayEnd.getTime();
    let onDuty = 0, driving = 0, offDuty = 0, sleeper = 0;
    if (toMs > fromMs) {
      for (const seg of segments) {
        const ss = Math.max(seg.start.getTime(), fromMs);
        const ee = Math.min(seg.end.getTime(), toMs);
        const d = ee - ss;
        if (d <= 0) continue;
        if (seg.duty_status === 'DRIVING') { driving += d; onDuty += d; }
        else if (seg.duty_status === 'ON_DUTY') { onDuty += d; }
        else if (seg.duty_status === 'OFF_DUTY') { offDuty += d; }
        else if (seg.duty_status === 'SLEEPER_BERTH') { sleeper += d; }
      }
    }
    totals.push({
      date: key,
      onDutyHours: onDuty / MS.HOUR,
      drivingHours: driving / MS.HOUR,
      offDutyHours: offDuty / MS.HOUR,
      sleeperHours: sleeper / MS.HOUR,
      isToday: key === todayKey,
    });
  }
  return totals;
}

// The most recent COMPLETED qualifying 34-hour restart (49 CFR 395.3(c)):
// 34 or more consecutive hours Off Duty / Sleeper Berth. buildRestBlocks only
// merges contiguously recorded rest, so an unlogged stretch can never be
// counted as a restart — it is verified rest or it is not a restart at all.
export function findLastQualifyingRestart(segments, now = new Date()) {
  const t = now instanceof Date ? now : new Date(now);
  const blocks = buildRestBlocks(segments || []);
  let last = null;
  for (const b of blocks) {
    if (b.duration >= MS.RESTART && b.end.getTime() <= t.getTime()) last = b;
  }
  return last;
}

// RECORDED-TODAY SUBTOTAL — the sum of SAVED Driving + On-Duty time actually
// recorded for `now`'s log date. This is the one cycle number that remains
// trustworthy even when the timeline has gaps or conflicts (computeHOS gates
// the full cycle math on validateTimeline and would otherwise surface a
// fabricated 0.00): it derives purely from persisted durations on the
// normalized timeline, never fills or assumes missing time, and returns
// decimal hours.
export function computeRecordedToday(rawEvents, timezone, now = new Date()) {
  const t = now instanceof Date ? now : new Date(now);
  const dayStart = startOfDayInTz(t, timezone);
  // Next LOCAL midnight, not +24h — a DST-transition day is 23 or 25 hours
  // long and the last (or extra) hour must not be dropped or double-counted.
  const dayEnd = nextLocalMidnightInTz(dateKeyInTz(t, timezone), timezone);
  const segs = normalizedSegments(rawEvents, t);
  let onDutyMs = 0;
  for (const seg of segs) {
    if (seg.duty_status !== 'DRIVING' && seg.duty_status !== 'ON_DUTY') continue;
    if (seg.end <= dayStart || seg.start >= dayEnd) continue;
    const s = seg.start < dayStart ? dayStart : seg.start;
    let e = seg.end > dayEnd ? dayEnd : seg.end;
    if (e > t) e = new Date(t);
    if (e <= s) continue;
    onDutyMs += (e - s);
  }
  return onDutyMs / MS.HOUR;
}

export function computeCycle(eventsOrSegments, cycleType, timezone, now = new Date()) {
  const cycle = CYCLES[cycleType] || CYCLES['70_8'];
  // Accept either normalized segments or raw stored events. Raw events carry
  // string timestamps that silently break the day-window arithmetic below
  // (string - string = NaN), which is what produced the recap's phantom
  // "Today: 0.00 hr" (NaN coerced to 0 at the display). Normalization is
  // idempotent for segments already normalized.
  const t = now instanceof Date ? now : new Date(now);
  const input = eventsOrSegments || [];
  const segments = input.some((s) => s && s.start_timestamp) ? normalizedSegments(input, t) : input;

  // Nominal window: the last `cycle.days` local calendar days, ending today.
  const windowStartMs = localDayStart(shiftDateKey(dateKeyInTz(t, timezone), -(cycle.days - 1)), timezone).getTime();

  // 34-HOUR RESTART (49 CFR 395.3(c)): a VERIFIED qualifying 34-hour rest
  // inside the window restarts the accumulation — hours worked before its end
  // no longer count, so the driver's cycle balance returns to the full limit.
  // Without this the cycle kept charging the driver for pre-restart days and
  // understated available hours. Only contiguously recorded rest qualifies
  // (see findLastQualifyingRestart); an unlogged stretch is never a restart.
  const restart = findLastQualifyingRestart(segments, t);
  const restartEndMs = restart && restart.end.getTime() > windowStartMs ? restart.end.getTime() : null;
  const effectiveStartMs = restartEndMs != null ? restartEndMs : windowStartMs;

  const totals = getDailyTotals(segments, timezone, cycle.days, t, { notBeforeMs: effectiveStartMs });
  const cycleUsed = totals.reduce((sum, d) => sum + d.onDutyHours, 0);
  const cycleRemaining = Math.max(0, cycle.limit - cycleUsed);
  // "Hours returning after midnight" = the hours the OLDEST day of the window
  // stops counting tomorrow. Days before a restart contribute 0, so nothing
  // returns from them — the balance simply stays where the restart put it.
  const oldestDayHours = totals[0] ? totals[0].onDutyHours : 0;
  const returningTomorrow = Math.max(0, cycle.limit - (cycleUsed - oldestDayHours));
  return {
    cycleType,
    cycleLimit: cycle.limit,
    cycleDays: cycle.days,
    cycleUsedHours: cycleUsed,
    cycleRemainingHours: cycleRemaining,
    returningTomorrowHours: returningTomorrow,
    dailyTotals: totals,
    windowStart: new Date(effectiveStartMs),
    restartApplied: restartEndMs != null,
    restartEnd: restartEndMs != null ? new Date(restartEndMs) : null,
    recordedTodayHours: computeRecordedToday(segments, timezone, t),
    historyComplete: true,
  };
}

// ---------------------------------------------------------------------------
// SUFFICIENT CYCLE HISTORY — has the driver accumulated enough LogbookAI
// records to cover the full 7/8-day cycle lookback window? When prior duty
// history was NOT entered during onboarding, cycle availability is only
// trustworthy once the in-app record spans the entire cycle window. Until
// then the engine must NOT treat unknown prior days as verified zero — the UI
// surfaces an "unverified" notice instead.
// ---------------------------------------------------------------------------
export function hasSufficientCycleHistory(rawEvents, cycleType, enteredPriorHistory, timezone, now = new Date()) {
  if (enteredPriorHistory) return true;
  const cycle = CYCLES[cycleType] || CYCLES['70_8'];
  const t = now instanceof Date ? now : new Date(now);
  const segments = normalizeEvents(rawEvents, t);
  if (!segments.length) return false;
  const windowStartMs = localDayStart(shiftDateKey(dateKeyInTz(t, timezone), -(cycle.days - 1)), timezone).getTime();
  // A verified 34-hour restart inside the window restarts the accumulation:
  // history before it can no longer affect the balance, so the cycle IS
  // verified from the restart's end even without older records on file.
  const restart = findLastQualifyingRestart(segments, t);
  if (restart && restart.end.getTime() > windowStartMs) return true;
  const earliest = segments.reduce((min, s) => (s.start.getTime() < min ? s.start.getTime() : min), segments[0].start.getTime());
  return earliest <= windowStartMs;
}

// ---------------------------------------------------------------------------
// 34-HOUR RESTART
// ---------------------------------------------------------------------------
export function compute34Restart(segments, now = new Date()) {
  const restBlocks = buildRestBlocks(segments);
  let completed = null;
  for (const b of restBlocks) {
    if (b.duration >= MS.RESTART && b.end <= now) {
      completed = { start: b.start, end: b.end, completed: true };
    }
  }
  let inProgress = null;
  const lastBlock = restBlocks[restBlocks.length - 1];
  if (lastBlock && lastBlock.end >= now && lastBlock.duration < MS.RESTART) {
    const remaining = MS.RESTART - lastBlock.duration;
    inProgress = {
      start: lastBlock.start,
      elapsedMs: lastBlock.duration,
      remainingMs: remaining,
      estimatedCompletion: new Date(now.getTime() + remaining),
      completed: false,
    };
  }
  return { completed, inProgress };
}

// ---------------------------------------------------------------------------
// DAILY GRID — 24-hour four-row graph for a given date (home-terminal TZ).
// Reads from the canonical normalized timeline (deduped, non-overlapping).
// Totals come from the canonical dailyTotals so a CURRENT day clips to `now`
// and a FUTURE date stays blank unless a real event legitimately falls in it.
// ---------------------------------------------------------------------------
export function getDailyGrid(rawEvents, dateStr, timezone, now = new Date()) {
  const segments = normalizeEvents(rawEvents, now);
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  const offset = tzOffsetMs(new Date(utcMidnight), timezone);
  const dayStart = new Date(utcMidnight - offset);
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600000);
  const t = now instanceof Date ? now : new Date(now);
  const isCurrent = dayStart.getTime() <= t.getTime() && t.getTime() < dayEnd.getTime();
  const isFuture = dayStart.getTime() >= t.getTime();
  const clipEnd = isCurrent ? t : dayEnd; // current day shows only up to now

  const rows = { OFF_DUTY: [], SLEEPER_BERTH: [], DRIVING: [], ON_DUTY: [] };
  const remarks = [];

  for (const seg of segments) {
    if (seg.end <= dayStart || seg.start >= dayEnd) continue;
    if (isFuture && seg.is_ongoing) continue; // ongoing never extends into a future day
    const s = seg.start < dayStart ? dayStart : seg.start;
    let e = seg.end > dayEnd ? dayEnd : seg.end;
    if (isCurrent && e > t) e = new Date(t); // clip to now on the current day
    if (e <= s) continue;
    const startHour = (s - dayStart) / MS.HOUR;
    const endHour = (e - dayStart) / MS.HOUR;
    rows[seg.duty_status].push({
      startHour, endHour,
      start: new Date(s), end: new Date(e),
      city: seg.city, state: seg.state, remark: seg.remark,
      id: seg.id,
    });
    remarks.push({
      time: new Date(s),
      status: seg.duty_status,
      city: seg.city, state: seg.state,
      remark: seg.remark,
      id: seg.id,
    });
  }
  remarks.sort((a, b) => a.time - b.time);
  const dt = canonicalDailyTotals(rawEvents, dateStr, timezone, t);
  const totals = {
    OFF_DUTY: dt.OFF_DUTY,
    SLEEPER_BERTH: dt.SLEEPER_BERTH,
    DRIVING: dt.DRIVING,
    ON_DUTY: dt.ON_DUTY,
  };
  const totalHours = dt.totalHours;
  return { dayStart, dayEnd, rows, totals, totalHours, remarks, isCurrent, isFuture };
}

// ---------------------------------------------------------------------------
// COMPLIANCE CHECK — deterministic analysis of HOS + data-quality issues.
// Uses split-aware 11h and 14h clocks.
// ---------------------------------------------------------------------------
export function runComplianceCheck(rawEvents, cycleType, timezone, now = new Date(), opts = {}) {
  const segments = normalizeEvents(rawEvents, now);
  const issues = { hos: [], missingInfo: [], docConflicts: [], suggestions: [] };

  // Gate ALL HOS-rule violations (11h/14h/break/cycle/overlap) on the SAME
  // canonical timeline validity check computeHOS uses. An invalid timeline
  // (unresolved gap, same-start conflict, duplicate events, etc.) means the
  // elapsed-time math behind these rules cannot be trusted — e.g. a fake gap
  // can make the 14-hour window look like it started a day ago, reporting a
  // 230+ hour "violation". HOS calculations and violations must go
  // unavailable together; never show a stale/fabricated violation while the
  // rest of the app says HOS is unavailable.
  const validity = validateTimeline(rawEvents, { now, dateStr: dateKeyInTz(now, timezone), timezone });
  if (!validity.valid) {
    issues.hos.push({
      rule: 'Timeline', severity: 'blocking',
      message: 'HOS calculations and violations are unavailable until the duty-status timeline is corrected (unresolved gap or conflict).',
    });
    if (!opts.historyComplete) {
      issues.missingInfo.push({ message: 'Cycle calculation incomplete — previous duty history required. Available hours may be overstated until prior days are entered.' });
    }
    if (opts.equipmentMissing) {
      issues.missingInfo.push({ message: 'Equipment (tractor/trailer) information is missing for one or more events.' });
    }
    if (issues.hos.length === 0 && issues.missingInfo.length === 0 && issues.docConflicts.length === 0) {
      issues.suggestions.push({ message: 'No issues detected by the current LogbookAI compliance checks.' });
    }
    return issues;
  }

  // Manual-mode trailing gap: rule math runs through the last VERIFIED record
  // so no violation is ever computed from unrecorded (unknown) time.
  const trailingGap = !!validity.hasTrailingGap && Number.isFinite(validity.lastCoveredMs);
  const evalNow = trailingGap ? new Date(validity.lastCoveredMs) : now;
  const governing = opts.governingOverride || computeGoverningReset(segments, evalNow);
  const drive = computeDrivingLimit(segments, evalNow, governing);
  const window = compute14HourWindow(segments, evalNow, governing);
  const brk = compute30MinBreak(segments, evalNow);
  const cycle = computeCycle(segments, cycleType, timezone, evalNow);

  // 11-hour / 14-hour — SKIPPED when the governing reset is unverified (the
  // contiguous backward walk stopped at a gap/conflict before any qualifying
  // split or ≥10h reset). Do not emit a violation or fabricate an overage.
  if (!opts.windowUnverified) {
    if (drive.applicable && drive.drivingUsedMs >= MS.DRIVE_LIMIT) {
      const over = drive.drivingUsedMs - MS.DRIVE_LIMIT;
      const sev = severityFor(over);
      issues.hos.push({ rule: '11-Hour Driving Limit', severity: sev, message: `11-hour driving limit exceeded by ${fmtDur(over)}. Further driving is a violation.` });
    } else if (drive.applicable && drive.drivingRemainingMs < MS.HOUR) {
      issues.hos.push({ rule: '11-Hour Driving Limit', severity: 'warning', message: `Less than 1 hour of driving remaining.` });
    }
    if (window.applicable && window.elapsedMs >= MS.WINDOW) {
      const over = window.elapsedMs - MS.WINDOW;
      const sev = severityFor(over);
      issues.hos.push({ rule: '14-Hour Driving Window', severity: sev, message: `14-hour driving window exceeded by ${fmtDur(over)}. Driving is not permitted without a qualifying rest or split-sleeper.` });
    }
  }
  // 30-min break
  if (brk.breakRequired) {
    issues.hos.push({ rule: '30-Minute Break', severity: 'warning', message: '30-minute qualifying interruption required before continuing to drive.' });
  }
  // cycle
  if (cycle.cycleRemainingHours === 0) {
    issues.hos.push({ rule: `${cycle.cycleLimit}-Hour / ${cycle.cycleDays}-Day Cycle`, severity: 'violation', message: `Cycle limit reached. No driving permitted until hours return or a 34-hour restart is completed.` });
  } else if (cycle.cycleRemainingHours < 1) {
    issues.hos.push({ rule: `${cycle.cycleLimit}-Hour / ${cycle.cycleDays}-Day Cycle`, severity: 'warning', message: `Less than 1 cycle hour remaining.` });
  }
  if (!opts.historyComplete) {
    issues.missingInfo.push({ message: 'Cycle calculation incomplete — previous duty history required. Available hours may be overstated until prior days are entered.' });
  }
  // Log completeness — SEPARATE from HOS: a current-day trailing gap does not
  // block the clocks above (all verified through lastCoveredMs), but it is
  // still a real, unrecorded stretch of duty time the driver must close.
  if (trailingGap) {
    issues.missingInfo.push({ rule: 'Log Completeness', message: `Your most recent duty-status record ends at ${fmtClock(validity.lastCoveredMs)}. HOS values are verified through that time; activity after it has not been recorded. Update your log to confirm your current HOS availability.` });
  }

  // Overlapping events
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].end > segments[i + 1].start) {
      issues.hos.push({ rule: 'Overlapping Events', severity: 'warning', message: `Two duty statuses overlap near ${fmtTime(segments[i].end)}.` });
      break;
    }
  }
  // Missing location
  for (const seg of segments) {
    if (!seg.city || !seg.state) {
      issues.missingInfo.push({ message: 'A duty-status event is missing city/state location.' });
      break;
    }
  }
  // 24-hour total — only a COMPLETED day must total 24h. The current day's
  // required coverage is midnight through now (evalNow), not a full 24h, so
  // this check is skipped for opts.isCurrentDay to avoid flagging today as
  // "incomplete" simply because the day hasn't finished yet.
  if (!opts.isCurrentDay && opts.dailyTotal !== undefined && Math.abs(opts.dailyTotal - 24) > 0.01) {
    issues.missingInfo.push({ message: `Duty totals for the selected day equal ${opts.dailyTotal.toFixed(2)} hours (should be 24).` });
  }
  if (opts.firstDrivingWithoutPretrip) {
    issues.missingInfo.push({ message: 'No pre-trip inspection acknowledgement recorded before the first Driving event of the work period.' });
  }
  if (opts.equipmentMissing) {
    issues.missingInfo.push({ message: 'Equipment (tractor/trailer) information is missing for one or more events.' });
  }

  if (issues.hos.length === 0 && issues.missingInfo.length === 0 && issues.docConflicts.length === 0) {
    issues.suggestions.push({ message: 'No issues detected by the current LogbookAI compliance checks.' });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
export function fmtDur(ms) {
  if (ms == null || isNaN(ms)) return '--';
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h} hr ${m} min`;
}
export function fmtHours(hours) {
  if (hours == null || isNaN(hours)) return '--';
  // True decimal hours: 15 minutes is 0.25 hr (never 0.15 — the minutes were
  // previously padded into the decimal position as if minutes were hundredths).
  return `${(Math.round(hours * 100) / 100).toFixed(2)} hr`;
}
export function fmtTime(date) {
  if (!date) return '--';
  return new Date(date).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
export function fmtClock(date, timezone) {
  if (!date) return '--';
  return new Date(date).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: timezone });
}
export function fmtHoursShort(ms) {
  if (ms == null) return '--';
  const h = ms / MS.HOUR;
  return Number.isInteger(h) ? `${h}h` : `${h.toFixed(1)}h`;
}

// ---------------------------------------------------------------------------
// MASTER: compute full HOS status from events (split-aware).
// ---------------------------------------------------------------------------
export function computeHOS(rawEvents, cycleType, timezone, now = new Date(), opts = {}) {
  const validity = validateTimeline(rawEvents, { now, dateStr: dateKeyInTz(now, timezone), timezone });
  // ZERO RECORDS — nothing has been logged, so there is no verified history to
  // anchor a 10-hour reset, a 14-hour window, or a cycle balance. An empty
  // timeline used to fall through to the trailing-gap path, which anchored
  // "verified through" at the start of the local day and then reported a full
  // 11h/14h/70h as though a reset had already occurred — permission to drive
  // invented from nothing. No records means UNDETERMINED. Nothing here fills
  // time, assumes Off Duty, or grants a fresh window.
  const noRecords = (validity.segments || []).length === 0;
  if (!validity.valid || noRecords) {
    // A gap or conflict ANYWHERE in the day makes the numeric HOS clocks
    // untrustworthy (correctly kept unavailable below) — but "what is my
    // status right now" is a much weaker question that doesn't depend on the
    // whole day being gap-free. Resolve it independently from the normalized
    // segments so Today still shows the driver's actual open status (e.g.
    // DRIVING since this morning) instead of "No active status" just because
    // an earlier, unrelated stretch of the day was never logged.
    const segs = normalizedSegments(rawEvents, now);
    let openStatus = null;
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i].start <= now) { openStatus = segs[i]; break; }
    }
    const nowMsInvalid = now instanceof Date ? now.getTime() : new Date(now).getTime();
    // OPT-IN PARTIAL / LAST-KNOWN PATH (Today screen): an INTERNAL gap
    // (between recorded events) no longer blanks every clock. Clocks
    // recalculated AS OF the last continuously recorded instant use only
    // verified recorded history, so they are returned with partial:true and
    // an availability that still withholds the current can-drive verdict —
    // they are never presented as current driving eligibility. Unresolved
    // data conflicts (duplicates, same-start, negative durations) never take
    // this path, and default callers (proposals, compliance, inspection)
    // are unchanged — only consumers passing allowPartial see it.
    if (opts.allowPartial && !noRecords) {
      const anchor = findPartialHosAnchor(rawEvents, now, timezone);
      if (anchor && anchor.instant.getTime() < nowMsInvalid) {
        const partial = computeHOS(rawEvents, cycleType, timezone, anchor.instant, { ...opts, allowPartial: false });
        if (partial.calculable) {
          return {
            ...partial,
            partial: true,
            partialAsOf: anchor.instant,
            // The wall-clock answer to "what is my status right now" (the open
            // status at `now`), not the pre-gap status the anchor-time
            // evaluation would produce.
            currentStatus: openStatus,
            availability: {
              status: 'verified_through',
              lastVerifiedAt: anchor.instant,
              unverifiedIntervalMs: Math.max(0, nowMsInvalid - anchor.instant.getTime()),
              partialHistory: true,
            },
            // Keep the PRIMARY validity (with its real blocking issues) so
            // callers can still see why the full day is not verified.
            validity,
            historyComplete: opts.historyComplete !== false,
          };
        }
      }
    }
    return {
      calculable: false, validity, currentStatus: openStatus,
      governing: { type: 'none', referenceTime: null, split: { status: 'none', note: 'Timeline correction required.' } },
      driving: { applicable: false, drivingUsedMs: 0, drivingRemainingMs: 0, expiresAt: null, tourStart: null },
      window14: { applicable: false, windowStart: null, elapsedMs: 0, remainingMs: 0, expiresAt: null },
      break30: { drivingAccumulatedMs: 0, remainingBeforeBreakMs: 0, satisfied: false, breakRequired: false },
      cycle: { cycleType, cycleLimit: cycleType === '60_7' ? 60 : 70, cycleDays: cycleType === '60_7' ? 7 : 8, cycleUsedHours: 0, cycleRemainingHours: 0, returningTomorrowHours: 0, dailyTotals: [], recordedTodayHours: computeRecordedToday(rawEvents, timezone, now) },
      restart: { completed: null, inProgress: null },
      split: { status: 'none', note: 'Timeline correction required.' },
      availability: { status: 'unverified', lastVerifiedAt: null },
      // Declared prior history describes the CYCLE balance only; it says
      // nothing about a current duty period, so with no records the clocks
      // stay unavailable — but a driver who declared their history is not
      // additionally mislabelled as having unverified history.
      historyComplete: noRecords ? opts.historyComplete !== false : false,
    };
  }
  const segments = validity.segments;
  // MANUAL-MODE TRAILING GAP — evaluate every clock through the last VERIFIED
  // record (validity.lastCoveredMs) instead of the wall clock. The trailing,
  // unrecorded stretch may contain unknown driving/on-duty time, so the values
  // below are "verified through lastVerifiedAt" — real, trustworthy HOS
  // history — while a current can-drive-now verdict is withheld
  // (result.availability.status = 'verified_through'). This is the root-cause
  // fix for Manual Mode requiring the final event to reach the current minute
  // before any clock would compute: a completed qualifying rest is verified
  // from the recorded timestamps alone. Live Tracking never takes this path —
  // its ongoing status already covers to `now`, so availability is 'verified'.
  const trailingGap = !!validity.hasTrailingGap && Number.isFinite(validity.lastCoveredMs);
  const lastVerifiedMs = trailingGap ? validity.lastCoveredMs : null;
  const evalNow = trailingGap ? new Date(lastVerifiedMs) : now;
  const governing = opts.governingOverride || computeGoverningReset(segments, evalNow);
  const driving = computeDrivingLimit(segments, evalNow, governing);
  const window14 = compute14HourWindow(segments, evalNow, governing);
  const break30 = compute30MinBreak(segments, evalNow);
  const cycle = computeCycle(segments, cycleType, timezone, evalNow);
  const restart = compute34Restart(segments, evalNow);
  const split = governing.split;

  let currentStatus = null;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].start <= now) { currentStatus = segments[i]; break; }
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const availability = trailingGap
    ? {
        status: 'verified_through',
        lastVerifiedAt: new Date(lastVerifiedMs),
        // Absolute size of the unrecorded stretch (display only).
        unverifiedIntervalMs: Math.max(0, nowMs - lastVerifiedMs),
      }
    : { status: 'verified', lastVerifiedAt: null, unverifiedIntervalMs: 0 };

  const result = {
    calculable: true,
    validity,
    currentStatus,
    governing,
    driving,
    window14,
    break30,
    cycle,
    restart,
    split,
    availability,
    historyComplete: opts.historyComplete !== false,
  };

  // Proposal-only unverified state: the contiguous backward walk could not
  // establish a governing reset (gap/conflict before any qualifying split or
  // ≥10h reset). Mark 14h/11h unverified so the display shows "--" rather than
  // a fabricated cross-day overage. Cycle retains its real/unverified state.
  if (opts.windowUnverified) {
    const reason = opts.windowUnverifiedReason || 'Rest history before driving could not be verified contiguously.';
    result.driving = { ...driving, applicable: false, unverified: true, unverifiedReason: reason };
    result.window14 = { ...window14, applicable: false, unverified: true, unverifiedReason: reason };
    result.governing = { ...governing, unverified: true };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Split insertion helper: given existing events and a new historical event,
// return the proposed set of segment changes needed to maintain a continuous
// timeline.
// ---------------------------------------------------------------------------
export function planEventInsertion(existingEvents, newEvent) {
  const segments = normalizeEvents([...existingEvents, newEvent]).sort((a, b) => a.start - b.start);
  const changes = [];
  for (const seg of segments) {
    changes.push({
      action: seg.id === newEvent.id ? 'insert' : (seg.original_event_id ? 'modify' : 'keep'),
      start_timestamp: seg.start.toISOString(),
      end_timestamp: seg.end.toISOString(),
      duty_status: seg.duty_status,
      city: seg.city, state: seg.state, remark: seg.remark,
    });
  }
  return changes;
}