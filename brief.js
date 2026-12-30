import 'dotenv/config';
import OpenAI from 'openai';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

/**
 * Helper: Calculate straight-line distance in metres between two coordinates
 */
function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.openstreetmap.ru/api/interpreter'
];

/**
 * Fetch nearby POIs from OpenStreetMap Overpass API (free, no key needed)
 */
const poiCache = new Map();
const POI_CACHE_TTL_MS = 30 * 60 * 1000;

async function fetchNearbyPOIs(lat, lng, radius = 1500) {
  const cacheKey = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
  const cached = poiCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < POI_CACHE_TTL_MS) {
    return cached.data;
  }

  const query = `
    [out:json][timeout:8];
    (
      node(around:${radius},${lat},${lng})["amenity"~"supermarket|convenience|cafe|pub|pharmacy|doctors|school"];
      way(around:${radius},${lat},${lng})["amenity"~"school"];
      node(around:${radius},${lat},${lng})["leisure"~"park|playground|nature_reserve"];
      way(around:${radius},${lat},${lng})["leisure"~"park|playground|nature_reserve"];
    );
    out center 60;
  `.trim();

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'HomeHuntAreaBrief/1.0 (https://homehuntapp.co.uk; contact@homehuntapp.co.uk)'
        },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(8000)
      });

      if (!res.ok) {
        console.warn(`Overpass ${endpoint} returned HTTP ${res.status}`);
        if (res.status === 429) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        continue;
      }

      const json = await res.json();
      const elements = json?.elements || [];

      const essentials = [];
      const green_spaces = [];
      const schools = [];

      for (const el of elements) {
        const name = el.tags?.name;
        if (!name) continue;
        const amenity = el.tags?.amenity || '';
        const leisure = el.tags?.leisure || '';

        if (amenity === 'school') {
          schools.push({
            name,
            type: el.tags?.['school:type'] || 'School',
            distance: `Within ${(radius / 1000).toFixed(1)} km`,
            rating: 'OSM'
          });
        } else if (['park', 'playground', 'nature_reserve'].includes(leisure)) {
          green_spaces.push(name);
        } else if (['supermarket', 'convenience', 'cafe', 'pub', 'pharmacy', 'doctors'].includes(amenity)) {
          essentials.push(`${name} (${amenity})`);
        }
      }

      const data = {
        essentials: [...new Set(essentials)].slice(0, 8),
        green_spaces: [...new Set(green_spaces)].slice(0, 8),
        schools: schools.slice(0, 8)
      };

      poiCache.set(cacheKey, { ts: Date.now(), data });
      return data;
    } catch (err) {
      console.warn(`Overpass fetch failed (${endpoint}):`, err.message);
    }
  }

  return { essentials: [], green_spaces: [], schools: [] };
}

/**
 * Live UK Data Layer: Postcodes.io + UK Police API + OpenStreetMap
 */
async function fetchPostcodeData(postcode) {
  const cleanPostcode = encodeURIComponent(postcode.trim());

  const geoRes = await fetch(`https://api.postcodes.io/postcodes/${cleanPostcode}`);
  if (!geoRes.ok) throw new Error(`Postcode not found: ${postcode}`);
  const geoJson = await geoRes.json();
  const { latitude, longitude, admin_district, admin_ward, region, parish } = geoJson.result;

  const [crimeRes, pois] = await Promise.all([
    fetch(`https://data.police.uk/api/crimes-street/all-crime?lat=${latitude}&lng=${longitude}`),
    fetchNearbyPOIs(latitude, longitude, 2000)
  ]);

  const crimes = crimeRes.ok ? await crimeRes.json() : [];
  const counts = {};
  for (const c of crimes) counts[c.category] = (counts[c.category] || 0) + 1;
  const topCategories = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([cat, count]) => `${cat.replace(/-/g, ' ')}: ${count}`);

  return {
    postcode: geoJson.result.postcode,
    last_updated: new Date().toISOString().split('T')[0],
    location: {
      district: admin_district,
      ward: admin_ward,
      parish: parish || "N/A",
      region
    },
    crime_latest_month: {
      total_reported_nearby: crimes.length,
      latest_month: crimes[0]?.month || "Unknown",
      top_categories: topCategories.length ? topCategories : ["No incidents recorded"]
    },
    daily_essentials_within_2km: pois.essentials,
    dog_walks_and_green_spaces: pois.green_spaces,
    schools_within_2km: pois.schools,
    noise_and_traffic: "Not yet connected (next layer: Defra noise / Homedata API)"
  };
}

/**
 * AI Summary Layer (Strictly Grounded)
 */
async function generateAreaBrief(data) {
  const systemPrompt = `
You are a candid, trustworthy UK property & neighbourhood analyst writing a 60-second brief for a remote buyer or estate agent.
RULES:
1. Use ONLY the facts provided in the JSON data. Never invent names, distances, Ofsted ratings, or facts.
2. If a list is empty, say "None recorded within 2 km in OpenStreetMap."
3. Keep the tone sharp, human, and easy to scan.
4. Format strictly with these headings:
   - **Location Snapshot**
   - **Daily Essentials (Shops, Cafés, Pubs, Health)**
   - **Dog Walks & Green Spaces**
   - **Schools Nearby**
   - **Safety & Crime (Latest Month)**
   - **Next Layer Pending**
`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.2,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Generate the Area Brief from this live JSON:\n${JSON.stringify(data, null, 2)}` }
    ]
  });

  return response.choices[0].message.content;
}

async function main() {
  const postcode = process.argv[2] || "DE72 3PP";
  console.log(`Fetching live UK data for ${postcode}...\n`);

  const rawData = await fetchPostcodeData(postcode);
  const brief = await generateAreaBrief(rawData);

  console.log(brief);
  console.log(`\n---\nSnapshot: ${rawData.last_updated} | Postcode: ${rawData.postcode}`);
}

main().catch(console.error);
export { fetchPostcodeData, generateAreaBrief };