import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigation, MapPin, AlertTriangle, RefreshCw, Flag, BookOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { fmtHM, fmtWhen } from '@/components/trip/TripItineraryCard';
import { buildTripProgress, buildDirectionsUrl, parseRouteGeometry } from '@/lib/tripProgress';
import { findRouteTruckStops, pickStopOptions } from '@/lib/truckStopProvider';
import { buildParkingHandoff } from '@/lib/parkingProvider';

// Farther than this from the route, the driver is not on this trip's road
// yet: placing them on the route would show a meaningless percentage.
const NOT_ON_ROUTE_MILES = 50;

// Live progress for the ACTIVE trip: the driver's GPS position on the saved
// route, a progress bar, miles left, ETA, the next planned stop and real truck
// stops before it. A display only — it never writes to the logbook.
export default function LiveTripCard({
  trip, stops = [], mph = 55, driveRemainingHours = null, tz, stopLabels = {},
  busy = false, onComplete, onAddToLogbook,
}) {
  const { t } = useTranslation();
  const geometry = useMemo(() => parseRouteGeometry(trip?.route_geometry_json), [trip?.route_geometry_json]);
  const [position, setPosition] = useState(null);
  const [gpsError, setGpsError] = useState(null);
  const [watchNonce, setWatchNonce] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const [pois, setPois] = useState([]);

  useEffect(() => {
    if (!geometry) return undefined;
    if (typeof navigator === 'undefined' || !navigator.geolocation) { setGpsError('unsupported'); return undefined; }
    setGpsError(null);
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        setPosition({ lat: pos.coords.latitude, lng: pos.coords.longitude, at: new Date(pos.timestamp || Date.now()) });
        setNow(new Date());
        setGpsError(null);
      },
      (err) => setGpsError(err?.code === 1 ? 'denied' : 'unavailable'),
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 30000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [geometry, watchNonce]);

  // Keep the ETA moving even when the position has not changed.
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!geometry) return undefined;
    findRouteTruckStops(geometry).then((res) => { if (!cancelled) setPois(res.pois || []); });
    return () => { cancelled = true; };
  }, [geometry]);

  const progress = useMemo(() => (geometry && position
    ? buildTripProgress({ geometry, position, totalMiles: trip?.mileage, mph, stops, now, driveRemainingHours })
    : null), [geometry, position, trip?.mileage, mph, stops, now, driveRemainingHours]);

  const directions = buildDirectionsUrl(
    Number.isFinite(trip?.destination_lat) && Number.isFinite(trip?.destination_lng)
      ? { lat: trip.destination_lat, lng: trip.destination_lng }
      : { city: trip?.delivery_city, state: trip?.delivery_state },
  );
  const next = progress?.next || null;
  const nextOptions = next && (next.type === 'break' || next.type === 'rest' || next.type === 'restart' || next.type === 'fuel')
    ? pickStopOptions(pois, { type: next.type, mile: next.mile })
    : [];
  const nextLabel = next ? `${stopLabels[next.type] || next.type}${next.city ? ` · ${[next.city, next.state].filter(Boolean).join(', ')}` : ''}` : '';

  return (
    <div className="rounded-xl border border-success/50 bg-success-surface p-4 mb-4" data-testid="live-trip-card">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[11px] uppercase tracking-wide font-semibold text-success-surface-foreground flex items-center gap-1">
            <Navigation className="w-3.5 h-3.5" /> {t('trip.liveTripTitle')}
          </div>
          <div className="font-medium text-sm text-card-foreground">
            {trip.pickup_city}, {trip.pickup_state} → {trip.delivery_city}, {trip.delivery_state}
          </div>
        </div>
        {directions && (
          <a href={directions} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-border bg-card text-xs font-medium text-card-foreground hover:bg-accent shrink-0">
            <MapPin className="w-3.5 h-3.5" /> {t('trip.liveTripDirections')}
          </a>
        )}
      </div>

      {!geometry && <p className="text-xs text-muted-foreground mt-2">{t('trip.liveTripNoRoute')}</p>}

      {geometry && !progress && !gpsError && (
        <div className="text-xs text-muted-foreground mt-3 flex items-center gap-2"><RefreshCw className="w-3.5 h-3.5 animate-spin" /> {t('trip.liveTripLocating')}</div>
      )}
      {geometry && gpsError && !progress && (
        <div className="mt-3 flex items-center justify-between gap-2">
          <p className="text-xs text-warning-surface-foreground">{t('trip.liveTripNoGps')}</p>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs shrink-0" onClick={() => setWatchNonce((n) => n + 1)}>{t('trip.liveTripRetryGps')}</Button>
        </div>
      )}

      {progress && progress.offRouteMiles > NOT_ON_ROUTE_MILES && (
        <div className="mt-3 text-xs text-muted-foreground flex items-start gap-1" data-testid="live-trip-not-on-route">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {t('trip.liveTripNotOnRoute', { miles: Math.round(progress.offRouteMiles) })}
        </div>
      )}

      {progress && progress.offRouteMiles <= NOT_ON_ROUTE_MILES && (
        <div className="mt-3 space-y-2">
          <div>
            <div className="h-3 w-full rounded-full bg-card border border-border overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
              <div className="h-full bg-success transition-all" style={{ width: `${progress.percent}%` }} />
            </div>
            <div className="flex justify-between text-xs mt-1 text-card-foreground">
              <span data-testid="live-trip-progress">{t('trip.liveTripProgress', { done: Math.round(progress.mile), left: Math.round(progress.remainingMiles) })}</span>
              <span className="font-semibold">{progress.percent}%</span>
            </div>
            {progress.eta && <div className="text-xs text-muted-foreground">{t('trip.liveTripEta', { time: fmtWhen(progress.eta, tz) })}</div>}
          </div>

          {progress.offRoute && (
            <div className="text-xs text-warning-surface-foreground flex items-center gap-1"><AlertTriangle className="w-3.5 h-3.5" /> {t('trip.liveTripOffRoute', { miles: Math.round(progress.offRouteMiles) })}</div>
          )}

          <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
            {next ? (
              <>
                <div className="font-medium text-card-foreground">
                  {t('trip.liveTripNextStop', { label: nextLabel, miles: Math.round(progress.milesToNext), time: fmtHM(progress.hoursToNext) })}
                </div>
                {progress.nextStopOutOfReach && (
                  <div className="text-error mt-1 flex items-start gap-1"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {t('trip.liveTripOutOfReach', { miles: Math.round(progress.canDriveMiles) })}</div>
                )}
                {nextOptions.length > 0 && (
                  <div className="mt-2 pt-2 border-t border-border/60 space-y-1.5">
                    <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{t('trip.liveTripTruckStopsAhead')}</div>
                    {nextOptions.map((poi, j) => {
                      const maps = buildParkingHandoff(poi, 'googleMaps');
                      const where = [poi.city, poi.state].filter(Boolean).join(', ');
                      const milesAway = Math.max(0, Math.round(poi.route_mile - progress.mile));
                      return (
                        <div key={`${poi.name}-${j}`} className="flex items-center justify-between gap-2">
                          <div className="min-w-0 truncate text-card-foreground">{poi.name}{where ? ` · ${where}` : ''} <span className="text-muted-foreground">· ~{milesAway} mi</span></div>
                          {maps && (
                            <a href={maps.appUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border text-[10px] font-medium text-card-foreground hover:bg-accent shrink-0">
                              <MapPin className="w-3 h-3" /> {t('trip.openInMaps')}
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <div className="text-muted-foreground">{t('trip.liveTripNoMoreStops')}</div>
            )}
          </div>
          {position?.at && <div className="text-[10px] text-muted-foreground">{t('trip.liveTripUpdated', { time: fmtWhen(position.at, tz) })}</div>}
        </div>
      )}

      <div className="flex flex-wrap gap-2 mt-3">
        {onAddToLogbook && (
          <Button size="sm" variant="outline" className="h-8 px-2 text-xs bg-card" disabled={busy} onClick={onAddToLogbook}>
            <BookOpen className="w-3.5 h-3.5 mr-1" /> {t('trip.addToLogbook')}
          </Button>
        )}
        {onComplete && (
          <Button size="sm" className="h-8 px-2 text-xs" disabled={busy} onClick={onComplete}>
            <Flag className="w-3.5 h-3.5 mr-1" /> {t('trip.completeTrip')}
          </Button>
        )}
      </div>
    </div>
  );
}
