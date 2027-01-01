import { fetchPostcodeData, generateAreaBrief } from './brief.js';
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Public demo code removed; add/override codes anytime via PARTNER_CODES env var in Render
const DEFAULT_CODES = {
  'MANSFIELD-01': {
    agency: 'Mansfield Founding Branch',
    limit: 15,
    used: 0,
    expiresAt: '2027-06-30T23:59:59Z',
    active: true
  },
  'HH-FOUNDER-TEST': {
    agency: 'HomeHunt Founder Test Lab',
    limit: 999999,
    used: 0,
    expiresAt: '2030-12-31T23:59:59Z',
    active: true
  }
};

const DATA_DIR = process.env.PREVAL_DATA_DIR || path.join(__dirname, 'data');
const PILOT_LOG_FILE = path.join(DATA_DIR, 'pilot_requests.json');
const LEGACY_PILOT_LOG_FILE = path.join(__dirname, 'pilot_requests.json');
const SLUG_STORE_FILE = path.join(DATA_DIR, 'preval-slugs.json');
const PARTNER_USAGE_FILE = path.join(DATA_DIR, 'partner-usage.json');
const SLUG_REGEX = /^[a-z0-9-]{3,40}$/;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function loadPartnerUsage() {
  try {
    if (fs.existsSync(PARTNER_USAGE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PARTNER_USAGE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.error('Could not read partner-usage.json:', err.message);
  }
  return {};
}

function savePartnerUsage(codesMap) {
  const usage = {};
  for (const [code, record] of Object.entries(codesMap)) {
    usage[code] = Number(record.used) || 0;
  }
  try {
    writeJsonAtomic(PARTNER_USAGE_FILE, usage);
  } catch (err) {
    console.error('Could not save partner-usage.json:', err.message);
  }
}

let partnerCodes = { ...DEFAULT_CODES };
if (process.env.PARTNER_CODES) {
  try {
    const parsed = JSON.parse(process.env.PARTNER_CODES);
    partnerCodes = { ...DEFAULT_CODES, ...parsed };
  } catch (err) {
    console.error('Failed to parse PARTNER_CODES env var; using defaults.', err.message);
  }
}

const savedUsage = loadPartnerUsage();
for (const [code, usedCount] of Object.entries(savedUsage)) {
  if (partnerCodes[code]) {
    partnerCodes[code].used = Math.max(Number(partnerCodes[code].used) || 0, Number(usedCount) || 0);
  }
}

const sessions = new Map();

// Simple in-memory IP rate limiter
function createRateLimiter({ windowMs, max, message }) {
  const buckets = new Map();
  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = buckets.get(key);
    if (!entry || now > entry.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= max) {
      return res.status(429).json({ error: message || 'Too many requests. Please try again shortly.' });
    }
    entry.count += 1;
    return next();
  };
}

const verifyRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many partner code attempts. Please wait 15 minutes and try again.'
});

const trackRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: 'Tracking rate limit reached.'
});

function loadPilotRequests() {
  const sourcePath = fs.existsSync(PILOT_LOG_FILE) ? PILOT_LOG_FILE : LEGACY_PILOT_LOG_FILE;
  try {
    if (fs.existsSync(sourcePath)) {
      return JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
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
    writeJsonAtomic(PILOT_LOG_FILE, list);
  } catch (err) {
    console.error('Could not write pilot_requests.json:', err.message);
  }
}

function loadSlugStore() {
  try {
    if (fs.existsSync(SLUG_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SLUG_STORE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.error('Could not read preval-slugs.json:', err.message);
  }
  return {};
}

function saveSlugStore(store) {
  writeJsonAtomic(SLUG_STORE_FILE, store);
}

function sanitiseSlug(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
}

function sanitisePrevalPayload(payload, existingTracking = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const cleanString = (val, maxLen) => (typeof val === 'string' ? val.trim().slice(0, maxLen) : '');
  const cleanImageDataUrl = (val) => {
    if (typeof val !== 'string' || !val) return '';
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=]+$/i.test(val)) return '';
    return val.length <= 1_800_000 ? val : '';
  };
  const rawColor = cleanString(payload.color, 16);
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#6D1D2C';
  const mode = payload.packMode === 'postval' || payload.mode === 'postval' ? 'postval' : 'preval';

  const tracking = existingTracking && typeof existingTracking === 'object'
    ? existingTracking
    : { views: 0, firstViewedAt: null, lastViewedAt: null, lastAlertSentAt: null, sections: {} };

  return {
    mode,
    packMode: mode,
    postcode: cleanString(payload.postcode, 12).toUpperCase(),
    agency: cleanString(payload.agency, 120),
    color,
    logo: cleanImageDataUrl(payload.logo),
    agent: cleanString(payload.agent, 120),
    role: cleanString(payload.role, 120),
    appt: cleanString(payload.appt, 120),
    phone: cleanString(payload.phone, 40),
    email: cleanString(payload.email, 160),
    notifyEmail: cleanString(payload.notifyEmail, 160) || cleanString(payload.email, 160),
    pitch: cleanString(payload.pitch, 1200),
    guidePrice: cleanString(payload.guidePrice, 120),
    postHeading: cleanString(payload.postHeading, 120),
    marketingPlan: cleanString(payload.marketingPlan, 1200),
    headshot: cleanImageDataUrl(payload.headshot),
    savedAt: new Date().toISOString(),
    tracking
  };
}

async function sendPilotEmail(entry) {
  const apiKey = process.env.RESEND_API_KEY;
  const toEmail = process.env.LEAD_NOTIFY_EMAIL;
  const fromEmail = process.env.RESEND_FROM || 'HomeHunt <onboarding@resend.dev>';

  if (!apiKey || !toEmail) {
    console.warn('Resend skipped: missing RESEND_API_KEY or LEAD_NOTIFY_EMAIL');
    return false;
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      reply_to: entry.email,
      subject: `New HomeHunt Pilot Request: ${entry.agency} (${entry.branchPostcode})`,
      text: [
        `Reference: ${entry.id}`,
        `Name: ${entry.name}`,
        `Agency: ${entry.agency}`,
        `Branch Postcode: ${entry.branchPostcode}`,
        `Work Email: ${entry.email}`,
        `Submitted: ${entry.submittedAt}`
      ].join('\n')
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend HTTP ${res.status}: ${errText}`);
  }

  return true;
}

async function sendVendorOpenAlert({ slug, record, eventType, tab }) {
  const apiKey = process.env.RESEND_API_KEY;
  const toEmail = record.notifyEmail || record.email || process.env.LEAD_NOTIFY_EMAIL;
  const fromEmail = process.env.RESEND_FROM || 'HomeHunt <onboarding@resend.dev>';

  if (!apiKey || !toEmail) return false;

  const packLabel = record.mode === 'postval' ? 'Post-Valuation Follow-Up' : 'Pre-Valuation Pack';
  const subject = `Vendor Opened Brief: ${record.postcode || slug} (${record.agency || 'HomeHunt'})`;
  const lines = [
    `Valuer: ${record.agent || 'Partner'}`,
    `Agency: ${record.agency || 'HomeHunt Partner'}`,
    `Postcode: ${record.postcode || 'N/A'}`,
    `Pack Mode: ${packLabel}`,
    `Event: ${eventType}${tab ? ` (${tab})` : ''}`,
    `Total Opens: ${record.tracking.views}`,
    `Last Viewed: ${record.tracking.lastViewedAt}`,
    `Slug: ${slug}`
  ];

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      subject,
      text: lines.join('\n')
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend alert HTTP ${res.status}: ${errText}`);
  }

  return true;
}

const SAMPLE_REPORT_NG18_5FH = {
  postcode: 'NG18 5FH',
  isSample: true,
  street: 'High Oakham Park',
  town: 'Mansfield',
  county: 'Nottinghamshire',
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

app.post('/api/preval/slug', (req, res) => {
  const { slug, payload } = req.body || {};
  const cleanSlugInput = sanitiseSlug(slug);
  const store = loadSlugStore();
  const existingTracking = cleanSlugInput && store[cleanSlugInput]?.tracking ? store[cleanSlugInput].tracking : null;

  const cleanPayload = sanitisePrevalPayload(payload, existingTracking);
  if (!cleanPayload) {
    return res.status(400).json({ error: 'Invalid Pre-Valuation payload.' });
  }

  let finalSlug = cleanSlugInput;
  if (!SLUG_REGEX.test(finalSlug)) {
    finalSlug = `brief-${crypto.randomBytes(4).toString('hex')}`;
  }

  try {
    store[finalSlug] = cleanPayload;
    saveSlugStore(store);
    return res.status(201).json({ ok: true, slug: finalSlug });
  } catch (err) {
    console.error('Failed to persist Pre-Valuation slug:', err.message);
    return res.status(500).json({ error: 'Could not save short vendor link.' });
  }
});

app.get('/api/preval/slug/:slug', (req, res) => {
  const cleanSlug = sanitiseSlug(req.params.slug);
  if (!SLUG_REGEX.test(cleanSlug)) {
    return res.status(400).json({ error: 'Invalid vendor link slug.' });
  }

  const store = loadSlugStore();
  const payload = store[cleanSlug];
  if (!payload) {
    return res.status(404).json({ error: 'Vendor link not found.' });
  }

  return res.json({ ok: true, slug: cleanSlug, payload });
});

app.get('/api/preval/slug/:slug/stats', requirePartnerAuth, (req, res) => {
  const cleanSlug = sanitiseSlug(req.params.slug);
  if (!SLUG_REGEX.test(cleanSlug)) {
    return res.status(400).json({ error: 'Invalid vendor link slug.' });
  }

  const store = loadSlugStore();
  const record = store[cleanSlug];
  if (!record) {
    return res.status(404).json({ error: 'Vendor link not found.' });
  }

  const tracking = record.tracking || { views: 0, firstViewedAt: null, lastViewedAt: null, sections: {} };
  return res.json({
    ok: true,
    slug: cleanSlug,
    views: tracking.views || 0,
    firstViewedAt: tracking.firstViewedAt || null,
    lastViewedAt: tracking.lastViewedAt || null,
    sections: tracking.sections || {}
  });
});

app.post('/api/preval/slug/:slug/track', trackRateLimit, async (req, res) => {
  const cleanSlug = sanitiseSlug(req.params.slug);
  if (!SLUG_REGEX.test(cleanSlug)) {
    return res.status(400).json({ error: 'Invalid vendor link slug.' });
  }

  const store = loadSlugStore();
  const record = store[cleanSlug];
  if (!record) {
    return res.status(404).json({ error: 'Vendor link not found.' });
  }

  const eventType = req.body?.event === 'tab' ? 'tab' : 'open';
  const tab = typeof req.body?.tab === 'string' ? req.body.tab.slice(0, 32) : '';
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  record.tracking = record.tracking || { views: 0, firstViewedAt: null, lastViewedAt: null, lastAlertSentAt: null, sections: {} };
  record.tracking.sections = record.tracking.sections || {};

  if (eventType === 'open') {
    record.tracking.views = (record.tracking.views || 0) + 1;
    if (!record.tracking.firstViewedAt) record.tracking.firstViewedAt = nowIso;
    record.tracking.lastViewedAt = nowIso;
  } else if (tab) {
    record.tracking.sections[tab] = (record.tracking.sections[tab] || 0) + 1;
    record.tracking.lastViewedAt = nowIso;
  }

  const lastAlertMs = record.tracking.lastAlertSentAt ? new Date(record.tracking.lastAlertSentAt).getTime() : 0;
  const shouldAlert = eventType === 'open' && (nowMs - lastAlertMs > ALERT_COOLDOWN_MS);

  if (shouldAlert) {
    try {
      const sent = await sendVendorOpenAlert({ slug: cleanSlug, record, eventType, tab });
      if (sent) record.tracking.lastAlertSentAt = nowIso;
    } catch (err) {
      console.error('Vendor open alert email failed:', err.message);
    }
  }

  try {
    saveSlugStore(store);
  } catch (err) {
    console.error('Failed to save tracking stats:', err.message);
  }

  return res.json({
    ok: true,
    alertSent: shouldAlert,
    views: record.tracking.views,
    lastViewedAt: record.tracking.lastViewedAt,
    sections: record.tracking.sections
  });
});

app.post('/api/pilot-request', async (req, res) => {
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

  try {
    await sendPilotEmail(entry);
  } catch (err) {
    console.error('Failed to send pilot request email via Resend:', err.message);
  }

  res.status(201).json({
    ok: true,
    referenceId: entry.id,
    message: 'Thank you. Our founding team will review your branch postcode and send your private Partner Access Code within 24 hours.'
  });
});

app.post('/api/partner/verify', verifyRateLimit, (req, res) => {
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

  const { code, record } = req.partner;
  if (record.used >= record.limit) {
    return res.status(429).json({ error: 'Pilot report allowance reached. Contact HomeHunt to expand your tier.' });
  }

  const formatted = formatPostcode(compact);

  try {
    const rawData = await fetchPostcodeData(formatted);
    const brief = await generateAreaBrief(rawData);
    record.used += 1;
    savePartnerUsage(partnerCodes);

    const location = rawData?.location || rawData?.postcodeData || {};
    const remainingReports = Math.max(0, record.limit - record.used);

    const town =
      location.district ||
      location.admin_district ||
      location.parish ||
      rawData?.town ||
      '';

    const county =
      location.county ||
      location.admin_county ||
      location.region ||
      rawData?.county ||
      '';

    const ward =
      location.ward ||
      location.admin_ward ||
      rawData?.ward ||
      '';

    return res.json({
      ok: true,
      code,
      postcode: formatted,
      town,
      county,
      ward,
      region: location.region || '',
      parish: location.parish || '',
      crime: rawData?.crime_latest_month || null,
      brief,
      rawData,
      isSample: false,
      remainingReports
    });
  } catch (err) {
    console.error('Report generation failed:', err);
    return res.status(500).json({ error: 'Could not generate live brief for that postcode.' });
  }
});

app.use((err, _req, res, next) => {
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({
      error: 'Logo or headshot is too large. Please use a smaller image.'
    });
  }
  return next(err);
});

app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`HomeHunt server running at http://localhost:${PORT}`);
});