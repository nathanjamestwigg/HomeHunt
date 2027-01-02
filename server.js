import 'dotenv/config';
import { fetchPostcodeData, generateAreaBrief } from './brief.js';
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

if (process.env.TRUST_PROXY) {
  app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY);
}

// Lightweight security headers (zero extra dependencies)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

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
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');
const SLUG_REGEX = /^[a-z0-9-]{3,40}$/;
const UK_POSTCODE_REGEX = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const CTA_ALERT_COOLDOWN_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DAILY_REPORT_CAP = Math.max(1, Number(process.env.DAILY_REPORT_CAP) || 100);
const REQUIRE_PARTNER_FOR_SLUG = process.env.REQUIRE_PARTNER_FOR_SLUG === 'true';

let dailyReportState = { date: new Date().toISOString().slice(0, 10), used: 0, reserved: 0 };
function reserveDailyCap() {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyReportState.date !== today) {
    dailyReportState = { date: today, used: 0, reserved: 0 };
  }
  if (dailyReportState.used + dailyReportState.reserved >= DAILY_REPORT_CAP) return false;
  dailyReportState.reserved += 1;
  return true;
}
function commitDailyCap() {
  dailyReportState.reserved = Math.max(0, dailyReportState.reserved - 1);
  dailyReportState.used += 1;
}
function releaseDailyCap() {
  dailyReportState.reserved = Math.max(0, dailyReportState.reserved - 1);
}

function escapeAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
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
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      partnerCodes = { ...DEFAULT_CODES, ...parsed };
    }
  } catch (err) {
    console.error('Failed to parse PARTNER_CODES env var; using defaults.', err.message);
  }
}

const savedUsage = loadPartnerUsage();
for (const [code, usedCount] of Object.entries(savedUsage)) {
  if (partnerCodes[code]) {
    partnerCodes[code].used = Math.max(Number(partnerCodes[code].used) || 0, Number(usedCount) || 0);
    partnerCodes[code].reserved = 0;
  }
}

const sessions = new Map();
function pruneExpiredSessions() {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (now > session.expiresAt) sessions.delete(token);
  }
}

function createRateLimiter({ windowMs, max, message }) {
  const buckets = new Map();
  let lastPrune = Date.now();
  return (req, res, next) => {
    const now = Date.now();
    if (now - lastPrune > windowMs) {
      for (const [k, v] of buckets.entries()) {
        if (now > v.resetAt) buckets.delete(k);
      }
      lastPrune = now;
    }
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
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

const reportRateLimit = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 15,
  message: 'Report generation rate limit reached. Please wait a few minutes before running more postcodes.'
});

const slugCreateRateLimit = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 30,
  message: 'Link creation rate limit reached. Please wait a few minutes and try again.'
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

function sanitiseEmail(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().slice(0, 160);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : '';
}

function sanitisePrevalPayload(payload, existingTracking = null, ownerCode = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const cleanString = (val, maxLen) => (typeof val === 'string' ? val.trim().slice(0, maxLen) : '');
  const cleanImageDataUrl = (val) => {
    if (typeof val !== 'string' || !val) return '';
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=]+$/i.test(val)) return '';
    return val.length <= 450_000 ? val : '';
  };
  const rawColor = cleanString(payload.color, 16);
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#6D1D2C';
  const mode = payload.packMode === 'postval' || payload.mode === 'postval' ? 'postval' : 'preval';

  const tracking = existingTracking && typeof existingTracking === 'object'
    ? existingTracking
    : {
        views: 0,
        ctaClicks: 0,
        lastCtaAt: null,
        firstViewedAt: null,
        lastViewedAt: null,
        lastAlertSentAt: null,
        lastCtaAlertSentAt: null,
        sections: {},
        events: []
      };

  const email = sanitiseEmail(payload.email);
  const notifyEmail = sanitiseEmail(payload.notifyEmail) || email;

  return {
    mode,
    packMode: mode,
    ownerCode: ownerCode || null,
    postcode: cleanString(payload.postcode, 12).toUpperCase(),
    agency: cleanString(payload.agency, 120),
    color,
    logo: cleanImageDataUrl(payload.logo),
    agent: cleanString(payload.agent, 120),
    role: cleanString(payload.role, 120),
    appt: cleanString(payload.appt, 120),
    phone: cleanString(payload.phone, 40),
    email,
    notifyEmail,
    pitch: cleanString(payload.pitch, 1200),
    guidePrice: cleanString(payload.guidePrice, 120),
    postHeading: cleanString(payload.postHeading, 120),
    marketingPlan: cleanString(payload.marketingPlan, 1200),
    headshot: cleanImageDataUrl(payload.headshot),
    savedAt: new Date().toISOString(),
    tracking
  };
}

function toPublicVendorPayload(record) {
  if (!record || typeof record !== 'object') return null;
  const { notifyEmail: _notifyEmail, tracking: _tracking, ownerCode: _ownerCode, ...publicFields } = record;
  return publicFields;
}

const osrmCache = new Map();
const OSRM_CACHE_TTL_MS = 60 * 60 * 1000;

async function fetchFloodAlerts(lat, lng) {
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (Number.isNaN(numLat) || Number.isNaN(numLng)) {
    return {
      status: 'unavailable',
      radiusKm: 5,
      activeCount: 0,
      alerts: [],
      error: 'Missing coordinates for flood check.',
      checkedAt: new Date().toISOString()
    };
  }

  try {
    const url = `https://environment.data.gov.uk/flood-monitoring/id/floods?lat=${encodeURIComponent(numLat)}&long=${encodeURIComponent(numLng)}&dist=5`;
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { Accept: 'application/json', 'User-Agent': 'HomeHunt/1.0' },
      signal: AbortSignal.timeout(7000)
    });

    // EA returns 404 when no warnings/alerts exist for a queried area
    if (res.status === 404) {
      return {
        status: 'clear',
        radiusKm: 5,
        activeCount: 0,
        alerts: [],
        checkedAt: new Date().toISOString(),
        source: 'Environment Agency Real-Time Flood Monitoring API (OGL)'
      };
    }

    if (!res.ok) {
      return {
        status: 'unavailable',
        httpStatus: res.status,
        radiusKm: 5,
        activeCount: 0,
        alerts: [],
        error: `Environment Agency returned HTTP ${res.status}.`,
        checkedAt: new Date().toISOString()
      };
    }

    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    const alerts = items.slice(0, 6).map((item) => ({
      severity: item.severity || 'Flood Alert',
      severityLevel: item.severityLevel ?? null,
      description: item.description || item.floodArea?.riverOrSea || 'Active Environment Agency warning',
      area: item.floodArea?.label || item.eaAreaName || '',
      message: item.message || '',
      timeRaised: item.timeRaised || item.timeMessageChanged || null
    }));

    return {
      status: alerts.length ? 'alerts_active' : 'clear',
      radiusKm: 5,
      activeCount: items.length,
      alerts,
      checkedAt: new Date().toISOString(),
      source: 'Environment Agency Real-Time Flood Monitoring API (OGL)'
    };
  } catch (err) {
    console.warn('Flood alerts fetch failed:', err.message);
    return {
      status: 'unavailable',
      radiusKm: 5,
      activeCount: 0,
      alerts: [],
      error: err?.name === 'TimeoutError' || err?.name === 'AbortError'
        ? 'Environment Agency request timed out.'
        : (err?.message || 'Flood feed unreachable.'),
      checkedAt: new Date().toISOString()
    };
  }
}

async function fetchEpcSummary(postcode) {
  const token = (process.env.EPC_API_TOKEN || '').trim();
  if (!token) {
    return {
      status: 'no_token',
      totalCertificates: 0,
      latestByAddress: [],
      ratingCounts: {},
      note: 'Set EPC_API_TOKEN in environment variables to enable live postcode EPC summaries.'
    };
  }

  const cleanPostcode = String(postcode || '').trim().toUpperCase();
const baseUrl = (
  process.env.EPC_API_BASE_URL ||
  'https://api.get-energy-performance-data.communities.gov.uk/api/domestic/search'
).replace(/\/+$/, '');
const authScheme = (process.env.EPC_AUTH_SCHEME || 'Bearer').trim();
const authHeader = /^(Bearer|Basic)\s+/i.test(token)
  ? token
  : `${authScheme} ${token}`;

  try {
    const sep = baseUrl.includes('?') ? '&' : '?';
    const url = `${baseUrl}${sep}postcode=${encodeURIComponent(cleanPostcode)}&page-size=50`;
    const res = await fetch(url, {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(7000)
    });

    if (!res.ok) {
      const isAuth = res.status === 401 || res.status === 403;
      const isNotFound = res.status === 404;
      return {
        status: 'error',
        httpStatus: res.status,
        totalCertificates: 0,
        latestByAddress: [],
        ratingCounts: {},
        note: isAuth
          ? 'EPC_API_TOKEN was rejected by GOV.UK API. Verify the token and auth scheme in Render/local .env.'
          : isNotFound
            ? 'GOV.UK EPC API returned HTTP 404 (check EPC_API_BASE_URL / endpoint migration).'
            : `GOV.UK EPC API returned HTTP ${res.status}.`
      };
    }

    const text = await res.text();
    if (!text.trim()) {
      return {
        status: 'empty',
        totalCertificates: 0,
        latestByAddress: [],
        ratingCounts: {},
        note: 'No domestic EPC certificates returned for this exact postcode (England & Wales only).'
      };
    }

    const data = JSON.parse(text);
    const rows = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.rows) ? data.rows : []);
    if (!rows.length) {
      return {
        status: 'empty',
        totalCertificates: 0,
        latestByAddress: [],
        ratingCounts: {},
        note: 'No domestic EPC certificates returned for this exact postcode (England & Wales only).'
      };
    }

  const byAddress = new Map();
  for (const row of rows) {
    const rawAddress = row.addressLine1 || row.address || row.address1 || 'Property';
    const address = [rawAddress, row.addressLine2].filter(Boolean).map(x=>String(x).trim()).join(', ');
    const lodgement = row.registrationDate || row.lodgementDate || row['lodgement-date'] || row.inspectionDate || '';
    const key = String(row.uprn || address).toLowerCase();
    const existing = byAddress.get(key);
    if (!existing || String(lodgement) > String(existing.lodgementDate || '')) {
      byAddress.set(key, {
        address,
        rating: String(row.currentEnergyEfficiencyBand || row.currentEnergyRating || row['current-energy-rating'] || '-').toUpperCase(),
        efficiency: row.currentEnergyEfficiency ?? row['current-energy-efficiency'] ?? null,
        potentialRating: String(row.potentialEnergyEfficiencyBand || row.potentialEnergyRating || row['potential-energy-rating'] || '').toUpperCase(),
        floorArea: row.totalFloorArea ?? row['total-floor-area'] ?? null,
        lodgementDate: lodgement || ''
      });
    }
  }

    const latestByAddress = Array.from(byAddress.values()).slice(0, 12);
    const ratingCounts = {};
    for (const item of latestByAddress) {
      if (item.rating && item.rating !== '—') {
        ratingCounts[item.rating] = (ratingCounts[item.rating] || 0) + 1;
      }
    }

    return {
      status: 'ok',
      totalCertificates: rows.length,
      uniqueAddresses: byAddress.size,
      latestByAddress,
      ratingCounts,
      source: 'GOV.UK Energy Performance of Buildings API'
    };
  } catch (err) {
    console.warn('EPC API fetch failed:', err.message);
    return {
      status: 'error',
      totalCertificates: 0,
      latestByAddress: [],
      ratingCounts: {},
      note: err?.name === 'TimeoutError' || err?.name === 'AbortError'
        ? 'GOV.UK EPC API request timed out.'
        : 'Could not reach the GOV.UK EPC API right now.'
    };
  }
}

async function fetchOsrmDriveTimes(origin, items) {
  const originLat = Number(origin?.lat);
  const originLng = Number(origin?.lng);
  if (Number.isNaN(originLat) || Number.isNaN(originLng) || !Array.isArray(items) || !items.length) {
    return Array.isArray(items) ? items : [];
  }

  return Promise.all(
    items.map(async (item) => {
      const lat = Number(item?.lat ?? item?.latitude);
      const lng = Number(item?.lng ?? item?.lon ?? item?.longitude);
      if (Number.isNaN(lat) || Number.isNaN(lng)) return item;

      const cacheKey = `${originLat.toFixed(4)},${originLng.toFixed(4)}:${lat.toFixed(4)},${lng.toFixed(4)}`;
      const cached = osrmCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < OSRM_CACHE_TTL_MS) {
        return { ...item, lat, lng, ...cached.value };
      }

      try {
        const url = `https://router.project-osrm.org/route/v1/driving/${originLng},${originLat};${lng},${lat}?overview=false`;
        const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
        if (!res.ok) return { ...item, lat, lng };
        const json = await res.json();
        const route = json?.routes?.[0];
        if (!route || typeof route.duration !== 'number') return { ...item, lat, lng };
        const mins = Math.max(1, Math.round(route.duration / 60));
        const roadDistanceKm = typeof route.distance === 'number' ? Number((route.distance / 1000).toFixed(1)) : null;
        const value = { driveMinutes: mins, driveTime: `~${mins} min drive`, roadDistanceKm };
        if (osrmCache.size > 2000) osrmCache.clear();
        osrmCache.set(cacheKey, { ts: Date.now(), value });
        return { ...item, lat, lng, ...value };
      } catch {
        return { ...item, lat, lng };
      }
    })
  );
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
    }),
    signal: AbortSignal.timeout(5000)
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
  const subject = eventType === 'cta_confirm'
    ? `Vendor Clicked Confirm/Instruct: ${record.postcode || slug}`
    : `Vendor Opened Brief: ${record.postcode || slug} (${record.agency || 'HomeHunt'})`;
  const lines = [
    `Valuer: ${record.agent || 'Partner'}`,
    `Agency: ${record.agency || 'HomeHunt Partner'}`,
    `Postcode: ${record.postcode || 'N/A'}`,
    `Pack Mode: ${packLabel}`,
    `Event: ${eventType}${tab ? ` (${tab})` : ''}`,
    `Total Opens: ${record.tracking.views}`,
    `Total Confirm Clicks: ${record.tracking.ctaClicks || 0}`,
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
    }),
    signal: AbortSignal.timeout(5000)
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
    { name: 'High Oakham Primary School', distance: '0.21 miles', rating: 'Good', type: 'Primary', lat: 53.1287, lng: -1.1946 },
    { name: 'West Nottinghamshire College', distance: '0.40 miles', rating: 'Further Ed.', type: 'College', lat: 53.1419, lng: -1.2016 },
    { name: 'King Edward Primary School & Nursery', distance: '0.88 miles', rating: 'Check Ofsted', type: 'Primary', lat: 53.1365, lng: -1.1862 },
    { name: 'Sutton Road Primary School', distance: '1.03 miles', rating: 'Check Ofsted', type: 'Primary', lat: 53.1348, lng: -1.2134 }
  ],
  transport: [
    { name: 'Mansfield Station', distance: '1.13 miles', walk: '~23 min walk', note: 'Robin Hood Line', lat: 53.1407, lng: -1.1976 },
    { name: 'Sutton Parkway Station', distance: '2.17 miles', walk: '~58 min walk', note: 'Park & ride access', lat: 53.1234, lng: -1.2468 },
    { name: 'Mansfield Woodhouse', distance: '2.6 miles', walk: 'Straight line', note: 'Alternative rail link', lat: 53.1647, lng: -1.1904 }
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

function extractBearerToken(req) {
  const authHeader = req.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
}

function requirePartnerAuth(req, res, next) {
  pruneExpiredSessions();
  const token = extractBearerToken(req);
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

function attachOptionalPartner(req, _res, next) {
  pruneExpiredSessions();
  const token = extractBearerToken(req);
  if (token && sessions.has(token)) {
    const session = sessions.get(token);
    const record = partnerCodes[session.code];
    if (record && record.active) {
      req.partner = { ...session, record };
    }
  }
  next();
}

function optionalPartnerForSlug(req, res, next) {
  if (!REQUIRE_PARTNER_FOR_SLUG) return attachOptionalPartner(req, res, next);
  return requirePartnerAuth(req, res, next);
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
  res.json({
    status: 'ok',
    service: 'HomeHunt Intelligence API',
    dailyReportsUsed: dailyReportState.used,
    dailyReportsReserved: dailyReportState.reserved,
    dailyReportCap: DAILY_REPORT_CAP,
    osrmCacheSize: osrmCache.size,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/sample-report', async (_req, res) => {
  const { lat, lng } = SAMPLE_REPORT_NG18_5FH.coordinates;
  const [flood, epc, schools, transport] = await Promise.all([
    fetchFloodAlerts(lat, lng),
    fetchEpcSummary(SAMPLE_REPORT_NG18_5FH.postcode),
    fetchOsrmDriveTimes({ lat, lng }, SAMPLE_REPORT_NG18_5FH.schools),
    fetchOsrmDriveTimes({ lat, lng }, SAMPLE_REPORT_NG18_5FH.transport)
  ]);
  res.json({
    ...SAMPLE_REPORT_NG18_5FH,
    schools,
    transport,
    checks: { flood, epc }
  });
});

app.post('/api/preval/slug', slugCreateRateLimit, optionalPartnerForSlug, (req, res) => {
  const { slug, payload } = req.body || {};
  const cleanSlugInput = sanitiseSlug(slug);
  const store = loadSlugStore();
  const existing = cleanSlugInput ? store[cleanSlugInput] : null;
  const requesterCode = req.partner?.code || null;

  if (existing && existing.ownerCode && existing.ownerCode !== requesterCode) {
    return res.status(403).json({ error: 'This vendor link belongs to another partner branch.' });
  }

  const existingTracking = existing?.tracking && existing.postcode === String(payload?.postcode || '').toUpperCase()
    ? existing.tracking
    : null;

  const ownerCode = existing?.ownerCode || requesterCode;
  const cleanPayload = sanitisePrevalPayload(payload, existingTracking, ownerCode);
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
    res.setHeader('Cache-Control', 'no-store');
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

  res.setHeader('Cache-Control', 'no-store');
  const store = loadSlugStore();
  const record = store[cleanSlug];
  if (!record) {
    return res.status(404).json({ error: 'Vendor link not found.' });
  }

  return res.json({ ok: true, slug: cleanSlug, payload: toPublicVendorPayload(record) });
});

app.get('/api/preval/slug/:slug/stats', requirePartnerAuth, (req, res) => {
  const cleanSlug = sanitiseSlug(req.params.slug);
  if (!SLUG_REGEX.test(cleanSlug)) {
    return res.status(400).json({ error: 'Invalid vendor link slug.' });
  }

  res.setHeader('Cache-Control', 'no-store');
  const store = loadSlugStore();
  const record = store[cleanSlug];
  if (!record) {
    return res.status(404).json({ error: 'Vendor link not found.' });
  }

  if (record.ownerCode && record.ownerCode !== req.partner.code) {
    return res.status(403).json({ error: 'Not authorised to view telemetry for this link.' });
  }

  const tracking = record.tracking || { views: 0, ctaClicks: 0, lastCtaAt: null, firstViewedAt: null, lastViewedAt: null, sections: {}, events: [] };
  return res.json({
    ok: true,
    slug: cleanSlug,
    views: tracking.views || 0,
    ctaClicks: tracking.ctaClicks || 0,
    lastCtaAt: tracking.lastCtaAt || null,
    firstViewedAt: tracking.firstViewedAt || null,
    lastViewedAt: tracking.lastViewedAt || null,
    sections: tracking.sections || {},
    events: Array.isArray(tracking.events) ? tracking.events.slice(-20) : []
  });
});

app.post('/api/preval/slug/:slug/track', trackRateLimit, async (req, res) => {
  const cleanSlug = sanitiseSlug(req.params.slug);
  if (!SLUG_REGEX.test(cleanSlug)) {
    return res.status(400).json({ error: 'Invalid vendor link slug.' });
  }

  res.setHeader('Cache-Control', 'no-store');
  const store = loadSlugStore();
  const record = store[cleanSlug];
  if (!record) {
    return res.status(404).json({ error: 'Vendor link not found.' });
  }

  const rawEvent = req.body?.event;
  const eventType = rawEvent === 'tab' ? 'tab' : (rawEvent === 'cta_confirm' ? 'cta_confirm' : 'open');
  const tab = typeof req.body?.tab === 'string' ? req.body.tab.slice(0, 32) : '';
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  record.tracking = record.tracking || {
    views: 0,
    ctaClicks: 0,
    lastCtaAt: null,
    firstViewedAt: null,
    lastViewedAt: null,
    lastAlertSentAt: null,
    lastCtaAlertSentAt: null,
    sections: {},
    events: []
  };
  record.tracking.sections = record.tracking.sections || {};
  record.tracking.events = Array.isArray(record.tracking.events) ? record.tracking.events : [];

  if (eventType === 'open') {
    record.tracking.views = (record.tracking.views || 0) + 1;
    if (!record.tracking.firstViewedAt) record.tracking.firstViewedAt = nowIso;
    record.tracking.lastViewedAt = nowIso;
  } else if (eventType === 'cta_confirm') {
    record.tracking.ctaClicks = (record.tracking.ctaClicks || 0) + 1;
    record.tracking.lastCtaAt = nowIso;
    record.tracking.lastViewedAt = nowIso;
  } else if (tab) {
    record.tracking.sections[tab] = (record.tracking.sections[tab] || 0) + 1;
    record.tracking.lastViewedAt = nowIso;
  }

  record.tracking.events.push({ event: eventType, tab: tab || undefined, at: nowIso });
  if (record.tracking.events.length > 50) {
    record.tracking.events = record.tracking.events.slice(-50);
  }

  const lastOpenAlertMs = record.tracking.lastAlertSentAt ? new Date(record.tracking.lastAlertSentAt).getTime() : 0;
  const lastCtaAlertMs = record.tracking.lastCtaAlertSentAt ? new Date(record.tracking.lastCtaAlertSentAt).getTime() : 0;
  const shouldAlert =
    (eventType === 'cta_confirm' && (nowMs - lastCtaAlertMs > CTA_ALERT_COOLDOWN_MS)) ||
    (eventType === 'open' && (nowMs - lastOpenAlertMs > ALERT_COOLDOWN_MS));

  if (shouldAlert) {
    try {
      const sent = await sendVendorOpenAlert({ slug: cleanSlug, record, eventType, tab });
      if (sent && eventType === 'open') record.tracking.lastAlertSentAt = nowIso;
      if (sent && eventType === 'cta_confirm') record.tracking.lastCtaAlertSentAt = nowIso;
    } catch (err) {
      console.error('Vendor alert email failed:', err.message);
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
    ctaClicks: record.tracking.ctaClicks || 0,
    lastCtaAt: record.tracking.lastCtaAt || null,
    lastViewedAt: record.tracking.lastViewedAt,
    sections: record.tracking.sections,
    events: record.tracking.events.slice(-20)
  });
});

app.post('/api/pilot-request', async (req, res) => {
  const { name, agency, postcode, email } = req.body || {};
  if (!name || !agency || !postcode || !email) {
    return res.status(400).json({ error: 'Please complete Name, Agency, Branch Postcode, and Email.' });
  }
  const cleanEmail = sanitiseEmail(email);
  if (!cleanEmail) {
    return res.status(400).json({ error: 'Please enter a valid work email address.' });
  }

  const entry = {
    id: `HH-REQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    name: String(name).trim().slice(0, 120),
    agency: String(agency).trim().slice(0, 120),
    branchPostcode: formatPostcode(normalisePostcode(String(postcode))),
    email: cleanEmail.toLowerCase(),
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
  const reserved = record.reserved || 0;
  if (record.used + reserved >= record.limit) {
    return res.status(429).json({ error: 'This partner code has reached its pilot report allowance.' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(token, {
    code: rawCode,
    agency: record.agency,
    createdAt: Date.now(),
    expiresAt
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
  const token = extractBearerToken(req);
  if (token) sessions.delete(token);
  res.json({ ok: true });
});

app.post('/api/report/generate', reportRateLimit, requirePartnerAuth, async (req, res) => {
  const compact = normalisePostcode(req.body && req.body.postcode);
  const formatted = formatPostcode(compact);
  if (!UK_POSTCODE_REGEX.test(formatted)) {
    return res.status(400).json({ error: 'Please enter a valid UK postcode (e.g. NG18 5FH or SW3 4LY).' });
  }

  const { code, record } = req.partner;
  record.reserved = record.reserved || 0;
  if (record.used + record.reserved >= record.limit) {
    return res.status(429).json({ error: 'Pilot report allowance reached. Contact HomeHunt to expand your tier.' });
  }
  if (!reserveDailyCap()) {
    return res.status(429).json({ error: 'Global daily generation cap reached. Please try again tomorrow.' });
  }

  record.reserved += 1;

  try {
    const rawData = await fetchPostcodeData(formatted);
    const brief = await generateAreaBrief(rawData);
    const sec = rawData?.sections || {};
    const coords = rawData?.coordinates || sec.overview?.coordinates || {};
    const origin = {
      lat: coords.lat ?? rawData?.lat,
      lng: coords.lng ?? rawData?.lng ?? rawData?.lon
    };
    const schoolsRaw = rawData?.schools || sec.schools || rawData?.schools_within_2km || [];
    const transportRaw = rawData?.transport || sec.transport || rawData?.public_transport_within_2km || [];

    const [flood, epc, schools, transport] = await Promise.all([
      fetchFloodAlerts(origin.lat, origin.lng),
      fetchEpcSummary(formatted),
      fetchOsrmDriveTimes(origin, schoolsRaw),
      fetchOsrmDriveTimes(origin, transportRaw)
    ]);

    record.reserved = Math.max(0, record.reserved - 1);
    record.used += 1;
    commitDailyCap();
    savePartnerUsage(partnerCodes);

    const location = rawData?.location || rawData?.postcodeData || {};
    const remainingReports = Math.max(0, record.limit - record.used);

    const town = location.district || location.admin_district || location.parish || rawData?.town || '';
    const county = location.county || location.admin_county || location.region || rawData?.county || '';
    const ward = location.ward || location.admin_ward || rawData?.ward || '';

    return res.json({
      ok: true,
      code,
      agency: record.agency,
      postcode: formatted,
      town,
      county,
      ward,
      region: location.region || '',
      parish: location.parish || '',
      crime: rawData?.crime_latest_month || null,
      schools,
      transport,
      checks: { flood, epc },
      brief,
      rawData: { ...rawData, schools, transport },
      isSample: false,
      remainingReports
    });
  } catch (err) {
    record.reserved = Math.max(0, record.reserved - 1);
    releaseDailyCap();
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

let cachedIndexHtml = { mtimeMs: 0, content: '' };
function getIndexHtml() {
  const stat = fs.statSync(INDEX_HTML_PATH);
  if (stat.mtimeMs !== cachedIndexHtml.mtimeMs || !cachedIndexHtml.content) {
    cachedIndexHtml = {
      mtimeMs: stat.mtimeMs,
      content: fs.readFileSync(INDEX_HTML_PATH, 'utf8')
    };
  }
  return cachedIndexHtml.content;
}

// Serve index.html with dynamic Open Graph / WhatsApp preview tags for ?p=<slug>
app.get('/{*splat}', (req, res) => {
  const rawSlug = typeof req.query?.p === 'string' ? sanitiseSlug(req.query.p) : '';
  if (!rawSlug || !SLUG_REGEX.test(rawSlug)) {
    return res.sendFile(INDEX_HTML_PATH);
  }

  try {
    const store = loadSlugStore();
    const record = store[rawSlug];
    if (!record) return res.sendFile(INDEX_HTML_PATH);

    const packLabel = record.mode === 'postval' ? 'Post-Valuation Follow-Up' : 'Pre-Valuation Neighbourhood Brief';
    const agencyLabel = record.agency || 'HomeHunt Partner';
    const postcodeLabel = record.postcode || '';
    const ogTitle = `${packLabel}${postcodeLabel ? ` • ${postcodeLabel}` : ''} | ${agencyLabel}`;
    const ogDesc = record.mode === 'postval' && record.guidePrice
      ? `Prepared by ${agencyLabel}. Recommended guide price: ${record.guidePrice}. View local comparables, schools, transport and flood/EPC checks.`
      : `Bespoke neighbourhood briefing prepared by ${agencyLabel} with local schools, drive times, sold comparables and live flood/EPC checks.`;

    let html = getIndexHtml();
    html = html
      .replace(/<meta property="og:title" content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${escapeAttr(ogTitle)}" />`)
      .replace(/<meta property="og:description" content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${escapeAttr(ogDesc)}" />`)
      .replace(/<meta name="twitter:title" content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${escapeAttr(ogTitle)}" />`)
      .replace(/<meta name="twitter:description" content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${escapeAttr(ogDesc)}" />`);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(html);
  } catch (err) {
    console.warn('OG tag injection skipped:', err.message);
    return res.sendFile(INDEX_HTML_PATH);
  }
});

app.listen(PORT, () => {
  console.log(`HomeHunt server running at http://localhost:${PORT}`);
});