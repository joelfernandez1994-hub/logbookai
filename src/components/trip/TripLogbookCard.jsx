import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { BookOpen, Check, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { fmtWhen } from '@/components/trip/TripItineraryCard';

const DUTY_DOT = {
  DRIVING: 'bg-success',
  OFF_DUTY: 'bg-muted-foreground',
  SLEEPER_BERTH: 'bg-violet-500',
  ON_DUTY: 'bg-warning',
};

const hoursBetween = (a, b) => (new Date(b).getTime() - new Date(a).getTime()) / 3600000;
const fmtShort = (h) => {
  const m = Math.round(h * 60);
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};

// "Add to my logbook": the driver confirms when they left, reviews the
// entries the plan will create, then adds them. Writing is done by the page
// through the canonical timeline writer.
export default function TripLogbookCard({
  tz, leftAt, onLeftAtChange, plan, overlapCount = 0, futurePart = false, startsInFuture = false, freshNote = false,
  alreadyLoggedAt = null, adding = false, done = false, error = null, onConfirm, onCancel,
}) {
  const { t } = useTranslation();
  const events = plan?.events || [];
  return (
    <div className="rounded-xl border border-primary/50 bg-card p-4 mb-4" data-testid="trip-logbook-card">
      <div className="flex items-center gap-2 font-semibold text-sm text-card-foreground mb-2">
        <BookOpen className="w-4 h-4" /> {t('trip.logbookTitle')}
      </div>

      {done ? (
        <div className="space-y-2">
          <div className="text-xs text-success flex items-center gap-1"><Check className="w-3.5 h-3.5" /> {t('trip.logbookAdded')}</div>
          <div className="flex gap-2">
            <Button asChild size="sm"><Link to="/logs">{t('trip.logbookOpenLogs')}</Link></Button>
            <Button size="sm" variant="outline" onClick={onCancel}>{t('common.close')}</Button>
          </div>
        </div>
      ) : (
        <>
          <label className="text-xs text-muted-foreground block mb-1">{t('trip.logbookLeftAt')}</label>
          <Input type="datetime-local" value={leftAt} onChange={(e) => onLeftAtChange(e.target.value)} className="mb-2" data-testid="trip-logbook-left-at" />
          {startsInFuture && (
            <p className="text-xs text-error flex items-start gap-1 mb-2" data-testid="trip-logbook-future-start"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {t('trip.logbookFutureStart')}</p>
          )}
          {freshNote && <p className="text-[11px] text-warning-surface-foreground mb-2">{t('trip.logbookFreshNote')}</p>}
          {alreadyLoggedAt && <p className="text-[11px] text-warning-surface-foreground mb-2">{t('trip.logbookAlready', { time: fmtWhen(alreadyLoggedAt, tz) })}</p>}

          {events.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('trip.logbookNeedsPlan')}</p>
          ) : (
            <>
              <div className="text-xs text-card-foreground mb-1">{t('trip.logbookPreview', { count: events.length })}</div>
              <div className="rounded-lg border border-border divide-y divide-border/60 mb-2 max-h-72 overflow-y-auto">
                {events.map((e, i) => (
                  <div key={i} className="flex items-start gap-2 p-2 text-xs">
                    <span className={`w-2.5 h-2.5 rounded-full mt-1 shrink-0 ${DUTY_DOT[e.duty_status] || 'bg-border'}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex justify-between gap-2">
                        <span className="font-medium text-card-foreground">{t(`trip.duty_${e.duty_status}`)}</span>
                        <span className="text-muted-foreground shrink-0">{fmtShort(hoursBetween(e.start_timestamp, e.end_timestamp))}</span>
                      </div>
                      <div className="text-muted-foreground">
                        {fmtWhen(e.start_timestamp, tz)} → {fmtWhen(e.end_timestamp, tz)}
                        {e.city ? ` · ${e.city}${e.state ? `, ${e.state}` : ''}` : ''}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              {overlapCount > 0 && (
                <p className="text-[11px] text-error flex items-start gap-1 mb-1"><AlertTriangle className="w-3.5 h-3.5 shrink-0" /> {t('trip.logbookOverlap', { count: overlapCount })}</p>
              )}
              {futurePart && <p className="text-[11px] text-muted-foreground mb-1">{t('trip.logbookFuture')}</p>}
              <p className="text-[11px] text-muted-foreground mb-2">{t('trip.logbookCertified')}</p>
            </>
          )}
          {error && <p className="text-xs text-error mb-2">{t('trip.logbookError', { error })}</p>}
          <div className="flex gap-2">
            <Button size="sm" disabled={adding || events.length === 0 || startsInFuture} onClick={onConfirm} data-testid="trip-logbook-confirm">
              {adding ? t('trip.logbookAdding') : t('trip.logbookConfirm', { count: events.length })}
            </Button>
            <Button size="sm" variant="outline" disabled={adding} onClick={onCancel}>{t('trip.logbookCancel')}</Button>
          </div>
        </>
      )}
    </div>
  );
}
