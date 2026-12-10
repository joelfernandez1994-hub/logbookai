import { describe, it, expect } from 'vitest';
import { planReplaceRange, planInsert } from './timelineEngine';
import {
  validateInterpretResult, detectExplicitFactAlterations, isQuestionIntent, shouldOfferApply, replaceDayRange, normalizeStatus, neutralizeProposalLanguage,
} from './aiLayer';
import { parseVoiceCommand } from './voiceParser';

const tz = 'America/Chicago';

describe('aiLayer.validateInterpretResult', () => {
  it('normalizes SLEEPER -> SLEEPER_BERTH and start_time -> start_timestamp', () => {
    const { valid, normalized } = validateInterpretResult({
      intent: 'add_events',
      summary: "Here's your morning sleeper period",
      proposed_events: [
        { start_time: '2026-08-20T11:00:00Z', end_time: '2026-08-20T15:00:00Z', status: 'SLEEPER', city: 'Miami', state: 'FL', activity: 'Sleeper', remark: '' },
      ],
    });
    expect(valid).toBe(true);
    expect(normalized.proposed_events[0].duty_status).toBe('SLEEPER_BERTH');
    expect(normalized.proposed_events[0].start_timestamp).toBe('2026-08-20T11:00:00Z');
    expect(normalized.proposed_events[0].end_timestamp).toBe('2026-08-20T15:00:00Z');
    expect(normalized.interpretation).toBe("Here's your morning sleeper period");
  });

  it('flags an invalid schema (missing start time, bad status) but still returns a normalized shape', () => {
    const { valid, errors, normalized } = validateInterpretResult({
      intent: 'add_events',
      proposed_events: [{ start_time: '', status: 'DRIVE', city: '', state: '' }],
    });
    expect(valid).toBe(false);
    expect(errors.some((e) => /missing a start time/.test(e))).toBe(true);
    expect(errors.some((e) => /invalid duty status/.test(e))).toBe(true);
    expect(normalized.proposed_events[0].duty_status).toBe('DRIVE'); // bad status preserved + flagged
  });

  it('falls back to add_events for an unknown intent', () => {
    const { normalized } = validateInterpretResult({ intent: 'bogus', proposed_events: [] });
    expect(normalized.intent).toBe('add_events');
  });

  it('preserves requires_clarification and clarification_question', () => {
    const { normalized } = validateInterpretResult({
      intent: 'clarification', requires_clarification: true,
      clarification_question: 'Did you mean 11:00 AM?', proposed_events: [],
    });
    expect(normalized.requires_clarification).toBe(true);
    expect(normalized.clarification_question).toBe('Did you mean 11:00 AM?');
  });
});

describe('explicit fact guard', () => {
  const facts = {
    times: [{ raw: '6:15 AM', normalized: '06:15' }],
    locations: [{ raw: 'Miami, FL', city: 'Miami', state: 'FL' }],
    statuses: [{ raw: 'driving', status: 'DRIVING' }],
  };
  const baseEvent = {
    start_timestamp: '2026-08-20T10:15:00Z', start_time_local: '2026-08-20T06:15:00',
    duty_status: 'DRIVING', city: 'Miami', state: 'FL',
    field_provenance: { start_time: 'explicit', end_time: 'inferred', status: 'explicit', city: 'explicit', state: 'explicit' },
    adjustments: [],
  };

  it('passes an exactly preserved explicit time, location, and status', () => {
    expect(detectExplicitFactAlterations([baseEvent], facts).blocking).toBe(false);
  });

  it('allows a visibly marked explicit-time adjustment', () => {
    const event = { ...baseEvent, start_time_local: '2026-08-20T06:30:00', adjustments: [{ field: 'start_time', original_stated_value: '6:15 AM', adjusted_value: '2026-08-20T06:30:00', reason: 'Resolved a 15-minute overlap.' }] };
    const guard = detectExplicitFactAlterations([event], facts);
    expect(guard.blocking).toBe(false);
    expect(guard.visibleAdjustments[0].original_stated_value).toBe('6:15 AM');
    expect(shouldOfferApply({ intent: 'add_events', proposed_events: [event], explicit_guard: guard })).toBe(true);
  });

  it('blocks a silently changed or inferred explicit time', () => {
    const event = { ...baseEvent, start_time_local: '2026-08-20T06:30:00', field_provenance: { ...baseEvent.field_provenance, start_time: 'inferred' } };
    const guard = detectExplicitFactAlterations([event], facts);
    expect(guard.blocking).toBe(true);
    expect(shouldOfferApply({ intent: 'add_events', proposed_events: [event], explicit_guard: guard })).toBe(false);
  });

  it('blocks a dropped explicit event/status', () => {
    const guard = detectExplicitFactAlterations([], facts);
    expect(guard.blocking).toBe(true);
    expect(guard.droppedExplicitEvents.some(issue => issue.type === 'status')).toBe(true);
  });

  it('does NOT block when a status word is restated for the same leg ("started driving" + "I drove from X to Y")', () => {
    // Regression: a real full-day narrative naturally says "driving" 6 times
    // (once as "started driving", again moments later as "I drove from A to
    // B" describing the SAME leg) while the proposal correctly contains only
    // 5 DRIVING events. The old per-mention 1:1 matcher treated this as a
    // dropped fact and silently blocked Apply for a completely valid,
    // complete proposal — this is the exact bug from the live Sept 4 report.
    const manyStatusFacts = {
      times: [],
      locations: [],
      statuses: [
        { raw: 'off duty', status: 'OFF_DUTY' }, { raw: 'off duty', status: 'OFF_DUTY' },
        { raw: 'on duty', status: 'ON_DUTY' }, { raw: 'on duty', status: 'ON_DUTY' }, { raw: 'on duty', status: 'ON_DUTY' },
        { raw: 'driving', status: 'DRIVING' }, { raw: 'drove', status: 'DRIVING' }, { raw: 'driving', status: 'DRIVING' },
      ],
    };
    const mk = (status) => ({ ...baseEvent, duty_status: status, field_provenance: { ...baseEvent.field_provenance, status: 'explicit' } });
    // Only ONE explicit event per status type — far fewer than the 8 word
    // mentions above — must still pass, because every TYPE is covered.
    const events = [mk('OFF_DUTY'), mk('ON_DUTY'), mk('DRIVING')];
    const guard = detectExplicitFactAlterations(events, manyStatusFacts);
    expect(guard.blocking).toBe(false);
    expect(guard.droppedExplicitEvents).toHaveLength(0);
  });

  it('still blocks when an ENTIRE status type is missing (the real failure mode this guard exists for)', () => {
    const facts2 = { times: [], locations: [], statuses: [{ raw: 'driving', status: 'DRIVING' }, { raw: 'driving', status: 'DRIVING' }] };
    const events = [{ ...baseEvent, duty_status: 'OFF_DUTY', field_provenance: { ...baseEvent.field_provenance, status: 'explicit' } }];
    const guard = detectExplicitFactAlterations(events, facts2);
    expect(guard.blocking).toBe(true);
    expect(guard.droppedExplicitEvents).toHaveLength(1); // one issue per missing TYPE, not per mention
    expect(guard.droppedExplicitEvents[0].type).toBe('status');
  });

  it('withholds Apply while clarification is required', () => {
    expect(shouldOfferApply({ intent: 'clarification', requires_clarification: true, proposed_events: [] })).toBe(false);
  });
});

describe('voice parser routing', () => {
  it('sends a complex multi-step timeline to OpenAI instead of collapsing segments', () => {
    const text = 'Yesterday I was off duty until 6:00 AM, on duty at 6:00 AM, driving at 6:15 AM, fuel at 9:30 AM, driving at 9:50 AM, unloading at 12:30 PM, then off duty at 1:15 PM.';
    expect(parseVoiceCommand(text, { now: new Date('2026-08-20T12:00:00Z'), timezone: 'America/Chicago' })).toMatchObject({ handled: false, reason: 'complex_timeline', fallback: 'ai' });
  });
});

describe('aiLayer intent branching', () => {
  it('treats question and hos_question as non-applying', () => {
    expect(isQuestionIntent('question')).toBe(true);
    expect(isQuestionIntent('hos_question')).toBe(true);
    expect(isQuestionIntent('add_events')).toBe(false);
  });

  it('offers Apply only for proposing intents with events and no fabrication refusal', () => {
    expect(shouldOfferApply({ intent: 'add_events', proposed_events: [{ start_timestamp: '2026-08-20T11:00:00Z', duty_status: 'DRIVING' }] })).toBe(true);
    expect(shouldOfferApply({ intent: 'replace_day', proposed_events: [{ start_timestamp: '2026-08-20T11:00:00Z', duty_status: 'ON_DUTY' }] })).toBe(true);
    expect(shouldOfferApply({ intent: 'question', proposed_events: [] })).toBe(false);
    expect(shouldOfferApply({ intent: 'add_events', proposed_events: [] })).toBe(false);
    expect(shouldOfferApply({ intent: 'add_events', refuses_fabrication: true, proposed_events: [{ start_timestamp: '2026-08-20T11:00:00Z', duty_status: 'DRIVING' }] })).toBe(false);
  });
});

describe('aiLayer.replaceDayRange', () => {
  it('returns a 24h window anchored at the target date in tz', () => {
    const { dayStart, dayEnd } = replaceDayRange('2026-08-20', tz);
    expect(dayEnd - dayStart).toBe(24 * 3600000);
    expect(dayStart.toISOString().startsWith('2026-08-20')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Canonical writer guarantees the AI layer relies on (replace vs append,
// duplicate / invalid rejection without writing).
// ---------------------------------------------------------------------------
describe('planReplaceRange (replace-day must REPLACE, not append)', () => {
  const existing = [
    { id: 'a', log_date: '2026-08-20', start_timestamp: '2026-08-20T13:00:00Z', end_timestamp: '2026-08-20T15:00:00Z', duty_status: 'DRIVING', is_ongoing: false },
    { id: 'b', log_date: '2026-08-20', start_timestamp: '2026-08-20T15:00:00Z', end_timestamp: '2026-08-20T17:00:00Z', duty_status: 'ON_DUTY', is_ongoing: false },
  ];
  const replacement = [
    { start_timestamp: '2026-08-20T13:00:00Z', end_timestamp: '2026-08-20T14:00:00Z', duty_status: 'ON_DUTY', remark: 'Fuel', is_ongoing: false },
  ];

  it('deletes events fully inside the range, not appends alongside them', () => {
    const ops = planReplaceRange(existing, '2026-08-20T13:00:00Z', '2026-08-20T17:00:00Z', replacement);
    expect(ops.deletes).toContain('a');
    expect(ops.deletes).toContain('b');
    expect(ops.creates.length).toBe(1);
    expect(ops.creates[0].duty_status).toBe('ON_DUTY');
  });

  it('truncates a cross-boundary event so the adjacent day is preserved', () => {
    const cross = [
      { id: 'x', log_date: '2026-08-20', start_timestamp: '2026-08-20T16:00:00Z', end_timestamp: '2026-08-20T20:00:00Z', duty_status: 'DRIVING', is_ongoing: false },
    ];
    const ops = planReplaceRange(cross, '2026-08-20T13:00:00Z', '2026-08-20T17:00:00Z', replacement);
    // x straddles the right edge -> its start is moved to rangeEnd (preserved), not deleted
    expect(ops.deletes).not.toContain('x');
    // (planReplaceRange emits canonical toISOString() values, i.e. with .000Z)
    expect(ops.updates.some((u) => u.id === 'x' && new Date(u.data.start_timestamp).getTime() === new Date('2026-08-20T17:00:00Z').getTime())).toBe(true);
    // the replacement event is inserted at the range start
    expect(ops.creates.some((c) => new Date(c.start_timestamp).getTime() === new Date('2026-08-20T13:00:00Z').getTime())).toBe(true);
  });
});

describe('planInsert (failed / invalid / duplicate writes nothing)', () => {
  it('rejects end-before-start as invalid and creates nothing', () => {
    const ops = planInsert([], {
      start_timestamp: '2026-08-20T15:00:00Z', end_timestamp: '2026-08-20T14:00:00Z',
      duty_status: 'DRIVING', is_ongoing: false,
    });
    expect(ops.invalid).toBe(true);
    expect(ops.creates.length).toBe(0);
  });

  it('rejects an exact duplicate (same start + status) and creates nothing', () => {
    const existing = [{ id: 'a', start_timestamp: '2026-08-20T15:00:00Z', end_timestamp: '2026-08-20T16:00:00Z', duty_status: 'DRIVING', is_ongoing: false }];
    const ops = planInsert(existing, { start_timestamp: '2026-08-20T15:00:00Z', duty_status: 'DRIVING', is_ongoing: false });
    expect(ops.duplicate).toBe(true);
    expect(ops.creates.length).toBe(0);
  });

  it('a cancellation (no apply call) leaves the existing timeline untouched', () => {
    // The writer is never invoked on Cancel; planInsert with no new event trivially
    // produces no creates, modelling "nothing written".
    const ops = planInsert([], { start_timestamp: '', duty_status: '', is_ongoing: false });
    expect(ops.invalid || ops.creates.length === 0).toBe(true);
  });
});

describe('normalizeStatus', () => {
  it('maps SLEEPER to SLEEPER_BERTH and uppercases', () => {
    expect(normalizeStatus('SLEEPER')).toBe('SLEEPER_BERTH');
    expect(normalizeStatus('driving')).toBe('DRIVING');
    expect(normalizeStatus('SLEEPER_BERTH')).toBe('SLEEPER_BERTH');
  });
});

describe('neutralizeProposalLanguage — AI must never claim a proposal is already saved', () => {
  it('rewrites the exact real captured phrasing ("I have logged your day...")', () => {
    const out = neutralizeProposalLanguage('I have logged your day starting in Atlanta, including your 15-minute pre-trip.');
    expect(out).not.toMatch(/i have logged/i);
    expect(out).toMatch(/here's what i'll log/i);
  });

  it('rewrites "Processed your full day log..."', () => {
    const out = neutralizeProposalLanguage('Processed your full day log from Atlanta to Gainesville.');
    expect(out).not.toMatch(/processed your/i);
  });

  it('rewrites the Spanish equivalent ("He registrado...")', () => {
    const out = neutralizeProposalLanguage('He registrado su estado fuera de servicio en Miami hasta las 06:00.');
    expect(out).not.toMatch(/he registrado/i);
    expect(out).toMatch(/registrar/i);
  });

  it('leaves ordinary proposal-framed text completely untouched', () => {
    const text = "Here's what I'll log if you approve: off duty until 6, then driving.";
    expect(neutralizeProposalLanguage(text)).toBe(text);
  });

  it('validateInterpretResult applies the backstop to both interpretation and summary', () => {
    const { normalized } = validateInterpretResult({
      intent: 'add_events',
      summary: 'I have logged your day.',
      proposed_events: [],
    });
    expect(normalized.interpretation).not.toMatch(/i have logged/i);
    expect(normalized.summary).not.toMatch(/i have logged/i);
  });
});