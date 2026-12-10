// Builds src/data/truckStops.json — the built-in list of real US truck stops
// the Trip Planner suggests along a route.
//
// Source: All The Places (https://www.alltheplaces.xyz, CC0), which collects
// locations from each chain's own store locator. Download the latest
// GeoJSON for these spiders, then run:
//
//   node scripts/build-truck-stops.mjs <folder-with-geojson-files>
//
// Spiders used: pilot_flying_j, loves_us, travelcenters_of_america_us,
// road_ranger_us. Buc-ee's is deliberately excluded (no 18-wheelers allowed).
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: node scripts/build-truck-stops.mjs <folder-with-geojson-files>');
  process.exit(1);
}

const SPIDERS = ['pilot_flying_j', 'loves_us', 'travelcenters_of_america_us', 'road_ranger_us'];
const US_STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));

const stops = [];
const seen = new Set();
for (const spider of SPIDERS) {
  const file = path.join(dir, `${spider}.geojson`);
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const f of json.features || []) {
    const p = f.properties || {};
    const [lng, lat] = f.geometry?.coordinates || [];
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const state = String(p['addr:state'] || '').toUpperCase();
    const country = String(p['addr:country'] || 'US').toUpperCase();
    if (country !== 'US' || (state && !US_STATES.has(state))) continue;
    const name = String(p.name || p.brand || '').trim();
    if (!name || /cardlock/i.test(name)) continue; // card-only fuel desks: no parking/amenities
    if (/speedco/i.test(`${name} ${p.brand || ''}`)) continue; // truck maintenance shop, not a fuel/rest stop
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stops.push({
      n: name,
      b: String(p.brand || '').trim(),
      c: String(p['addr:city'] || '').trim(),
      s: state,
      a: Number(lat.toFixed(5)),
      o: Number(lng.toFixed(5)),
    });
  }
}
stops.sort((x, y) => x.s.localeCompare(y.s) || x.c.localeCompare(y.c));

const out = {
  source: 'All The Places (alltheplaces.xyz, CC0) — chain store locators',
  generated: new Date().toISOString().slice(0, 10),
  chains: SPIDERS,
  // Compact keys: n=name, b=brand, c=city, s=state, a=latitude, o=longitude
  stops,
};
const target = path.resolve('src/data/truckStops.json');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, JSON.stringify(out));
console.log(`Wrote ${stops.length} truck stops to ${target} (${(fs.statSync(target).size / 1024).toFixed(0)} KB)`);
