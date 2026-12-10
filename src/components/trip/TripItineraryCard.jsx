import { useTranslation } from 'react-i18next';
import { Clock, Check, AlertTriangle, Navigation, Flag, Coffee, Moon, BedDouble, Fuel, Truck } from 'lucide-react';

// Timed, stop-by-stop trip plan built by buildItinerary() (tripItinerary.js).
// Planning estimate only — nothing here is a RODS entry.

export function fmtHM(h) {
  if (h == null || isNaN(h)) return '—';
  const totalMin = Math.round(Math.abs(h) * 60);
  return `${Math.floor(totalMin / 60)} hr ${String(totalMin % 60).padStart(2, '0')} min`;
}

// "Tue 3:45 PM" in the log time zone; the weekday matters on multi-day trips.
export function fmtWhen(date, timezone) {
  if (!date) return '--';
  return new Date(date).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: timezone });
}

const STOP_ICONS = { break: Coffee, rest: Moon, restart: BedDouble, fuel: Fuel };

export default function TripItineraryCard({ itinerary, appointment, tz, mph, pickupLabel, deliveryLabel, stopLabels, departure }) {
  const { t } = useTranslation();
  if (!itinerary) return null;

  return (
    <div className="rounded-xl border border-border bg-card p-4 mb-4" data-testid="trip-itinerary">
      <div className="flex items-center gap-2 font-semibold text-sm text-card-foreground mb-1">
        <Clock className="w-4 h-4" /> {t('trip.itineraryTitle')}
      </div>
      <p className="text-[11px] text-muted-foreground mb-3">{t('trip.itineraryIntro', { mph })}</p>

      <div className="grid grid-cols-2 gap-2 text-xs mb-3">
        <div className="rounded-lg bg-accent/30 p-2">
          <div className="text-muted-foreground">{t('trip.departure')}</div>
          <div className="font-semibold text-card-foreground">{fmtWhen(itinerary.departAt, tz)}</div>
        </div>
        <div className="rounded-lg bg-accent/30 p-2">
          <div className="text-muted-foreground">{t('trip.estimatedArrival')}</div>
          <div className="font-semibold text-card-foreground" data-testid="trip-eta">{fmtWhen(itinerary.arriveAt, tz)}</div>
        </div>
      </div>

      {appointment?.status === 'on_time' && (
        <div className="rounded-lg p-2 mb-3 text-xs bg-success-surface border border-success/40 text-success-surface-foreground flex items-center gap-1" data-testid="trip-appointment">
          <Check className="w-3.5 h-3.5 shrink-0" /> {t('trip.appointmentOnTime', { margin: fmtHM(appointment.marginHours) })}
        </div>
      )}
      {appointment?.status === 'late' && (
        <div className="rounded-lg p-2 mb-3 text-xs bg-error-surface border border-error/40 text-error-surface-foreground flex items-center gap-1" data-testid="trip-appointment">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> {t('trip.appointmentLate', { margin: fmtHM(appointment.marginHours) })}
        </div>
      )}
      {appointment?.status === 'none' && (
        <p className="text-[11px] text-muted-foreground mb-3">{t('trip.appointmentNone')}</p>
      )}
      {departure?.pickupInPast && <p className="text-[11px] text-warning mb-2">{t('trip.pickupInPastNote')}</p>}
      {departure?.gapHours > 0 && <p className="text-[11px] text-muted-foreground mb-2">{t('trip.itineraryAssumesOffDuty')}</p>}

      <ol className="relative border-l border-border ml-2 space-y-2">
        {itinerary.steps.map((step, i) => {
          let Icon = Truck;
          let title = '';
          let when = '';
          if (step.kind === 'rest_before') {
            Icon = Moon;
            title = t('trip.stepRestBefore', { duration: fmtHM(step.hours) });
            when = `${fmtWhen(step.start, tz)} → ${fmtWhen(step.end, tz)}`;
          } else if (step.kind === 'depart') {
            Icon = Navigation;
            title = t('trip.stepDepart', { location: pickupLabel });
            when = fmtWhen(step.at, tz);
          } else if (step.kind === 'drive') {
            Icon = Truck;
            title = t('trip.stepDrive', { miles: Math.round(step.miles), duration: fmtHM(step.hours) });
            when = `${fmtWhen(step.start, tz)} → ${fmtWhen(step.end, tz)}`;
          } else if (step.kind === 'stop') {
            Icon = STOP_ICONS[step.type] || Clock;
            const where = step.verified && step.city
              ? `${step.city}${step.state ? `, ${step.state}` : ''}`
              : t('trip.approxMileOnly', { mile: Math.round(step.mile) });
            title = t('trip.stepStop', { label: stopLabels?.[step.type] || step.type, location: where, duration: fmtHM(step.durationHours) });
            when = `${fmtWhen(step.arriveAt, tz)} → ${fmtWhen(step.departAt, tz)}`;
          } else if (step.kind === 'arrive') {
            Icon = Flag;
            title = t('trip.stepArrive', { location: deliveryLabel });
            when = fmtWhen(step.at, tz);
          }
          const muted = step.kind === 'drive';
          return (
            <li key={i} className="ml-4">
              <span className="absolute -left-[9px] flex h-[18px] w-[18px] items-center justify-center rounded-full border border-border bg-card">
                <Icon className="h-3 w-3 text-muted-foreground" />
              </span>
              <div className={`text-xs ${muted ? 'text-muted-foreground' : 'font-medium text-card-foreground'}`}>{title}</div>
              <div className="text-[10px] text-muted-foreground">{when}</div>
            </li>
          );
        })}
      </ol>

      <div className="text-[11px] text-muted-foreground mt-3">
        {t('trip.totalTripTime', { total: fmtHM(itinerary.totalHours), driving: fmtHM(itinerary.drivingHours) })}
      </div>
    </div>
  );
}
