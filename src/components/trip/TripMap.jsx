import { useEffect, useMemo } from 'react';
import { MapContainer, TileLayer, Polyline, CircleMarker, Tooltip, useMap } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';

// Trip Planner route map. Draws ONLY real data: the routing provider's road
// line, the geocoded pickup/delivery points, and stops that carry
// route-derived coordinates. A stop known only by its mile is listed in the
// itinerary but never placed on the map at a guessed point.
//
// CircleMarker (not Leaflet's default image pins) avoids the broken-icon
// problem bundlers have with Leaflet's marker assets.

const STOP_COLORS = {
  pickup: '#16a34a',
  delivery: '#dc2626',
  break: '#f59e0b',
  rest: '#7c3aed',
  restart: '#7c3aed',
  fuel: '#0284c7',
};

function FitBounds({ bounds }) {
  const map = useMap();
  useEffect(() => {
    if (bounds && bounds.length >= 2) map.fitBounds(bounds, { padding: [24, 24] });
  }, [map, bounds]);
  return null;
}

const valid = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng);

export default function TripMap({ geometry = [], origin, destination, stops = [], labels = {} }) {
  // Provider geometry is [lon, lat]; Leaflet wants [lat, lng].
  const line = useMemo(
    () => (geometry || []).filter((c) => Array.isArray(c) && c.length >= 2).map(([lon, lat]) => [lat, lon]),
    [geometry],
  );
  const mappedStops = (stops || []).filter(valid);
  const bounds = useMemo(() => {
    const pts = [...line];
    if (valid(origin)) pts.push([origin.lat, origin.lng]);
    if (valid(destination)) pts.push([destination.lat, destination.lng]);
    return pts.length >= 2 ? pts : null;
  }, [line, origin, destination]);

  if (!bounds) return null;

  return (
    <div className="isolate relative h-64 w-full overflow-hidden rounded-lg border border-border" data-testid="trip-map">
      <MapContainer bounds={bounds} scrollWheelZoom={false} className="h-full w-full" attributionControl>
        <TileLayer
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        />
        <FitBounds bounds={bounds} />
        {line.length >= 2 && <Polyline positions={line} pathOptions={{ color: '#2563eb', weight: 4, opacity: 0.8 }} />}
        {valid(origin) && (
          <CircleMarker center={[origin.lat, origin.lng]} radius={8} pathOptions={{ color: '#fff', weight: 2, fillColor: STOP_COLORS.pickup, fillOpacity: 1 }}>
            <Tooltip>{labels.pickup}</Tooltip>
          </CircleMarker>
        )}
        {mappedStops.map((s, i) => (
          <CircleMarker key={`${s.type}-${s.mile}-${i}`} center={[s.lat, s.lng]} radius={6}
            pathOptions={{ color: '#fff', weight: 2, fillColor: STOP_COLORS[s.type] || '#64748b', fillOpacity: 1 }}>
            <Tooltip>{s.label}</Tooltip>
          </CircleMarker>
        ))}
        {valid(destination) && (
          <CircleMarker center={[destination.lat, destination.lng]} radius={8} pathOptions={{ color: '#fff', weight: 2, fillColor: STOP_COLORS.delivery, fillOpacity: 1 }}>
            <Tooltip>{labels.delivery}</Tooltip>
          </CircleMarker>
        )}
      </MapContainer>
    </div>
  );
}

export { STOP_COLORS };
