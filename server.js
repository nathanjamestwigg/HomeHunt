import 'dotenv/config';
import express from 'express';
import OpenAI from 'openai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

const USER_AGENT =
  process.env.APP_USER_AGENT ||
  'HomeHuntApp/3.2 (contact: nathan.twigg@icloud.com)';

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    version: '3.2-clean',
    publicDir: path.join(__dirname, 'public'),
    hasOpenAI: Boolean(openai),
    hasEPC: Boolean(process.env.EPC_API_EMAIL && process.env.EPC_API_KEY)
  });
});

// Persistent 24-hour cache (memory + cache.json)
const CACHE_FILE = path.join(__dirname, 'cache.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const briefCache = new Map();

function loadDiskCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, v] of Object.entries(raw || {})) {
      if (v && v.ts && now - v.ts < CACHE_TTL_MS) briefCache.set(k, v);
    }
  } catch (err) {
    console.warn('Cache load skipped:', err.message);
  }
}

let savingCache = false;
function saveDiskCache() {
  if (savingCache) return;
  savingCache = true;
  const tmpFile = CACHE_FILE + '.tmp';
  const obj = Object.fromEntries(briefCache.entries());
  fs.writeFile(tmpFile, JSON.stringify(obj), 'utf8', (err) => {
    if (err) {
      savingCache = false;
      console.warn('Cache write skipped:', err.message);
      return;
    }
    fs.rename(tmpFile, CACHE_FILE, () => {
      savingCache = false;
    });
  });
}

loadDiskCache();

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        ...(options.headers || {})
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

const rateBuckets = new Map();
function rateLimit(maxPerMin) {
  return (req, res, next) => {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const key = req.path + ':' + ip;
    const now = Date.now();
    const entry = rateBuckets.get(key) || { count: 0, resetAt: now + 60000 };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + 60000;
    }
    entry.count += 1;
    rateBuckets.set(key, entry);
    if (entry.count > maxPerMin) {
      return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
    }
    next();
  };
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

function formatTag(tag) {
  if (!tag) return '';
  return tag.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function buildAllTrailsUrl(lat, lng, radiusMiles = 3) {
  const dLat = radiusMiles * 0.0145;
  const dLng = dLat / Math.cos((lat * Math.PI) / 180);
  return (
    'https://www.alltrails.com/explore?b_tl_lat=' +
    (lat + dLat).toFixed(4) +
    '&b_tl_lng=' +
    (lng - dLng).toFixed(4) +
    '&b_br_lat=' +
    (lat - dLat).toFixed(4) +
    '&b_br_lng=' +
    (lng + dLng).toFixed(4)
  );
}

async function queryOverpassWithFallback(body) {
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
  ];

  for (const url of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              Accept: 'application/json'
            },
            body
          },
          25000
        );
        if (res.ok) {
          const json = await res.json();
          if (Array.isArray(json?.elements)) return json;
          console.warn('Overpass unexpected payload:', url);
          break;
        }
        const snippet = (await res.text().catch(() => '')).slice(0, 180);
        console.warn(`Overpass ${url} attempt ${attempt + 1} -> HTTP ${res.status}: ${snippet}`);
        if (res.status !== 429 && res.status !== 504 && res.status < 500) break;
      } catch (err) {
        console.warn(`Overpass ${url} attempt ${attempt + 1} -> ${err.name}: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  return null;
}

async function fetchNearbyPOIs(lat, lng, radius = 2000) {
  const query = `
    [out:json][timeout:25];
    (
      nwr["shop"~"supermarket|convenience|bakery|butcher"](around:${radius},${lat},${lng});
      nwr["amenity"~"cafe|pub|pharmacy|school|doctors|dentist|hospital|kindergarten|childcare|charging_station"](around:${radius},${lat},${lng});
      nwr["leisure"~"park|nature_reserve|playground|fitness_centre|sports_centre|swimming_pool"](around:${radius},${lat},${lng});
      nwr["railway"~"station|halt"](around:8000,${lat},${lng});
      node["highway"="bus_stop"](around:1000,${lat},${lng});
      way["highway"~"motorway|trunk|primary"](around:1500,${lat},${lng});
      way["highway"~"footway|bridleway|path"](around:800,${lat},${lng});
      way["railway"="rail"](around:1000,${lat},${lng});
    );
    out center;
  `;

  const empty = {
    supermarkets: [], pubs: [], cafes: [], butchers_bakeries: [],
    essentials: [], green_spaces: [], schools: [], train_stations: [], bus_stops: [],
    health: [], fitness: [], childcare: [], ev: [],
    noise: { rating: 'Unavailable', nearest_major_road: null, nearest_rail: null },
    roads: { nearest_trunk: null, nearest_primary: null },
    walkability: { footpath_segments_800m: 0, rating: 'Unknown', alltrails_url: buildAllTrailsUrl(lat, lng) },
    pois_status: 'unavailable'
  };

  const data = await queryOverpassWithFallback('data=' + encodeURIComponent(query));
  if (!data) return empty;

  const buckets = {
    supermarkets: [], pubs: [], cafes: [], butchers_bakeries: [],
    green_spaces: [], schools: [], train_stations: [], bus_stops: [],
    health: [], fitness: [], childcare: [], ev: []
  };
  const majorRoads = [], trunkRoads = [], railways = [];
  let footpathCount = 0;

  for (const el of data.elements || []) {
    const elLat = el.lat ?? el.center?.lat;
    const elLon = el.lon ?? el.center?.lon;
    if (!elLat || !elLon) continue;

    const tags = el.tags || {};
    const dist = distanceMeters(lat, lng, elLat, elLon);

    if (tags.highway === 'footway' || tags.highway === 'bridleway' || tags.highway === 'path') {
      footpathCount++;
      continue;
    }
    if (tags.highway === 'motorway' || tags.highway === 'trunk' || tags.highway === 'primary') {
      const roadObj = { name: tags.ref || tags.name || formatTag(tags.highway), type: formatTag(tags.highway), distance_m: dist };
      majorRoads.push(roadObj);
      if (tags.highway === 'motorway' || tags.highway === 'trunk') trunkRoads.push(roadObj);
      continue;
    }
    if (tags.railway === 'rail') {
      railways.push({ name: tags.name || 'Railway line', type: 'Rail', distance_m: dist });
      continue;
    }

    const rawType = tags.shop || tags.amenity || tags.leisure || tags.railway || tags.highway;
    const hasRealName = Boolean(tags.name);
    const entry = {
      name: tags.name || formatTag(rawType),
      type: formatTag(rawType),
      hasRealName,
      distance_m: dist,
      approx_walk_mins: Math.max(1, Math.round(dist / 80)),
      approx_drive_mins: Math.max(1, Math.round(dist / 650)),
      lat: elLat,
      lng: elLon
    };

    if (tags.railway === 'station' || tags.railway === 'halt') buckets.train_stations.push(entry);
    else if (tags.highway === 'bus_stop') buckets.bus_stops.push(entry);
    else if (tags.amenity === 'doctors' || tags.amenity === 'dentist' || tags.amenity === 'hospital') buckets.health.push(entry);
    else if (tags.amenity === 'kindergarten' || tags.amenity === 'childcare') buckets.childcare.push(entry);
    else if (tags.amenity === 'charging_station') buckets.ev.push(entry);
    else if (tags.leisure === 'fitness_centre' || tags.leisure === 'sports_centre' || tags.leisure === 'swimming_pool') buckets.fitness.push(entry);
    else if (tags.leisure) buckets.green_spaces.push(entry);
    else if (tags.amenity === 'school') buckets.schools.push(entry);
    else if (tags.shop === 'supermarket' || tags.shop === 'convenience') buckets.supermarkets.push(entry);
    else if (tags.amenity === 'pub') buckets.pubs.push(entry);
    else if (tags.amenity === 'cafe') buckets.cafes.push(entry);
    else if (tags.shop === 'butcher' || tags.shop === 'bakery') buckets.butchers_bakeries.push(entry);
  }

  const sortClean = (arr, limit = 6) => {
    const named = arr.filter((x) => x.hasRealName).sort((a, b) => a.distance_m - b.distance_m);
    const unnamed = arr.filter((x) => !x.hasRealName).sort((a, b) => a.distance_m - b.distance_m);
    const combined = named.length >= 2 ? named : [...named, ...unnamed];
    return combined.slice(0, limit).map(({ hasRealName, ...rest }) => rest);
  };

  const supermarkets = sortClean(buckets.supermarkets, 6);
  const pubs = sortClean(buckets.pubs, 6);
  const cafes = sortClean(buckets.cafes, 6);
  const butchers_bakeries = sortClean(buckets.butchers_bakeries, 6);
  const essentials = [...supermarkets, ...pubs, ...cafes, ...butchers_bakeries]
    .sort((a, b) => a.distance_m - b.distance_m)
    .slice(0, 12);

  const nearestRoad = majorRoads.sort((a, b) => a.distance_m - b.distance_m)[0] || null;
  const nearestTrunk = trunkRoads.sort((a, b) => a.distance_m - b.distance_m)[0] || null;
  const nearestRail = railways.sort((a, b) => a.distance_m - b.distance_m)[0] || null;

  let trafficRating = 'Low (no major A-road/motorway within 1.5km)';
  if (nearestRoad) {
    if (nearestRoad.distance_m < 250) trafficRating = 'Moderate-High (close to major road)';
    else if (nearestRoad.distance_m < 600) trafficRating = 'Moderate (major road nearby)';
    else trafficRating = 'Low-Moderate (major road 600m-1.5km away)';
  }

  let walkRating = 'Low';
  if (footpathCount >= 40) walkRating = 'Very High (dense footpath network)';
  else if (footpathCount >= 18) walkRating = 'Good (multiple footpaths nearby)';
  else if (footpathCount >= 6) walkRating = 'Moderate';

  return {
    supermarkets, pubs, cafes, butchers_bakeries, essentials,
    green_spaces: sortClean(buckets.green_spaces, 5),
    schools: sortClean(buckets.schools, 4),
    train_stations: sortClean(buckets.train_stations, 4),
    bus_stops: sortClean(buckets.bus_stops, 4),
    health: sortClean(buckets.health, 5),
    fitness: sortClean(buckets.fitness, 5),
    childcare: sortClean(buckets.childcare, 4),
    ev: sortClean(buckets.ev, 5),
    noise: { rating: trafficRating, nearest_major_road: nearestRoad, nearest_rail: nearestRail },
    roads: { nearest_trunk: nearestTrunk, nearest_primary: nearestRoad },
    walkability: {
      footpath_segments_800m: footpathCount,
      rating: walkRating,
      alltrails_url: buildAllTrailsUrl(lat, lng, 3)
    },
    pois_status: 'ok'
  };
}

function hasAnyPOIs(payload) {
  return [
    payload.supermarkets,
    payload.pubs,
    payload.cafes,
    payload.butchers_bakeries,
    payload.green_spaces,
    payload.schools,
    payload.train_stations,
    payload.bus_stops,
    payload.health,
    payload.fitness,
    payload.childcare,
    payload.ev
  ].some((arr) => Array.isArray(arr) && arr.length > 0);
}

async function fetchFloodRisk(lat, lng) {
  try {
    const res = await fetchWithTimeout(`https://environment.data.gov.uk/flood-monitoring/id/floods?lat=${lat}&long=${lng}&dist=5`);
    if (!res.ok) return { active_warnings: [], status: 'Unavailable' };
    const json = await res.json();
    const warnings = (json.items || []).slice(0, 5).map((item) => ({
      severity: item.severity || 'Alert',
      area: item.eaAreaName || item.floodArea?.riverOrSea || 'Nearby area',
      description: item.description || (item.message ? item.message.slice(0, 120) : '')
    }));
    return {
      active_warnings: warnings,
      status: warnings.length ? `${warnings.length} active warning(s) within 5km` : 'No active flood warnings within 5km'
    };
  } catch {
    return { active_warnings: [], status: 'Unavailable' };
  }
}

async function fetchAirQuality(lat, lng) {
  try {
    const url = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lng}&current=pm2_5,nitrogen_dioxide,european_aqi`;
    const res = await fetchWithTimeout(url);
    if (!res.ok) return null;
    const json = await res.json();
    const c = json.current || {};
    const aqi = c.european_aqi ?? null;
    let label = 'Unknown';
    if (aqi !== null) {
      if (aqi <= 20) label = 'Good';
      else if (aqi <= 40) label = 'Fair';
      else if (aqi <= 60) label = 'Moderate';
      else label = 'Poor';
    }
    return { aqi, label, pm2_5: c.pm2_5 ?? null, no2: c.nitrogen_dioxide ?? null };
  } catch {
    return null;
  }
}

async function fetchHeritage(lat, lng) {
  try {
    const res = await fetchWithTimeout(`https://www.planning.data.gov.uk/entity.json?dataset=conservation-area&latitude=${lat}&longitude=${lng}&limit=3`);
    if (!res.ok) return { conservation_areas: [] };
    const json = await res.json();
    return { conservation_areas: (json.entities || []).map((e) => e.name || 'Unnamed Conservation Area') };
  } catch {
    return { conservation_areas: [] };
  }
}

async function fetchPlanningApplications(postcode) {
  try {
    const res = await fetchWithTimeout(
      `https://www.planit.org.uk/api/applics/json?pcode=${encodeURIComponent(postcode)}&krad=1.6&pg_sz=8`
    );
    if (!res.ok) return [];
    const json = await res.json();
    return (json.records || []).map((r) => ({
      reference: r.uid || r.name || 'Application',
      description: (r.description || 'Planning application').slice(0, 120),
      status: r.app_state || 'Pending',
      date: r.start_date || r.decided_date || '',
      url: r.url || r.other_fields?.url || null,
      distance_m: r.distance != null ? Math.round(r.distance) : null
    }));
  } catch {
    return [];
  }
}

async function fetchSoldPrices(postcode) {
  try {
    const pc = postcode.trim().toUpperCase();
    const res = await fetchWithTimeout(`https://landregistry.data.gov.uk/data/ppi/transaction-record.json?propertyAddress.postcode=${encodeURIComponent(pc)}&_pageSize=6&_sort=-transactionDate`);
    if (!res.ok) return [];
    const json = await res.json();
    return (json.result?.items || []).map((item) => ({
      price: item.pricePaid,
      date: item.transactionDate,
      address: [item.propertyAddress?.paon, item.propertyAddress?.street].filter(Boolean).join(' ') || pc,
      type: item.propertyType?.label?.[0]?._value || ''
    }));
  } catch {
    return [];
  }
}

async function fetchEPC(postcode) {
  const email = process.env.EPC_API_EMAIL;
  const key = process.env.EPC_API_KEY;
  if (!email || !key) return null;
  try {
    const auth = Buffer.from(`${email}:${key}`).toString('base64');
    const res = await fetchWithTimeout(
      `https://epc.opendatacommunities.org/api/v1/domestic/search?postcode=${encodeURIComponent(postcode)}&size=5`,
      { headers: { Accept: 'application/json', Authorization: `Basic ${auth}` } }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return (json.rows || []).map((r) => ({
      address: r.address,
      rating: r['current-energy-rating'],
      score: r['current-energy-efficiency'],
      floor_area_sqm: r['total-floor-area']
    }));
  } catch {
    return null;
  }
}

function fallbackSummary(data) {
  const train = data.train_stations?.[0];
  const trainPart = train ? `Nearest rail is ${train.name} (${(train.distance_m / 1609.34).toFixed(1)} mi).` : 'No rail station within 8km.';
  return `${data.postcode} in ${data.location.ward}, ${data.location.district} reports ${data.crime.total} crime incidents in the latest period and ${data.flood?.status?.toLowerCase() || 'flood status unavailable'}. ${trainPart}`;
}

async function generateSummary(data) {
  if (!openai) return fallbackSummary(data);
  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: 'You are a candid UK property analyst writing a crisp 2-sentence summary using ONLY the provided JSON. Plain text only.'
        },
        { role: 'user', content: JSON.stringify(data) }
      ]
    });
    return response.choices[0].message.content || fallbackSummary(data);
  } catch (err) {
    console.warn('OpenAI summary fallback:', err.message);
    return fallbackSummary(data);
  }
}

app.post('/api/area-brief', rateLimit(30), async (req, res) => {
  try {
    const rawPostcode = (req.body.postcode || '').trim();
    const priorities = Array.isArray(req.body.priorities) ? req.body.priorities : [];
    const forceRefresh = Boolean(req.body.refresh);
    if (!rawPostcode) return res.status(400).json({ error: 'Please enter a UK postcode.' });

    const cacheKey = `${rawPostcode.toUpperCase().replace(/\s+/g, '')}|${priorities.slice().sort().join(',')}`;
    const cached = briefCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return res.json({ ...cached.payload, cached: true });
    }

    const geoRes = await fetchWithTimeout(`https://api.postcodes.io/postcodes/${encodeURIComponent(rawPostcode)}`);
    if (!geoRes.ok) return res.status(404).json({ error: `Postcode "${rawPostcode}" not found.` });

    const geoJson = await geoRes.json();
    const { postcode, latitude, longitude, admin_district, admin_ward, region, parish } = geoJson.result;

    const [crimeRes, pois, flood, air, heritage, planning, sold_prices, epc] = await Promise.all([
      fetchWithTimeout(`https://data.police.uk/api/crimes-street/all-crime?lat=${latitude}&lng=${longitude}`).catch(() => null),
      fetchNearbyPOIs(latitude, longitude, 2000),
      fetchFloodRisk(latitude, longitude),
      fetchAirQuality(latitude, longitude),
      fetchHeritage(latitude, longitude),
      fetchPlanningApplications(postcode),
      fetchSoldPrices(postcode),
      fetchEPC(postcode)
    ]);

    const crimes = crimeRes && crimeRes.ok ? await crimeRes.json() : [];
    const counts = {};
    for (const c of crimes) counts[c.category] = (counts[c.category] || 0) + 1;
    const topCategories = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([cat, count]) => ({ category: formatTag(cat.replace(/-/g, ' ')), count }));

    const payload = {
      postcode,
      last_updated: new Date().toISOString().split('T')[0],
      user_priorities: priorities,
      location: { district: admin_district, ward: admin_ward, parish: parish || 'N/A', region, lat: latitude, lng: longitude },
      crime: { total: crimes.length, month: crimes[0]?.month || 'Latest', top_categories: topCategories },
      ...pois,
      flood,
      air,
      heritage,
      planning,
      sold_prices,
      epc
    };

    const summary = await generateSummary(payload);
    const fullPayload = { ...payload, summary };

    if (hasAnyPOIs(fullPayload)) {
      briefCache.set(cacheKey, { ts: Date.now(), payload: fullPayload });
      saveDiskCache();
    }

    res.json(fullPayload);
  } catch (err) {
    console.error('area-brief error:', err);
    res.status(500).json({ error: err.message || 'Something went wrong fetching data.' });
  }
});

app.post('/api/ask', rateLimit(40), async (req, res) => {
  try {
    const question = (req.body.question || '').trim();
    const context = req.body.context || {};
    if (!question) return res.status(400).json({ error: 'Please ask a question.' });
    if (!openai) return res.json({ answer: 'AI Q&A requires OPENAI_API_KEY in .env; all 20 verified layers are shown above.' });

    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: 'You are HomeHunt\'s candid neighbourhood assistant. Answer in 2-4 crisp sentences using ONLY the verified JSON context provided.'
        },
        { role: 'user', content: `VERIFIED AREA DATA:\n${JSON.stringify(context)}\n\nBUYER QUESTION: ${question}` }
      ]
    });

    res.json({ answer: response.choices[0].message.content });
  } catch (err) {
    console.error('ask error:', err);
    res.status(500).json({ error: 'Could not answer right now.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\nHomeHunt v3.2 running at http://localhost:${PORT}\n`);
});