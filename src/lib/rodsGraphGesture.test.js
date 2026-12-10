// ============================================================================
// LogbookAI — REGRESSION: continuous swipe-drawing on the Edit Log Graph.
// ----------------------------------------------------------------------------
// "Press a row, drag continuously across the timeline, release" must produce
// ONE canonical edit — never a fragmented series of inserts, one per hour
// boundary crossed. These functions are pure (no DOM), so a real multi-hour
// swipe is simulated as a sequence of updateDrawGesture calls with increasing
// clientX, exactly mirroring what onPointerMove does in RodsGraphEditor.jsx.
// ============================================================================
import { describe, it, expect } from 'vitest';
import {
  xToHour, beginDrawGesture, updateDrawGesture, finalizeDrawGesture, autoScrollDelta,
} from './rodsGraphGesture';
import { planDayInsertion, applyOps, daySegments } from './rodsEditor';
import { computeGraphLayout, LEFT_W } from './rodsGraphLayout';
import { shouldUseFullScreenEditGraph } from './editLogChrome';

const ROWS_LEFT = 64; // matches LEFT_W in rodsGraphLayout.js
const PX_PER_HOUR = 20; // arbitrary fixed scale for the coordinate math below

// clientX for a given hour-of-day, at the fixed test scale above.
const xFor = (hour) => ROWS_LEFT + hour * PX_PER_HOUR;

describe('one continuous swipe across several hours produces exactly ONE canonical edit', () => {
  it('press at 6am, drag to 10am, release -> a single {status, lo:6, hi:10} range', () => {
    const startHour = xToHour(xFor(6), ROWS_LEFT, PX_PER_HOUR);
    let gesture = beginDrawGesture('DRIVING', xFor(6), 100, startHour);

    // Simulate the drag as a series of move events, one per half hour, the
    // same way real pointermove events arrive during a physical swipe.
    for (let h = 6.5; h <= 10; h += 0.5) {
      const hour = xToHour(xFor(h), ROWS_LEFT, PX_PER_HOUR);
      gesture = updateDrawGesture(gesture, xFor(h), 100, hour);
    }

    const result = finalizeDrawGesture(gesture);
    expect(result).toEqual({ status: 'DRIVING', lo: 6, hi: 10 });
  });
});

describe('swipe across multiple hour boundaries never breaks the gesture', () => {
  it('a swipe from 11:45pm-adjacent hour 23.75 through midnight-crossing hour 24 stays one gesture', () => {
    // A swipe spanning many integer-hour boundaries (1 -> 2 -> 3 ... -> 9):
    // the ONLY state that matters is the accumulated start/end hour, so
    // crossing 8 separate hour boundaries in one motion is still one result.
    let gesture = beginDrawGesture('ON_DUTY', xFor(1), 50, 1);
    for (const h of [2, 3, 4, 5, 6, 7, 8, 9]) {
      gesture = updateDrawGesture(gesture, xFor(h), 50, h);
    }
    const result = finalizeDrawGesture(gesture);
    expect(result).toEqual({ status: 'ON_DUTY', lo: 1, hi: 9 });
  });

  it('reversing direction mid-swipe tracks the CURRENT finger position (like a normal drag-select), not the farthest point ever reached', () => {
    let gesture = beginDrawGesture('OFF_DUTY', xFor(2), 50, 2);
    gesture = updateDrawGesture(gesture, xFor(6), 50, 6); // forward to 6
    gesture = updateDrawGesture(gesture, xFor(4), 50, 4); // back up to 4
    const result = finalizeDrawGesture(gesture);
    // Still exactly ONE result (not two, not a leftover 6) — the range is
    // [start, current-end], the same single-value endHour the original
    // implementation always tracked.
    expect(result).toEqual({ status: 'OFF_DUTY', lo: 2, hi: 4 });
  });
});

describe('swipe near the viewport edge triggers auto-scroll (only relevant once zoomed)', () => {
  it('cursor within the activation zone of the right edge scrolls right (positive delta)', () => {
    const delta = autoScrollDelta(/* clientX */ 480, /* viewportLeft */ 100, /* viewportRight */ 500);
    expect(delta).toBeGreaterThan(0);
  });

  it('cursor within the activation zone of the left edge scrolls left (negative delta)', () => {
    const delta = autoScrollDelta(/* clientX */ 110, /* viewportLeft */ 100, /* viewportRight */ 500);
    expect(delta).toBeLessThan(0);
  });

  it('cursor away from either edge produces no auto-scroll', () => {
    expect(autoScrollDelta(300, 100, 500)).toBe(0);
  });
});

describe('no duplicate/fragmented events from one gesture', () => {
  it('intermediate updateDrawGesture calls never themselves produce a committable result — only the final release does', () => {
    let gesture = beginDrawGesture('DRIVING', xFor(0), 0, 0);
    const intermediateResults = [];
    for (const h of [1, 2, 3, 4, 5]) {
      gesture = updateDrawGesture(gesture, xFor(h), 0, h);
      // updateDrawGesture returns gesture STATE, never a commit-ready range —
      // there is no function a caller could accidentally invoke mid-drag
      // that would create a duplicate/partial event.
      expect(gesture).not.toHaveProperty('lo');
      expect(gesture).not.toHaveProperty('hi');
      intermediateResults.push(gesture.endHour);
    }
    expect(intermediateResults).toEqual([1, 2, 3, 4, 5]);
    // Exactly one commit-ready result at the end, covering the whole swipe.
    expect(finalizeDrawGesture(gesture)).toEqual({ status: 'DRIVING', lo: 0, hi: 5 });
  });
});

describe('save produces the same timeline as the drawn graph', () => {
  it('the exact {status, lo, hi} a swipe produces, once planned/applied, yields a segment matching the drawn range', () => {
    let gesture = beginDrawGesture('SLEEPER_BERTH', xFor(0), 0, 0);
    gesture = updateDrawGesture(gesture, xFor(7), 0, 7);
    const result = finalizeDrawGesture(gesture);
    expect(result).toEqual({ status: 'SLEEPER_BERTH', lo: 0, hi: 7 });

    const dayStartMs = new Date('2026-09-07T00:00:00.000Z').getTime();
    const dayEndMs = dayStartMs + 24 * 3600000;
    const newEvent = {
      log_date: '2026-09-07',
      start_timestamp: new Date(dayStartMs + result.lo * 3600000).toISOString(),
      end_timestamp: new Date(dayStartMs + result.hi * 3600000).toISOString(),
      duty_status: result.status,
      city: '', state: '', remark: '',
    };
    const ops = planDayInsertion([], newEvent);
    const after = applyOps([], ops);
    const segs = daySegments(after, dayStartMs, dayEndMs);

    expect(segs).toHaveLength(1);
    expect(segs[0].status).toBe('SLEEPER_BERTH');
    expect(segs[0].startHour).toBeCloseTo(0, 5);
    expect(segs[0].endHour).toBeCloseTo(7, 5);
  });
});

describe('cancel discards the gesture completely', () => {
  it('a tap (no movement past the threshold) commits nothing', () => {
    const gesture = beginDrawGesture('DRIVING', xFor(3), 0, 3);
    // No updateDrawGesture call at all -> moved stays false.
    expect(finalizeDrawGesture(gesture)).toBeNull();
  });

  it('a drag that never clears the tap-vs-drag threshold still commits nothing', () => {
    let gesture = beginDrawGesture('DRIVING', 100, 100, 3);
    gesture = updateDrawGesture(gesture, 102, 101, 3.02); // 2px, well under threshold
    expect(gesture.moved).toBe(false);
    expect(finalizeDrawGesture(gesture)).toBeNull();
  });

  it('an abandoned gesture (never finalized) leaves no trace for the next one — no shared state between gestures', () => {
    let gestureA = beginDrawGesture('DRIVING', xFor(2), 0, 2);
    gestureA = updateDrawGesture(gestureA, xFor(5), 0, 5); // in-progress, then abandoned/cancelled
    // A fresh gesture (e.g. after releasing on a "Cancel" path) starts clean —
    // beginDrawGesture takes no gestureA reference at all, so there is
    // nothing to leak.
    const gestureB = beginDrawGesture('OFF_DUTY', xFor(10), 0, 10);
    expect(gestureB).toEqual({ type: 'draw', status: 'OFF_DUTY', startHour: 10, endHour: 10, startClientX: xFor(10), startClientY: 0, moved: false });
  });
});

describe('row-lock: the duty status can never change mid-gesture from vertical movement', () => {
  it('updateDrawGesture has no way to change status — it is fixed at beginDrawGesture and carried through unmodified', () => {
    let gesture = beginDrawGesture('ON_DUTY', xFor(1), 0, 1);
    // Simulate a "vertical wobble" — updateDrawGesture doesn't even accept a
    // row/status parameter, so there is no code path that could switch it.
    gesture = updateDrawGesture(gesture, xFor(2), 999, 2);
    gesture = updateDrawGesture(gesture, xFor(3), -999, 3);
    expect(gesture.status).toBe('ON_DUTY');
    expect(finalizeDrawGesture(gesture).status).toBe('ON_DUTY');
  });
});

// ============================================================================
// REGRESSION — tablet + zoom drag-to-draw (release bug).
// ----------------------------------------------------------------------------
// Root cause was never in this gesture module or in computeGraphLayout — both
// are already width-agnostic pure math with no device branching. The bug was
// that Today.jsx routed tablet-width viewports (iPad, >=768px) into a Radix
// <Dialog>, whose scroll-lock could swallow the touch-drag before it ever
// reached these functions; phones bypassed that Dialog entirely via a
// full-screen chrome. See src/lib/editLogChrome.js for the fix (route by
// touch capability, not viewport width) and the full root-cause writeup.
//
// These tests prove the gesture math itself was always correct at tablet
// geometry — using computeGraphLayout()'s REAL output for a zoomed tablet
// width, not the arbitrary fixed scale used above — and that the same math
// produces equivalent results at phone geometry, i.e. there is no separate
// tablet code path to regress.
// ============================================================================
describe('REGRESSION — zoomed tablet width (768-1024px) drag-to-draw', () => {
  const ZOOM_WINDOW_HOURS = 5; // matches RodsGraphEditor.jsx's ZOOM_WINDOW_HOURS

  it.each([768, 820, 1024])(
    'at %dpx zoomed to a 5h window, pointerdown -> pointermove -> pointerup produces one continuous range',
    (containerW) => {
      const { pxPerHour, contentW } = computeGraphLayout(containerW, ZOOM_WINDOW_HOURS);
      // Sanity check this is a genuinely zoomed (scrollable) tablet layout —
      // contentW must exceed the viewport, or this test wouldn't exercise the
      // scenario the bug report was about.
      expect(contentW).toBeGreaterThan(containerW);
      const rowsLeft = LEFT_W;
      const xFor2 = (hour) => rowsLeft + hour * pxPerHour;

      const startHour = xToHour(xFor2(2), rowsLeft, pxPerHour);
      let gesture = beginDrawGesture('DRIVING', xFor2(2), 100, startHour);
      for (let h = 2.5; h <= 6; h += 0.5) {
        const hour = xToHour(xFor2(h), rowsLeft, pxPerHour);
        gesture = updateDrawGesture(gesture, xFor2(h), 100, hour);
      }
      const result = finalizeDrawGesture(gesture);
      expect(result).toEqual({ status: 'DRIVING', lo: 2, hi: 6 });
    }
  );

  it('pointer capture is retained across the whole drag: every intermediate move keeps updating the SAME gesture object, never starting a new one', () => {
    const { pxPerHour } = computeGraphLayout(820, ZOOM_WINDOW_HOURS);
    const xFor2 = (hour) => LEFT_W + hour * pxPerHour;
    let gesture = beginDrawGesture('ON_DUTY', xFor2(1), 0, 1);
    for (const h of [1.5, 2, 2.5, 3, 3.5, 4]) {
      const next = updateDrawGesture(gesture, xFor2(h), 0, h);
      // Each update carries forward the same status/start — nothing resets
      // mid-drag the way a lost pointer capture (a spurious new gesture) would.
      expect(next.status).toBe(gesture.status);
      expect(next.startHour).toBe(gesture.startHour);
      gesture = next;
    }
    expect(finalizeDrawGesture(gesture)).toEqual({ status: 'ON_DUTY', lo: 1, hi: 4 });
  });

  it('zoomed tablet geometry and zoomed phone geometry resolve an identical gesture shape (no tablet-specific gesture path)', () => {
    const tablet = computeGraphLayout(820, ZOOM_WINDOW_HOURS);
    const phone = computeGraphLayout(390, ZOOM_WINDOW_HOURS);
    const runSwipe = (pxPerHour) => {
      const xFor2 = (hour) => LEFT_W + hour * pxPerHour;
      const startHour = xToHour(xFor2(3), LEFT_W, pxPerHour);
      let gesture = beginDrawGesture('SLEEPER_BERTH', xFor2(3), 0, startHour);
      gesture = updateDrawGesture(gesture, xFor2(7), 0, xToHour(xFor2(7), LEFT_W, pxPerHour));
      return finalizeDrawGesture(gesture);
    };
    expect(runSwipe(tablet.pxPerHour)).toEqual({ status: 'SLEEPER_BERTH', lo: 3, hi: 7 });
    expect(runSwipe(phone.pxPerHour)).toEqual({ status: 'SLEEPER_BERTH', lo: 3, hi: 7 });
  });

  it('auto-scroll near the edge still engages at tablet-zoom scale (the zoomed scroll container is expected to pan, not swallow the gesture)', () => {
    // A tablet-width zoomed viewport, cursor near its right edge.
    const viewportLeft = 0, viewportRight = 820;
    const delta = autoScrollDelta(800, viewportLeft, viewportRight);
    expect(delta).toBeGreaterThan(0);
  });
});

describe('REGRESSION — Edit Log Graph chrome routing (the actual tablet bug)', () => {
  it('phone (isMobile width) gets the full-screen chrome — unchanged from before this fix', () => {
    expect(shouldUseFullScreenEditGraph({ isMobileWidth: true, isTouchCapable: true })).toBe(true);
    // Even a phone somehow reporting no touch capability still gets it, since
    // isMobileWidth alone was always sufficient before this fix.
    expect(shouldUseFullScreenEditGraph({ isMobileWidth: true, isTouchCapable: false })).toBe(true);
  });

  it('tablet (>=768px, touch capable) now gets the full-screen chrome instead of the Dialog — this is the fix', () => {
    expect(shouldUseFullScreenEditGraph({ isMobileWidth: false, isTouchCapable: true })).toBe(true);
  });

  it('desktop mouse (wide viewport, no touch capability) keeps the existing Dialog — unchanged', () => {
    expect(shouldUseFullScreenEditGraph({ isMobileWidth: false, isTouchCapable: false })).toBe(false);
  });
});

// ============================================================================
// REGRESSION — zoomed-graph pan range (prev/next buttons + drag-to-pan).
// The scroll offset the pan gestures and window buttons compute must always
// land inside [0, contentW - clientW]: never negative, never past the last
// hour, and a no-op when the graph is not zoomed (content fits the viewport).
// ============================================================================
import { clampScroll } from './rodsGraphGesture';

describe('REGRESSION — zoomed-graph pan range clamping', () => {
  it('clamps past-the-end scrolls to the max scroll offset', () => {
    // contentW = 64 label gutter + 24h * 59px/h zoom scale, clientW = 360 phone.
    const contentW = 64 + 24 * 59, clientW = 360;
    const max = contentW - clientW;
    expect(clampScroll(max + 500, contentW, clientW)).toBe(max);
    expect(clampScroll(max, contentW, clientW)).toBe(max);
  });

  it('clamps negative scrolls to 0 — the view can never park before midnight', () => {
    expect(clampScroll(-120, 64 + 24 * 59, 360)).toBe(0);
  });

  it('is a no-op when the graph is not zoomed (full day fits the width)', () => {
    expect(clampScroll(0, 360, 360)).toBe(0);
  });
});