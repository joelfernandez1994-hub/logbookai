import { useMemo } from 'react';
import { Truck, Container, Gauge, FileText, AlertTriangle } from 'lucide-react';
import { dateKeyInTz } from '@/lib/hosEngine';

// ---------------------------------------------------------------------------
// INSPECTION — REQUIRED LOG FIELDS (49 CFR 395.8) — READ ONLY.
// Shows the identification/mileage/shipping information that must be available
// to an inspector for the selected day. Every value is read from records the
// driver already has (DutyStatusEvent + DailySummary); nothing is inferred,
// defaulted, or filled in from today's equipment. When a required value was
// never recorded it is reported as missing with a pointer to where the driver
// can add it — this screen never writes and never invents a value.
// ---------------------------------------------------------------------------

const Field = ({ icon: Icon, label, value, missingHint, warn }) => (
  <div className="flex items-start gap-2 py-1">
    <Icon className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${warn ? 'text-warning' : 'text-muted-foreground'}`} />
    <div className="min-w-0 flex-1">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      {value ? (
        <div className="text-sm text-card-foreground break-words">{value}</div>
      ) : (
        <div className="text-sm text-warning-surface-foreground font-medium">Missing — driver action required</div>
      )}
      {!value && missingHint && <div className="text-[10px] text-muted-foreground mt-0.5">{missingHint}</div>}
    </div>
  </div>
);

export default function InspectionLogDetails({ events, dateStr, timezone, dailySummary }) {
  const dayEvents = useMemo(() => (events || [])
    .filter((e) => e && e.start_timestamp && dateKeyInTz(new Date(e.start_timestamp), timezone) === dateStr)
    .sort((a, b) => new Date(b.start_timestamp) - new Date(a.start_timestamp)), [events, dateStr, timezone]);

  const firstValue = (field) => {
    for (const e of dayEvents) {
      const v = e[field];
      if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
  };

  const tractor = firstValue('tractor_number');
  const trailer = [...new Set(dayEvents.map((e) => e.trailer_numbers).filter((v) => v && String(v).trim() !== '').map((v) => String(v).trim()))].join(', ');
  const bol = firstValue('bill_of_lading_number');

  const ds = dailySummary || {};
  const hasMiles = ds.miles != null && Number.isFinite(Number(ds.miles));
  const milesValue = hasMiles ? `${Math.round(Number(ds.miles))} mi` : '';
  const milesNote = ds.miles_source === 'manual' ? 'Driver-entered' : 'Recorded';

  const odo = [];
  if (ds.begin_odometer != null && Number.isFinite(Number(ds.begin_odometer))) odo.push(`Beg ${Number(ds.begin_odometer)}`);
  if (ds.end_odometer != null && Number.isFinite(Number(ds.end_odometer))) odo.push(`End ${Number(ds.end_odometer)}`);

  const anyMissing = !tractor || !trailer || !hasMiles;

  return (
    <div className="bg-card text-card-foreground rounded-xl p-3 mb-3 text-sm">
      <div className="font-semibold">Vehicle, Mileage &amp; Shipping</div>
      <div className="text-[10px] text-muted-foreground mb-1">Required log fields (49 CFR 395.8)</div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
        <Field icon={Truck} label="Tractor / Unit #" value={tractor}
          missingHint="Add it in Logs → Edit Log, or set it in More → Equipment." warn />
        <Field icon={Container} label="Trailer #" value={trailer}
          missingHint="Add it in Logs → Edit Log, or set it in More → Equipment." warn />
        <Field icon={Gauge} label="Total Miles" value={milesValue}
          missingHint="Enter it on Today → Total Miles (or Logs → Edit Log)." warn />
        <Field icon={FileText} label="Shipping / BOL #" value={bol}
          missingHint="Enter it on Today → BOL / shipping doc #." />
      </div>
      {hasMiles && <div className="text-[10px] text-muted-foreground pl-5 -mt-0.5">{milesNote}</div>}
      {odo.length > 0 && <div className="text-[11px] text-muted-foreground pl-5 mt-1">Odometer: {odo.join(' · ')}</div>}
      {anyMissing && (
        <div className="flex items-start gap-1.5 mt-2 pt-2 border-t border-border text-[11px] text-muted-foreground">
          <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0 text-warning" />
          <span>
            Inspection Mode is read-only. Missing items above can be completed from Logs → Edit Log (per-event details) or
            More → Equipment (unit numbers), then this view updates.
          </span>
        </div>
      )}
    </div>
  );
}