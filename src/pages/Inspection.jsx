import { useState, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useDriverData } from '@/hooks/useDriverData';
import { getDailyGrid, computeHOS, hasSufficientCycleHistory, dateKeyInTz, shiftDateKey } from '@/lib/hosEngine';
import { deriveHosDisplay } from '@/lib/proposalValidation';
import LogGraph from '@/components/LogGraph';
import LogExportSheet from '@/components/LogExportSheet';
import { getCertifications, getAllEvents, getDocuments, getAgriculturalClaims } from '@/lib/driverData';
import { evaluateAgriculturalClocks } from '@/lib/agriculturalClaims';
import ClaimBanner from '@/components/agricultural/ClaimBanner';
import { getDvirs } from '@/lib/dvirData';
import { getAllDailySummaries } from '@/lib/tripSync';
import { generateLogsPdf } from '@/lib/pdfGenerator';
import { resolvePreferredMph } from '@/lib/mileageSpeed';
import { Button } from '@/components/ui/button';
import { ChevronLeft, ChevronRight, Share2, X, ShieldCheck } from 'lucide-react';
import TimezoneIndicator from '@/components/TimezoneIndicator';
import CurrentAvailabilityNotice from '@/components/CurrentAvailabilityNotice';
import InspectionLogDetails from '@/components/InspectionLogDetails';
import CycleRecap from '@/components/CycleRecap';

export default function Inspection() {
  const { t } = useTranslation();
  const { profile, carrier } = useDriverData(9);
  const [events, setEvents] = useState([]);
  const [certifications, setCertifications] = useState([]);
  const [dvirs, setDvirs] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [dailySummaries, setDailySummaries] = useState([]);
  const [claims, setClaims] = useState([]);
  const [dayOffset, setDayOffset] = useState(0); // 0 = today, -7 = 7 days ago
  const [showExport, setShowExport] = useState(false);

  const tz = carrier?.home_terminal_timezone || 'America/Chicago';
  const cycleType = carrier?.hos_cycle || '70_8';

  useEffect(() => {
    (async () => {
      const [ev, certs, dv, docs, sums, cl] = await Promise.all([getAllEvents(), getCertifications(9), getDvirs(30), getDocuments(30), getAllDailySummaries(), getAgriculturalClaims()]);
      setEvents(ev || []);
      setCertifications(certs || []);
      setDvirs(dv || []);
      setDocuments(docs || []);
      setDailySummaries(sums || []);
      setClaims(cl || []);
    })();
  }, []);

  // The day strip walks CALENDAR dates, not now − n×24h: across a DST change
  // 24-hour arithmetic can land on the same local date twice or skip one
  // entirely, which is exactly how a day's log could vanish from the strip.
  const dayKeys = useMemo(() => {
    const keys = [];
    const todayKey = dateKeyInTz(new Date(), tz);
    for (let i = -7; i <= 0; i++) keys.push(shiftDateKey(todayKey, i));
    return keys;
  }, [tz]);

  const selectedKey = dayKeys[Math.max(0, Math.min(7, dayOffset + 7))];
  const grid = useMemo(() => getDailyGrid(events, selectedKey, tz), [events, selectedKey, tz]);
  // Evaluate the CURRENT day as of NOW: a completed-day evaluation against
  // midnight marked every manual-mode day invalid the moment its last record
  // ended (the same trailing-gap coupling fixed in validateTimeline). Past
  // days still evaluate at their real day-end.
  const [inspNow, setInspNow] = useState(new Date());
  useEffect(() => { const t2 = setTimeout(() => setInspNow(new Date()), 30000); return () => clearTimeout(t2); }, [inspNow]);
  // A completed day is evaluated one millisecond BEFORE the next local
  // midnight. `grid.dayEnd` IS that next midnight, so its local date key is the
  // FOLLOWING day — evaluating exactly at dayEnd shifted the 7/8-day cycle
  // window (and the day's coverage validation) one day forward, which is why a
  // past day's recap could show an empty "tomorrow" row and a missing real one.
  const hosEvalNow = grid.isCurrent ? inspNow : new Date(grid.dayEnd.getTime() - 1);
  // Same evaluation instant as the HOS calculation, so the sufficiency verdict
  // and the cycle window can never describe different days.
  const historyComplete = useMemo(
    () => hasSufficientCycleHistory(events, cycleType, profile?.entered_prior_history, tz, hosEvalNow),
    [events, cycleType, profile, tz, hosEvalNow]);
  const hosForDay = useMemo(() => computeHOS(events, cycleType, tz, hosEvalNow, { historyComplete }), [events, cycleType, tz, hosEvalNow, historyComplete]);
  const hosDisplay = useMemo(() => deriveHosDisplay(hosForDay, historyComplete), [hosForDay, historyComplete]);
  // Agricultural claims: same shared availability determination as Today and
  // Logs, evaluated as of the end of the selected inspection day.
  const agEval = useMemo(() => evaluateAgriculturalClocks({ claims, events, hos: hosForDay, cycleType, tz, now: hosEvalNow }),
    [claims, events, hosForDay, cycleType, tz, hosEvalNow]);
  const agClocks = agEval?.clocks || {};
  const agDriveOff = !!agClocks.driving?.unavailable;
  const agWindowOff = !!agClocks.window14?.unavailable;
  const cert = certifications.find(c => c.log_date === selectedKey && !c.is_superseded);
  const selectedSummary = useMemo(
    () => (dailySummaries || []).find(s => s && s.log_date === selectedKey) || null,
    [dailySummaries, selectedKey]);

  const allDates = useMemo(() => Array.from(new Set((events || []).map(e => e.log_date).filter(Boolean))).sort(), [events]);

  const buildDoc = (dates, options) => generateLogsPdf(profile, carrier, events, dates, tz, certifications, cycleType, { ...options, dvirs, documents, dailySummaries, averageMph: resolvePreferredMph(profile), claims });

  return (
    <div className="px-4 min-h-screen bg-background text-foreground safe-top">
      {/* Inspection banner */}
      <div className="flex items-center justify-between bg-card rounded-xl p-3 mb-4 mt-6 border border-border">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-5 h-5 text-primary" />
          <div>
            <div className="font-bold text-card-foreground">{t('inspection.mode')}</div>
            <div className="text-xs text-muted-foreground">Read-only · Current + Previous 7 Days</div>
          </div>
        </div>
        <Button variant="destructive" size="sm" onClick={() => window.history.back()}>
          <X className="w-4 h-4 mr-1" /> EXIT
        </Button>
      </div>

      {/* Driver / carrier identity */}
      <div className="bg-card text-card-foreground rounded-xl p-3 mb-3 text-sm">
        <div className="font-semibold">{profile?.legal_name}</div>
        <div className="text-muted-foreground text-xs">{carrier?.carrier_name} · USDOT {carrier?.usdot_number}</div>
        <div className="text-muted-foreground text-xs">{carrier?.home_terminal_address}</div>
        <div className="mt-1"><TimezoneIndicator tz={tz} /></div>
      </div>

      {/* Required identification / mileage / shipping fields for this log day
          (49 CFR §395.8). Read-only: missing values are reported, never filled. */}
      <InspectionLogDetails
        events={events}
        dateStr={selectedKey}
        timezone={tz}
        dailySummary={selectedSummary}
      />

      {/* Day navigation */}
      <div className="flex items-center justify-between mb-3">
        <Button variant="ghost" size="sm" onClick={() => setDayOffset(Math.max(-7, dayOffset - 1))} disabled={dayOffset <= -7}>
          <ChevronLeft className="w-4 h-4" />
        </Button>
        <div className="text-center font-medium">{new Date(selectedKey + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: tz })}</div>
        <Button variant="ghost" size="sm" onClick={() => setDayOffset(Math.min(0, dayOffset + 1))} disabled={dayOffset >= 0}>
          <ChevronRight className="w-4 h-4" />
        </Button>
      </div>

      {/* Graph (read-only) — theme tokens like every other card here, so this
          always matches the graph's own internals (which also read the same
          theme variables) in both light and dark, instead of one hardcoded
          fixed color that only happened to line up in one theme. */}
      <div className="bg-card text-card-foreground rounded-xl p-3 mb-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-primary bg-accent border border-border rounded-lg px-3 py-1.5 mb-2">
          <ShieldCheck className="w-4 h-4" /> READ ONLY — INSPECTION MODE
        </div>
        <LogGraph events={events} dateStr={selectedKey} timezone={tz} />
      </div>

      {/* Driver-claimed agricultural intervals touching this day — same
          availability state and explanation as Today, Logs, and exports. */}
      <ClaimBanner claims={claims} dateStr={selectedKey} tz={tz}
        showCalcNotice={!!(agEval && agEval.anyUnavailable)} editedBy={profile?.legal_name} />

      {/* Manual-mode trailing gap on the current day: clocks above are
          verified through the last record; current availability is withheld. */}
      <CurrentAvailabilityNotice hos={hosForDay} tz={tz} />

      {/* Recap — every value comes from hosForDay.cycle (the same engine result
          Today and Logs read), including the per-day On Duty rows and any
          qualifying 34-hour restart the engine applied. */}
      <CycleRecap
        hos={hosForDay}
        historyComplete={historyComplete}
        agUnavailable={!!agClocks.cycle?.unavailable}
        timezone={tz}
        subtitle="Supplemental — HOS recap, not a required log field"
      />

      {/* HOS clocks (split-aware) as of end of selected day */}
      <div className="bg-card text-card-foreground rounded-xl p-3 mb-3 text-sm">
        <div className="font-semibold mb-1">{t('inspection.hosClocksEndOfDay')}</div>
        <div className="grid grid-cols-2 gap-1 text-xs text-muted-foreground">
          <div>
            Driving remaining: {agDriveOff ? '--' : hosDisplay.driving.value}
            <div className="text-muted-foreground text-[11px]">{agDriveOff ? t('agricultural.clockUnavailableShort') : hosDisplay.driving.note}</div>
          </div>
          <div>
            14-hr window remaining: {agWindowOff ? '--' : hosDisplay.window14.value}
            <div className="text-muted-foreground text-[11px]">{agWindowOff ? t('agricultural.clockUnavailableShort') : hosDisplay.window14.note}</div>
          </div>
          <div className="col-span-2 text-muted-foreground pt-1">
            {hosForDay.split.status === 'active'
              ? 'Split sleeper active (optional) — 11-hr & 14-hr clocks recalculated from the qualifying pairing.'
              : hosForDay.split.status === 'available'
                ? 'Split sleeper available — one qualifying period on record; pairing not yet completed (optional).'
                : 'No split-sleeper pairing in effect.'}
          </div>
        </div>
      </div>

      {/* Certification */}
      <div className="bg-card text-card-foreground rounded-xl p-3 mb-3 text-sm">
        {cert ? (
          <div className="text-success font-medium">✓ Certified {new Date(cert.certified_at).toLocaleString()} — {cert.signature_name}</div>
        ) : (
          <div className="text-warning">{t('inspection.uncertified')}</div>
        )}
      </div>

      {/* Export actions */}
      <Button className="w-full mb-6" onClick={() => setShowExport(true)}>
        <Share2 className="w-4 h-4 mr-2" /> Export / Share Logs
      </Button>

      <LogExportSheet
        open={showExport}
        onClose={() => setShowExport(false)}
        tz={tz}
        events={events}
        allDates={allDates}
        buildDoc={buildDoc}
        profile={profile}
        carrier={carrier}
        hasDvirs={dvirs.length > 0}
        hasDocs={documents.length > 0}
      />
    </div>
  );
}