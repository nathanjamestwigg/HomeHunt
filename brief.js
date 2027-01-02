import 'dotenv/config';
import OpenAI from 'openai';

const UK_POSTCODE_REGEX = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/;
const MAX_CACHE_ENTRIES = 500;

let openaiClient = null;
function getOpenAI() {
  if (!process.env.OPENAI_API_KEY) return null;
  if (!openaiClient) {
    openaiClient = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      timeout: 12000
    });
  }
  return openaiClient;
}

function setBoundedCache(map, key, value) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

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

const poiCache = new Map();
const POI_CACHE_TTL_MS = 30 * 60 * 1000;

async function fetchNearbyPOIs(lat, lng, radius = 2000) {
  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) {
    console.warn('GEOAPIFY_API_KEY is missing in environment variables.');
    return { essentials: [], green_spaces: [], schools: [], transport: [] };
  }

  const cacheKey = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
  const cached = poiCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < POI_CACHE_TTL_MS) {
    return cached.data;
  }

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
    const [essentialsRaw, greenRaw, schoolsRaw, transportRaw] = await Promise.all([
      fetchCategory(
        'commercial.supermarket,commercial.convenience,catering.cafe,catering.pub,healthcare.pharmacy,healthcare.clinic_or_praxis',
        12
      ),
      fetchCategory('leisure.park,leisure.playground,national_park', 10),
      fetchCategory('education.school', 8),
      fetchCategory(
        'public_transport.bus,public_transport.train,public_transport.tram,public_transport.subway',
        10
      )
    ]);

    const toEntry = (feature, fallbackType) => {
      const p = feature.properties || {};
      const coords = feature.geometry?.coordinates;
      const itemLat = typeof coords?.[1] === 'number' ? coords[1] : null;
      const itemLng = typeof coords?.[0] === 'number' ? coords[0] : null;
      const dist = Math.round(
        typeof p.distance === 'number'
          ? p.distance
          : distanceMeters(lat, lng, itemLat ?? lat, itemLng ?? lng)
      );
      const cats = Array.isArray(p.categories) ? p.categories : [];
      const typeLabel =
        (cats[cats.length - 1] || fallbackType).split('.').pop().replace(/_/g, ' ');
      const walkMins = Math.max(1, Math.round(dist / 80));
      return {
        name: p.name || p.address_line1 || fallbackType,
        type: typeLabel,
        lat: itemLat,
        lng: itemLng,
        distance_m: dist,
        distance: `${dist} m`,
        approx_walk_mins: walkMins,
        walk: `~${walkMins} min walk`,
        note: `Geoapify • ${typeLabel}`
      };
    };

    const dedupe = (arr, limit) => {
      const seen = new Set();
      return arr
        .filter((item) => {
          const key = String(item.name || '').toLowerCase();
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .sort((a, b) => a.distance_m - b.distance_m)
        .slice(0, limit);
    };

    const data = {
      essentials: dedupe(essentialsRaw.map((f) => toEntry(f, 'Local amenity')), 6),
      green_spaces: dedupe(greenRaw.map((f) => toEntry(f, 'Green space')), 5),
      schools: dedupe(schoolsRaw.map((f) => toEntry(f, 'School')), 4),
      transport: dedupe(transportRaw.map((f) => toEntry(f, 'Transit stop')), 6)
    };

    setBoundedCache(poiCache, cacheKey, { ts: Date.now(), data });
    return data;
  } catch (err) {
    console.warn('Geoapify fetch failed:', err.message);
    return { essentials: [], green_spaces: [], schools: [], transport: [] };
  }
}

async function fetchElevationAndRoad(lat, lng, fallbackDistrict, fallbackRegion) {
  let elevationAvgMeters = null;
  let elevationRangeMeters = 'Flat / gentle';
  let roadType = fallbackDistrict || 'UK Postcode Area';
  let propertiesCount = fallbackRegion || 'Residential area';

  try {
    const offsets = [
      [lat, lng],
      [lat + 0.002, lng],
      [lat - 0.002, lng],
      [lat, lng + 0.002],
      [lat, lng - 0.002]
    ];
    const lats = offsets.map((p) => p[0].toFixed(5)).join(',');
    const lngs = offsets.map((p) => p[1].toFixed(5)).join(',');
    const res = await fetch(
      `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lngs}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (res.ok) {
      const json = await res.json();
      const vals = (json.elevation || []).filter((n) => typeof n === 'number');
      if (vals.length) {
        const min = Math.round(Math.min(...vals));
        const max = Math.round(Math.max(...vals));
        elevationAvgMeters = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
        elevationRangeMeters = min === max ? `${min}m level` : `${min}m – ${max}m range`;
      }
    }
  } catch (err) {
    console.warn('Elevation fetch failed:', err.message);
  }

  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (apiKey) {
    try {
      const res = await fetch(
        `https://api.geoapify.com/v1/geocode/reverse?lat=${lat}&lon=${lng}&limit=1&apiKey=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (res.ok) {
        const json = await res.json();
        const p = json.features?.[0]?.properties || {};
        if (p.street) roadType = p.street;
        else if (p.suburb || p.district) roadType = p.suburb || p.district;

        const locality = p.city || p.town || p.village || fallbackDistrict;
        if (locality) {
          propertiesCount = p.county ? `${locality} • ${p.county}` : locality;
        }
      }
    } catch (err) {
      console.warn('Reverse geocode failed:', err.message);
    }
  }

  return {
    type: roadType,
    lengthMeters: null,
    propertiesCount,
    elevationAvgMeters,
    elevationRangeMeters
  };
}

async function fetchHouseholdProfile(codes = {}) {
  const areaCode = codes.msoa || codes.lsoa;
  if (!areaCode) {
    return { areaCode: null, householdType: 'Data coming soon', source: 'ONS Census 2021' };
  }

  try {
    const url = `https://www.nomisweb.co.uk/api/v01/dataset/NM_2021_1.data.json?geography=${encodeURIComponent(areaCode)}&measures=20100`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const json = await res.json();
      const rows = json?.obs || [];
      if (rows.length) {
        return { areaCode, householdType: `Census 2021 (${areaCode})`, source: 'Nomis / ONS' };
      }
    }
  } catch (err) {
    console.warn('Household profile lookup failed:', err.message);
  }

  return { areaCode, householdType: `Area ${areaCode}`, source: 'Postcodes.io' };
}

const salesCache = new Map();
const SALES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function fetchSoldComparables(postcode, limit = 8) {
  const normalized = String(postcode || '').trim().toUpperCase();
  if (!UK_POSTCODE_REGEX.test(normalized)) return [];

  const cached = salesCache.get(normalized);
  if (cached && Date.now() - cached.ts < SALES_CACHE_TTL_MS) {
    return cached.data;
  }

  const safeLimit = Math.min(25, Math.max(1, Number(limit) || 8));
  const sparql = `
    PREFIX ppd: <http://landregistry.data.gov.uk/def/ppi/>
    PREFIX lrcommon: <http://landregistry.data.gov.uk/def/common/>
    SELECT ?paon ?saon ?street ?postcode ?price ?date ?propertyType
    WHERE {
      ?tx ppd:propertyAddress ?addr ;
          ppd:pricePaid ?price ;
          ppd:transactionDate ?date .
      ?addr lrcommon:postcode "${normalized}"^^<http://www.w3.org/2001/XMLSchema#string> .
      OPTIONAL { ?addr lrcommon:paon ?paon . }
      OPTIONAL { ?addr lrcommon:saon ?saon . }
      OPTIONAL { ?addr lrcommon:street ?street . }
      OPTIONAL { ?tx ppd:propertyType ?ptUri . BIND(REPLACE(STR(?ptUri), "^.*#", "") AS ?propertyType) }
    }
    ORDER BY DESC(?date)
    LIMIT ${safeLimit}
  `.trim();

  try {
    const url =
      'https://landregistry.data.gov.uk/landregistry/query?output=json&query=' +
      encodeURIComponent(sparql);
    const res = await fetch(url, {
      headers: { Accept: 'application/sparql-results+json' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`Land Registry HTTP ${res.status}`);
    const json = await res.json();
    const bindings = json?.results?.bindings || [];

    const sales = bindings.map((row) => {
      const parts = [row.saon?.value, row.paon?.value, row.street?.value].filter(Boolean);
      const priceNum = Number(row.price?.value || 0);
      return {
        address: parts.length ? parts.join(' ') : normalized,
        postcode: row.postcode?.value || normalized,
        date: String(row.date?.value || '').slice(0, 10),
        price: priceNum ? `£${priceNum.toLocaleString('en-GB')}` : 'N/A',
        priceNumeric: priceNum,
        propertyType: row.propertyType || 'Property'
      };
    });

    setBoundedCache(salesCache, normalized, { ts: Date.now(), data: sales });
    return sales;
  } catch (err) {
    console.warn('Land Registry fetch failed:', err.message);
    return [];
  }
}

async function fetchPostcodeData(postcode) {
  const cleanPostcode = encodeURIComponent(String(postcode || '').trim());

  const geoRes = await fetch(`https://api.postcodes.io/postcodes/${cleanPostcode}`, {
    signal: AbortSignal.timeout(6000)
  });
  if (!geoRes.ok) throw new Error(`Postcode not found: ${postcode}`);
  const geoJson = await geoRes.json();
  const {
    postcode: resolvedPostcode,
    latitude,
    longitude,
    admin_district,
    admin_ward,
    region,
    parish,
    codes = {}
  } = geoJson.result;

  const [crimeRes, pois, roadProfile, householdProfile, recentSales] = await Promise.all([
    fetch(`https://data.police.uk/api/crimes-street/all-crime?lat=${latitude}&lng=${longitude}`, {
      signal: AbortSignal.timeout(6000)
    }).catch(() => null),
    fetchNearbyPOIs(latitude, longitude, 2000),
    fetchElevationAndRoad(latitude, longitude, admin_district, region),
    fetchHouseholdProfile(codes),
    fetchSoldComparables(resolvedPostcode, 8)
  ]);

  const crimes = crimeRes && crimeRes.ok ? await crimeRes.json() : [];
  const counts = {};
  for (const c of crimes) counts[c.category] = (counts[c.category] || 0) + 1;
  const topCategories = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([cat, count]) => `${cat.replace(/-/g, ' ')}: ${count}`);

  const schools = pois.schools.map((s) => ({
    name: s.name,
    type: s.type,
    lat: s.lat,
    lng: s.lng,
    distance: s.distance,
    walk: s.walk,
    rating: 'Geoapify'
  }));

  const transport = pois.transport.map((t) => ({
    name: t.name,
    type: t.type,
    lat: t.lat,
    lng: t.lng,
    distance: t.distance,
    walk: t.walk,
    note: t.note
  }));

  const sections = {
    overview: {
      location: {
        postcode: resolvedPostcode,
        district: admin_district,
        ward: admin_ward,
        parish: parish || 'N/A',
        region
      },
      coordinates: {
        lat: latitude,
        lng: longitude,
        lsoa: codes.lsoa || null,
        msoa: codes.msoa || null
      },
      roadProfile,
      indices: {
        deprivationScore: codes.lsoa ? `LSOA ${codes.lsoa}` : 'Data coming soon',
        householdType: householdProfile.householdType,
        primaryAgeBand: 'Live ONS pending'
      },
      crime_latest_month: {
        total_reported_nearby: crimes.length,
        latest_month: crimes[0]?.month || 'Unknown',
        top_categories: topCategories.length ? topCategories : ['No incidents recorded']
      },
      essentials: pois.essentials,
      green_spaces: pois.green_spaces
    },
    schools,
    transport,
    soldComparables: recentSales
  };

  return {
    postcode: resolvedPostcode,
    last_updated: new Date().toISOString().split('T')[0],
    coordinates: sections.overview.coordinates,
    location: sections.overview.location,
    roadProfile,
    indices: sections.overview.indices,
    crime_latest_month: sections.overview.crime_latest_month,
    daily_essentials_within_2km: pois.essentials,
    dog_walks_and_green_spaces: pois.green_spaces,
    schools_within_2km: schools,
    schools,
    public_transport_within_2km: transport,
    transport,
    recent_sales: recentSales,
    recentSales,
    soldComparables: recentSales,
    sections,
    noise_and_traffic: 'Not yet connected (next layer: Defra noise / Homedata API)'
  };
}

async function generateAreaBrief(data) {
  const client = getOpenAI();
  if (!client) {
    const loc = data?.location || {};
    return `${data?.postcode || 'This area'} sits within ${loc.ward || 'the local ward'} of ${loc.district || 'the district'}, ${loc.region || 'UK'}.`;
  }

  const systemPrompt = `
You are a candid, trustworthy UK property & neighbourhood analyst writing a concise executive summary for a remote buyer or estate agent.
RULES:
1. Use ONLY the facts provided in the JSON data. Never invent names, distances, Ofsted ratings, deprivation scores, or facts.
2. Write 1 short paragraph (3–5 sentences) of flowing editorial prose.
3. NO bullet lists, NO headings, NO "Next Layer Pending", NO raw crime breakdowns, and NO lists of schools, bus stops, or sold prices.
4. Cover the postcode/ward/district context, elevation if available, local amenities/walkability, and a high-level safety or sales takeaway.
`;

  const compactPayload = {
    postcode: data?.postcode,
    location: data?.location,
    roadProfile: data?.roadProfile,
    indices: data?.indices,
    crimeSummary: {
      total: data?.crime_latest_month?.total_reported_nearby ?? 0,
      month: data?.crime_latest_month?.latest_month ?? 'Unknown'
    },
    counts: {
      essentials: (data?.daily_essentials_within_2km || []).length,
      greenSpaces: (data?.dog_walks_and_green_spaces || []).length,
      schools: (data?.schools || []).length,
      transport: (data?.transport || []).length,
      recentSales: (data?.recent_sales || []).length
    }
  };

  const response = await client.chat.completions.create({
    model: 'gpt-4o-mini',
    temperature: 0.25,
    max_tokens: 240,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: `Write the executive summary from this live JSON:\n${JSON.stringify(compactPayload)}`
      }
    ]
  });

  return (response.choices?.[0]?.message?.content || '').trim();
}

async function main() {
  const postcode = process.argv[2] || 'DE72 3PP';
  const rawData = await fetchPostcodeData(postcode);
  const brief = await generateAreaBrief(rawData);
  console.log(brief);
}

const isDirectRun =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isDirectRun) {
  main().catch(console.error);
}

export { fetchPostcodeData, generateAreaBrief };