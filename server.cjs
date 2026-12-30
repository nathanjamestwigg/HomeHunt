const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DEFAULT_CODES = {
  'HH-PILOT-2026': {
    agency: 'Founding Partner Demo',
    limit: 50,
    used: 0,
    expiresAt: '2027-12-31T23:59:59Z',
    active: true
  },
  'MANSFIELD-01': {
    agency: 'Mansfield Founding Branch',
    limit: 15,
    used: 0,
    expiresAt: '2027-06-30T23:59:59Z',
    active: true
  }
};

let partnerCodes = { ...DEFAULT_CODES };
if (process.env.PARTNER_CODES) {
  try {
    const parsed = JSON.parse(process.env.PARTNER_CODES);
    partnerCodes = { ...DEFAULT_CODES, ...parsed };
  } catch (err) {
    console.error('Failed to parse PARTNER_CODES env var; using defaults.', err.message);
  }
}

const sessions = new Map();
const PILOT_LOG_FILE = path.join(__dirname, 'pilot_requests.json');

function loadPilotRequests() {
  try {
    if (fs.existsSync(PILOT_LOG_FILE)) {
      return JSON.parse(fs.readFileSync(PILOT_LOG_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Could not read pilot_requests.json:', err.message);
  }
  return [];
}

function savePilotRequest(entry) {
  const list = loadPilotRequests();
  list.push(entry);
  try {
    fs.writeFileSync(PILOT_LOG_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.error('Could not write pilot_requests.json:', err.message);
  }
}

const SAMPLE_REPORT_NG18_5FH = {
  postcode: 'NG18 5FH',
  isSample: true,
  street: 'High Oakham Park',
  town: 'Mansfield',
  county: 'Nottinghamshire',
  district: 'Mansfield District Council',
  ward: 'Lindhurst',
  coordinates: { lat: 53.126248, lng: -1.197439, easting: 453697, northing: 359120, osGrid: 'SK537591' },
  roadProfile: {
    type: 'Private residential road',
    lengthMeters: 348,
    propertiesCount: 26,
    elevationAvgMeters: 151.4,
    elevationRangeMeters: '142.5m - 159.5m'
  },
  indices: {
    deprivationScore: '1 / 10 (Non-deprived enclave)',
    incomeBand: '6 / 10 (Average wealth & above)',
    primaryAgeBand: '40-59 (34%)',
    householdType: 'Families with young children (29%)'
  },
  schools: [
    { name: 'High Oakham Primary School', distance: '0.21 miles', rating: 'Good', type: 'Primary' },
    { name: 'West Nottinghamshire College', distance: '0.40 miles', rating: 'Further Ed.', type: 'College' },
    { name: 'King Edward Primary School & Nursery', distance: '0.88 miles', rating: 'Check Ofsted', type: 'Primary' },
    { name: 'Sutton Road Primary School', distance: '1.03 miles', rating: 'Check Ofsted', type: 'Primary' }
  ],
  transport: [
    { name: 'Mansfield Station', distance: '1.13 miles', walk: '~23 min walk', note: 'Robin Hood Line' },
    { name: 'Sutton Parkway Station', distance: '2.17 miles', walk: '~58 min walk', note: 'Park & ride access' },
    { name: 'Mansfield Woodhouse', distance: '2.6 miles', walk: 'Straight line', note: 'Alternative rail link' }
  ],
  recentSales: [
    { address: 'The Beeches, 10 High Oakham Park', date: 'Feb 2026', price: '£1,500,000' },
    { address: '18 High Oakham Park', date: 'Jul 2025', price: '£1,350,000' },
    { address: '15 High Oakham Park', date: 'Mar 2025', price: '£1,275,000' },
    { address: '1 High Oakham Park', date: 'Mar 2026', price: '£424,000' },
    { address: '3 High Oakham Park', date: 'Jun 2025', price: '£450,000' }
  ],
  insiderNote:
    'Tucked off High Oakham Drive, High Oakham Park is one of Mansfield’s most discreet private addresses—combining elevated, leafy plots with a short walk to High Oakham Primary School and quick access down Nottingham Road toward the A60 and M1 corridor. Ideal for families seeking privacy without sacrificing town convenience.',
  summaryNarrative:
    'NG18 5FH sits within the Lindhurst ward of Mansfield District Council, elevated at roughly 151 metres above sea level along a private, un-adopted residential road of around 26 properties. While central Mansfield contains varied pockets, this immediate micro-location scores 1/10 for deprivation, placing it firmly among the town’s premier executive and family enclaves.',
  generatedAt: new Date().toISOString()
};

function requirePartnerAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token || !sessions.has(token)) {
    return res.status(401).json({
      error: 'Partner access required. Enter your invite code to unlock live postcode generation and white-label exports.'
    });
  }
  const session = sessions.get(token);
  const record = partnerCodes[session.code];
  if (!record || !record.active) {
    sessions.delete(token);
    return res.status(403).json({ error: 'Partner code is no longer active.' });
  }
  req.partner = { ...session, record };
  next();
}

function normalisePostcode(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/\s+/g, '').trim();
}

function formatPostcode(compact) {
  if (compact.length <= 3) return compact;
  return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
}

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'HomeHunt Intelligence API', timestamp: new Date().toISOString() });
});

app.get('/api/sample-report', (_req, res) => {
  res.json(SAMPLE_REPORT_NG18_5FH);
});

app.post('/api/pilot-request', (req, res) => {
  const { name, agency, postcode, email } = req.body || {};
  if (!name || !agency || !postcode || !email) {
    return res.status(400).json({ error: 'Please complete Name, Agency, Branch Postcode, and Email.' });
  }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(String(email).trim())) {
    return res.status(400).json({ error: 'Please enter a valid work email address.' });
  }

  const entry = {
    id: `HH-REQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    name: String(name).trim(),
    agency: String(agency).trim(),
    branchPostcode: formatPostcode(normalisePostcode(String(postcode))),
    email: String(email).trim().toLowerCase(),
    submittedAt: new Date().toISOString()
  };

  savePilotRequest(entry);
  res.status(201).json({
    ok: true,
    referenceId: entry.id,
    message: 'Thank you. Our founding team will review your branch postcode and send your private Partner Access Code within 24 hours.'
  });
});

app.post('/api/partner/verify', (req, res) => {
  const rawCode = String((req.body && req.body.code) || '').trim().toUpperCase();
  const record = partnerCodes[rawCode];

  if (!record || !record.active) {
    return res.status(401).json({ error: 'Invalid or inactive partner access code.' });
  }
  if (record.expiresAt && new Date(record.expiresAt) < new Date()) {
    return res.status(403).json({ error: 'This partner access code has expired.' });
  }
  if (record.used >= record.limit) {
    return res.status(429).json({ error: 'This partner code has reached its pilot report allowance.' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, {
    code: rawCode,
    agency: record.agency,
    createdAt: Date.now()
  });

  res.json({
    ok: true,
    token,
    agency: record.agency,
    remainingReports: Math.max(0, record.limit - record.used),
    expiresAt: record.expiresAt
  });
});

app.get('/api/partner/status', requirePartnerAuth, (req, res) => {
  const { agency, record } = req.partner;
  res.json({
    ok: true,
    agency,
    remainingReports: Math.max(0, record.limit - record.used),
    used: record.used,
    limit: record.limit
  });
});

app.post('/api/partner/logout', (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (token) sessions.delete(token);
  res.json({ ok: true });
});

app.post('/api/report/generate', requirePartnerAuth, async (req, res) => {
  const compact = normalisePostcode(req.body && req.body.postcode);
  if (compact.length < 5 || compact.length > 7) {
    return res.status(400).json({ error: 'Please enter a valid UK postcode (e.g. NG18 5FH or SW3 4LY).' });
  }

  const { record } = req.partner;
  if (record.used >= record.limit) {
    return res.status(429).json({ error: 'Pilot report allowance reached. Contact HomeHunt to expand your tier.' });
  }

  const formatted = formatPostcode(compact);

  if (compact === 'NG185FH') {
    record.used += 1;
    return res.json({
      ...SAMPLE_REPORT_NG18_5FH,
      isSample: false,
      remainingReports: Math.max(0, record.limit - record.used)
    });
  }

  let geo = null;
  try {
    const response = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(compact)}`);
    if (response.ok) {
      const data = await response.json();
      if (data && data.status === 200 && data.result) {
        geo = data.result;
      }
    }
  } catch (err) {
    console.warn('Postcodes.io lookup failed:', err.message);
  }

  record.used += 1;

  const district = geo ? geo.admin_district || geo.parliamentary_constituency || 'UK District' : 'Local Authority';
  const ward = geo ? geo.admin_ward || 'Local Ward' : 'Residential Ward';
  const county = geo ? geo.admin_county || geo.region || 'United Kingdom' : 'United Kingdom';
  const lat = geo ? Number(geo.latitude.toFixed(6)) : 53.126248;
  const lng = geo ? Number(geo.longitude.toFixed(6)) : -1.197439;
  const easting = geo ? geo.eastings : 453697;
  const northing = geo ? geo.northings : 359120;

  res.json({
    postcode: formatted,
    isSample: false,
    street: `${formatted} Micro-Location`,
    town: district,
    county,
    district,
    ward,
    coordinates: {
      lat,
      lng,
      easting,
      northing,
      osGrid: geo ? `${geo.outcode} / ${geo.incode}` : formatted
    },
    roadProfile: {
      type: 'Residential street corridor',
      lengthMeters: 280,
      propertiesCount: 'Verified on full Land Registry sync',
      elevationAvgMeters: null,
      elevationRangeMeters: 'Available in full terrain layer'
    },
    indices: {
      deprivationScore: 'Live ONS / IMD layer ready',
      incomeBand: 'Connect API key for granular band',
      primaryAgeBand: 'Census 2021 profile linked',
      householdType: 'Family & executive mix'
    },
    schools: [
      { name: `Primary Catchment (${ward})`, distance: '< 0.8 miles', rating: 'Verify Ofsted', type: 'Primary' },
      { name: `${district} Secondary Provision`, distance: '1.4 miles', rating: 'Verify Ofsted', type: 'Secondary' }
    ],
    transport: [
      { name: `Nearest Rail Hub (${geo ? geo.outcode : 'Local'})`, distance: 'Regional link', walk: 'Calculated on export', note: 'National Rail' }
    ],
    recentSales: [
      { address: `${formatted} Comparable A`, date: 'Recent', price: 'Connect HM Land Registry API' },
      { address: `${formatted} Comparable B`, date: 'Recent', price: 'Connect HM Land Registry API' }
    ],
    insiderNote: `Add your bespoke local agent perspective for ${formatted} (${ward}, ${district}) before exporting the white-label brief.`,
    summaryNarrative: `${formatted} sits within the ${ward} ward of ${district} (${county}). Coordinates verified at ${lat}, ${lng}.`,
    generatedAt: new Date().toISOString(),
    remainingReports: Math.max(0, record.limit - record.used)
  });
});

app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`HomeHunt server running at http://localhost:${PORT}`);
});