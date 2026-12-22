// ============================================================================
// LogbookAI — REGRESSION: Edit Log Graph must fit the viewport on mobile
// without horizontal scrolling, in BOTH view and edit mode.
// ----------------------------------------------------------------------------
// History:
//   Round 1 (this same investigation): the graph overflowed horizontally on
//   mobile in VIEW mode — duty-status labels clipped, a stray horizontal
//   scrollbar, the 24-hour timeline extending past the viewport. Root cause:
//   pxPerHour was computed from the FULL container width (label column +
//   graph together) as if it were only the graph's drawing width, so
//   contentW was always LEFT_W (84px) wider than the space available to show
//   it in, at every breakpoint.
//
//   Round 1's first fix made VIEW mode always fit 24h, but kept EDIT mode
//   zoomed in (6h/12h/24h tiers, scrollable) as an "intentional editing
//   interaction." In practice that read as a regression: opening Edit Log to
//   actually make a change immediately lost the full-day view and dropped
//   back into a cramped, scrolling, desktop-canvas-in-a-phone-viewport feel.
//
// Round 2 (this file): computeGraphLayout(containerW) always fits the full
// 24-hour day into the available width, in EVERY mode — no zoom tiers, no
// horizontal scroll, ever, as the primary interaction. Touch editing works
// at whatever per-hour pixel width the full day leaves on a given screen
// (drag-to-draw plus the exact-time EventSheet form for fine adjustment),
// rather than the graph zooming in to make room for finger precision.
// ============================================================================
import { describe, it, expect } from 'vitest';
import { computeGraphLayout, getLabelIntervalHours, LEFT_W } from './rodsGraphLayout';

describe('REGRESSION — the graph always fits the viewport, no horizontal overflow', () => {
  const widths = [320, 375, 390, 430, 768, 1024, 1440];

  it.each(widths)('at %dpx, contentW exactly equals containerW (no overflow, no scroll needed)', (w) => {
    const layout = computeGraphLayout(w);
    expect(layout.visibleHours).toBe(24);
    expect(layout.contentW).toBeCloseTo(w, 5);
  });

  it.each(widths)('at %dpx, the graph area never claims more than the space left after the label column', (w) => {
    const layout = computeGraphLayout(w);
    expect(layout.graphW).toBeCloseTo(w - LEFT_W, 5);
  });
});

describe('REGRESSION — the default (no second argument) is always the full day, exactly fit', () => {
  it('omitting the second argument defaults to visibleHours: 24, identical to explicitly passing 24', () => {
    const withDefault = computeGraphLayout(375);
    const withExplicit24 = computeGraphLayout(375, 24);
    expect(withDefault).toEqual(withExplicit24);
    expect(withDefault.visibleHours).toBe(24);
  });

  it('an explicit zoom window (e.g. 5h) intentionally produces a wider-than-viewport, legitimately scrollable content area', () => {
    const zoomed = computeGraphLayout(375, 5);
    expect(zoomed.visibleHours).toBe(5);
    expect(zoomed.contentW).toBeGreaterThan(375);
    // Still the same LEFT_W/pxPerHour relationship, just a different window.
    expect(zoomed.graphW).toBeCloseTo(zoomed.pxPerHour * 24, 5);
  });

  it('a phone width (375px) never produces a wider-than-viewport content area', () => {
    const layout = computeGraphLayout(375);
    expect(layout.contentW).toBeLessThanOrEqual(375 + 0.001);
  });

  it('the narrowest supported width (320px) still fits exactly, even though per-hour pixels are small', () => {
    const layout = computeGraphLayout(320);
    expect(layout.contentW).toBeCloseTo(320, 5);
    expect(layout.pxPerHour).toBeGreaterThan(0);
  });
});

// ============================================================================
// Round 3: keeping the full-24h-fit geometry from round 2 (never shrink the
// graph further) caused hour labels to overlap on a phone, since every one
// of the 24 hours still got a rendered TEXT label crammed into ~240-350px of
// graph width. getLabelIntervalHours() controls ONLY which ticks get a text
// label (the grid lines themselves stay full density via computeGraphLayout,
// unrelated to this) — exactly the widths requested: <=375px every 3h,
// 376-430px every 2h, above that the original every-hour density.
// ============================================================================
describe('REGRESSION — responsive hour-label density (labels must never overlap on a phone)', () => {
  it('<=375px labels every 3 hours', () => {
    expect(getLabelIntervalHours(320)).toBe(3);
    expect(getLabelIntervalHours(375)).toBe(3);
  });

  it('376-430px labels every 2 hours', () => {
    expect(getLabelIntervalHours(376)).toBe(2);
    expect(getLabelIntervalHours(390)).toBe(2);
    expect(getLabelIntervalHours(430)).toBe(2);
  });

  it('above 430px keeps the original every-hour (denser) labeling, unchanged', () => {
    expect(getLabelIntervalHours(431)).toBe(1);
    expect(getLabelIntervalHours(768)).toBe(1);
    expect(getLabelIntervalHours(1024)).toBe(1);
    expect(getLabelIntervalHours(1440)).toBe(1);
  });

  it('label interval never affects the underlying grid geometry (computeGraphLayout is untouched by it)', () => {
    // Same width, before/after the label-density feature existed: geometry
    // (visibleHours/pxPerHour/graphW/contentW) is identical regardless of
    // how many of those hours get a text label.
    const before = computeGraphLayout(375);
    getLabelIntervalHours(375); // calling it has no side effect on layout
    const after = computeGraphLayout(375);
    expect(after).toEqual(before);
  });
});
