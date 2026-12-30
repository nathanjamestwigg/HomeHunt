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
/**
 * Fetch nearby POIs from Geoapify Places API v2
 */
const poiCache = new Map();
const POI_CACHE_TTL_MS = 30 * 60 * 1000;

async function fetchNearbyPOIs(lat, lng, radius = 2000) {
  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) {
    console.warn('GEOAPIFY_API_KEY is missing in environment variables.');
    return { essentials: [], green_spaces: [], schools: [] };
  }

  const cacheKey = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
  const cached = poiCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < POI_CACHE_TTL_MS) {
    return cached.data;
  }

  // Geoapify expects lon,lat order
  const filter = `circle:${lng},${lat},${radius}`;
  const bias = `proximity:${lng},${lat}`;

  const fetchCategory = async (categories, limit = 10) => {
    const url =
      `https://api.geoapify.com/v2/places?` +
      `categories=${encodeURIComponent(categories)}` +
      `&filter=${encodeURIComponent(filter)}` +
      `&bias=${encodeURIComponent(bias)}` +
      `&limit=${limit}` +
      `&apiKey=${encodeURIComponent(apiKey)}`;

    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      throw new Error(`Geoapify HTTP ${res.status} for ${categories}`);
    }
    const json = await res.json();
    return json.features || [];
  };

  try {
    const [essentialsRaw, greenRaw, schoolsRaw] = await Promise.all([
      fetchCategory(
        'commercial.supermarket,commercial.convenience,catering.cafe,catering.pub,healthcare.pharmacy,healthcare.clinic_or_praxis',
        12
      ),
      fetchCategory('leisure.park,leisure.playground,national_park', 10),
      fetchCategory('education.school', 8)
    ]);

    const toEntry = (feature, fallbackType) => {
      const p = feature.properties || {};
      const dist = Math.round(p.distance || 0);
      const cats = Array.isArray(p.categories) ? p.categories : [];
      const typeLabel =
        (cats[cats.length - 1] || fallbackType).split('.').pop().replace(/_/g, ' ');
      return {
        name: p.name || p.address_line1 || fallbackType,
        type: typeLabel,
        distance_m: dist,
        approx_walk_mins: Math.max(1, Math.round(dist / 80))
      };
    };

    const dedupe = (arr, limit) => {
      const seen = new Set();
      return arr
        .filter((item) => {
          const key = item.name.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .sort((a, b) => a.distance_m - b.distance_m)
        .slice(0, limit);
    };

    const data = {
      essentials: dedupe(essentialsRaw.map((f) => toEntry(f, 'Local amenity')), 6),
      green_spaces: dedupe(greenRaw.map((f) => toEntry(f, 'Green space')), 5),
      schools: dedupe(schoolsRaw.map((f) => toEntry(f, 'School')), 4)
    };

    poiCache.set(cacheKey, { ts: Date.now(), data });
    return data;
  } catch (err) {
    console.warn('Geoapify fetch failed:', err.message);
    return { essentials: [], green_spaces: [], schools: [] };
  }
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