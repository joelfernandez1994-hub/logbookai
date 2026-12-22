import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

// ---------------------------------------------------------------------------
// CYCLE RECAP (60/7 or 70/8) — PRESENTATION ONLY.
// Performs no HOS or cycle calculation of its own. It reads the numbers
// computeHOS() already produced on `hos.cycle` and formats/gates them with the
// SAME three-state contract used everywhere else:
//   state ∈ {'unavailable','unverified','real','exhausted'}
// Because computeHOS is gated by validateTimeline, an invalid timeline makes
// hos.cycle carry the same unavailable state on every screen, so Used and
// Available can never disagree between Today, Logs, Inspection and exports.
//
// The per-day rows come straight from the engine's dailyTotals (which already
// apply the carrier timezone's real calendar days and any qualifying 34-hour
// restart), so this component never recomputes or re-derives a total.
// ---------------------------------------------------------------------------

const fmtHM = (h) => {
  if (!Number.isFinite(h)) return '--';
  const totalMin = Math.round(h * 60);
  return `${Math.floor(totalMin / 60)} hr ${String(totalMin % 60).padStart(2, '0')} min`;
};

const fmtDay = (dateKey) => {
  if (!dateKey) return '--';
  return new Date(`${dateKey}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short', month: 'numeric', day: 'numeric', timeZone: 'UTC',
  });
};

const fmtClock = (date, tz) => {
  if (!date) return '--';
  return new Date(date).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
};

const UNAVAILABLE = { value: '--', note: 'Unavailable until timeline is valid', state: 'unavailable' };
const UNVERIFIED = { value: '--', note: 'Cycle unverified — prior history needed', state: 'unverified' };

function recapDisplay(hos, historyComplete) {
  const cyc = hos?.cycle || {};
  const cycleLimit = Number.isFinite(cyc.cycleLimit) ? cyc.cycleLimit : (cyc.cycleType === '60_7' ? 60 : 70);
  const cycleDays = Number.isFinite(cyc.cycleDays) ? cyc.cycleDays : (cyc.cycleType === '60_7' ? 7 : 8);

  const valid = !!(hos?.calculable && hos?.validity?.valid);
  if (!valid) {
    return { used: UNAVAILABLE, available: UNAVAILABLE, today: UNAVAILABLE, returningTomorrow: UNAVAILABLE, cycleLimit, cycleDays };
  }
  if (!historyComplete) {
    return { used: UNVERIFIED, available: UNVERIFIED, today: UNVERIFIED, returningTomorrow: UNVERIFIED, cycleLimit, cycleDays };
  }

  const usedH = Number.isFinite(cyc.cycleUsedHours) ? cyc.cycleUsedHours : 0;
  const remH = Number.isFinite(cyc.cycleRemainingHours) ? cyc.cycleRemainingHours : 0;
  const retH = Number.isFinite(cyc.returningTomorrowHours) ? cyc.returningTomorrowHours : NaN;
  const totals = Array.isArray(cyc.dailyTotals) ? cyc.dailyTotals : [];
  const todayH = totals.length ? totals[totals.length - 1]?.onDutyHours : NaN;
  const exhausted = remH <= 0;
  const usedNote = `${fmtHM(usedH)} used`;

  return {
    used: { value: fmtHM(usedH), note: '', state: 'real' },
    available: exhausted
      ? { value: '0 hr 00 min', note: usedNote, state: 'exhausted' }
      : { value: fmtHM(remH), note: usedNote, state: 'real' },
    today: { value: fmtHM(todayH), note: '', state: 'real' },
    returningTomorrow: { value: fmtHM(retH), note: '', state: 'real' },
    cycleLimit,
    cycleDays,
  };
}

export default function CycleRecap({ hos, historyComplete, agUnavailable = false, timezone, title, subtitle }) {
  const recap = recapDisplay(agUnavailable ? null : hos, historyComplete);
  const cyc = hos?.cycle || {};
  const rows = (!agUnavailable && historyComplete && Array.isArray(cyc.dailyTotals)) ? cyc.dailyTotals : [];
  const restartApplied = !!cyc.restartApplied && !!cyc.restartEnd;

  return (
    <div className="bg-card text-card-foreground rounded-xl p-3 mb-3 text-sm">
      <div className="font-semibold mb-1">
        {title || `${recap.cycleLimit}-Hour / ${recap.cycleDays}-Day Recap`}
      </div>
      {subtitle && <div className="text-[10px] text-muted-foreground -mt-1 mb-1.5">{subtitle}</div>}

      {rows.length > 0 && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs mb-2">
          {rows.map((d) => (
            <div key={d.date} className="flex items-baseline justify-between gap-2 text-muted-foreground">
              <span className={d.isToday ? 'font-semibold text-card-foreground' : ''}>{fmtDay(d.date)}</span>
              <span className={`tabular-nums ${d.isToday ? 'font-semibold text-card-foreground' : ''}`}>{d.onDutyHours.toFixed(2)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-1 text-xs text-muted-foreground">
        <div>
          <div>Used: {recap.used.value}</div>
          {recap.used.note && <div className="text-muted-foreground text-[11px]">{recap.used.note}</div>}
        </div>
        <div>
          <div>Available: {recap.available.value}</div>
          {recap.available.note && <div className="text-muted-foreground text-[11px]">{recap.available.note}</div>}
        </div>
        <div>
          <div>Today: {recap.today.value}</div>
          {recap.today.note && <div className="text-muted-foreground text-[11px]">{recap.today.note}</div>}
        </div>
        <div>
          <div>Back tomorrow: {recap.returningTomorrow.value}</div>
          {recap.returningTomorrow.note && <div className="text-muted-foreground text-[11px]">{recap.returningTomorrow.note}</div>}
        </div>
      </div>

      {restartApplied && (
        <div className="flex items-start gap-1.5 mt-2 text-[11px] text-muted-foreground">
          <RotateCcw className="w-3 h-3 mt-0.5 shrink-0" />
          <span>
            34-hour restart applied — a verified qualifying rest completed {fmtClock(cyc.restartEnd, timezone)}. Hours worked before
            that rest no longer count toward the {recap.cycleLimit}-hour cycle.
          </span>
        </div>
      )}

      {agUnavailable && (
        <div className="flex items-start gap-1.5 mt-2 text-[11px] text-warning-surface-foreground">
          <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />
          <span>A driver-claimed agricultural interval overlaps the cycle window — the cycle balance is unavailable, not estimated.</span>
        </div>
      )}
    </div>
  );
}