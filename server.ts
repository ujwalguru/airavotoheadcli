/**
 * Super Admin Panel - Express Backend Server
 * 
 * Endpoints:
 * 1. POST /api/admin/login        - Authenticates admin with env credentials, issues JWT & cookie
 * 2. POST /api/admin/logout       - Clears authentication cookie
 * 3. GET  /api/admin/me           - Returns current admin authentication status
 * 4. GET  /api/admin/cafes        - Protected: Returns all cafes with API keys and statuses
 * 5. POST /api/admin/cafes        - Protected: Creates new cafe, generates 32-char API key, saves to DB
 * 6. POST /api/admin/cafes/:id/suspend  - Protected: Sets cafe status to "suspended"
 * 7. POST /api/admin/cafes/:id/activate - Protected: Sets cafe status to "active"
 * 8. GET  /api/pos/verify         - PUBLIC: Called by POS app with cafe_id and api_key to verify validity
 */

import express, { Request, Response, NextFunction } from 'express';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import path from 'path';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { createServer as createViteServer } from 'vite';
import {
  initDatabase, saveCafeWebsiteOverrides,
  getAllCafes,
  getCafeById,
  createCafe,
  updateCafeStatus, deleteCafe,
  hashCafeTemporaryPassword, issueCafeTemporaryPasswordReset, verifyCafeTemporaryPasswordReset, revokeCafeTemporaryPasswordReset, getCafeTemporaryPasswordResetStatuses, getCafeTemporaryPasswordResetStatus,
  findCafeByIdAndApiKey, findCafeByApiKey, findCafeBySlug, syncCafeHeartbeat, getLiveStatus, getStorageUsage, getDatabasePoolMetrics, saveCafeGalleryImage, getCafeGalleryImage, refreshCafeGalleryImage, removeDuplicateCafeSlug, getCafePage,
} from './db.js';
import { validatePublicMembershipPlans, type PublicMembershipPlan } from './membership-plans.js';
import { registerGoogleDriveOAuthBroker } from './google-drive-oauth-broker.ts/google-drive-oauth-broker.ts';

dotenv.config();

const app = express();
const PORT = 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);

// Never use predictable production credentials or JWT secrets.
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_OTP = process.env.ADMIN_OTP?.trim() || '';
const JWT_SECRET = process.env.JWT_SECRET || randomBytes(32).toString('hex');
const HEARTBEAT_SECRET = process.env.HEARTBEAT_SECRET?.trim() || '';
const THEGAMESDB_API_KEY = process.env.THEGAMESDB_API_KEY?.trim() || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID?.trim() || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || 'https://airavotoheadcli.onrender.com').replace(/\/$/, '');
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://cafeggaminng-airavoto-pos.vercel.app').replace(/\/$/, '');
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI?.trim() || `${PUBLIC_API_URL}/api/auth/google/callback`;

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (IS_PRODUCTION) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

type RateLimitBucket = { count: number; resetAt: number };
const rateLimitBuckets = new Map<string, RateLimitBucket>();
function rateLimit(name: string, maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = `${name}:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    const current = rateLimitBuckets.get(key);
    const bucket = !current || current.resetAt <= now
      ? { count: 0, resetAt: now + windowMs }
      : current;
    bucket.count += 1;
    rateLimitBuckets.set(key, bucket);
    if (rateLimitBuckets.size > 5000) {
      for (const [bucketKey, value] of rateLimitBuckets) {
        if (value.resetAt <= now) rateLimitBuckets.delete(bucketKey);
      }
    }
    res.setHeader('RateLimit-Limit', maxRequests);
    res.setHeader('RateLimit-Remaining', Math.max(0, maxRequests - bucket.count));
    res.setHeader('RateLimit-Reset', Math.ceil(bucket.resetAt / 1000));
    if (bucket.count > maxRequests) {
      res.status(429).json({ error: 'Too Many Requests', message: 'Please try again later.' });
      return;
    }
    next();
  };
}

function secretsMatch(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length && timingSafeEqual(providedBuffer, expectedBuffer);
}

function requireHeartbeatSecret(req: Request, res: Response, next: NextFunction): void {
  if (!HEARTBEAT_SECRET) {
    next();
    return;
  }
  const provided = req.headers['x-heartbeat-secret'];
  if (!secretsMatch(provided, HEARTBEAT_SECRET)) {
    res.status(401).json({ success: false, message: 'Heartbeat authentication required.' });
    return;
  }
  next();
}


registerGoogleDriveOAuthBroker(app);

// ==========================================
// CORS Middleware (Airavoto POS / Tauri Support)
// ==========================================
const ALLOWED_ORIGINS = [
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
  'http://localhost:1420',
  'http://localhost:5173',
  'http://localhost:3000',
  'https://cafeggaminng-airavoto-pos.vercel.app',
  ...(process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
];

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;

  // For development, allow requests with no Origin header
  if (!origin) {
    return next();
  }

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Api-Key,X-Heartbeat-Secret,X-Cafe-Slug');
  res.setHeader('Vary', 'Origin');

  // Handle preflight OPTIONS requests early before any auth middleware
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
});

// --- System Logger (In-Memory) ---
export interface SystemLog {
  id: number;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  details: string;
}
const systemLogs: SystemLog[] = [];
let nextLogId = 1;
function addLog(level: 'info' | 'warn' | 'error', event: string, details: string) {
  systemLogs.unshift({
    id: nextLogId++,
    timestamp: new Date().toISOString(),
    level,
    event,
    details
  });
  if (systemLogs.length > 200) systemLogs.pop();
}

// Record startup
addLog('info', 'System Startup', 'Super Admin Server initialized');
// ---------------------------------

// Middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

/**
 * Authentication Middleware
 * Protects admin API routes by verifying JWT token from cookie or Authorization header
 */
function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  // Check cookie first, then Bearer token header
  const token = req.cookies.admin_token || req.headers.authorization?.replace(/^Bearer\s+/i, '');

  if (!token) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required. Please log in.',
    });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { username: string; role: string };
    if (decoded && decoded.role === 'super_admin') {
      (req as any).adminUser = decoded;
      next();
    } else {
      res.status(403).json({ error: 'Forbidden', message: 'Invalid admin credentials' });
    }
  } catch (err) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Session expired or invalid token. Please log in again.',
    });
  }
}

function actionChallengeMatches(body: any): boolean {
  return secretsMatch(body?.username, ADMIN_USERNAME)
    && secretsMatch(body?.password, ADMIN_PASSWORD)
    && secretsMatch(String(body?.otp || ''), ADMIN_OTP);
}

function googleConfigured() {
  return Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REDIRECT_URI && FRONTEND_URL);
}

function safeFrontendRedirect(value: unknown) {
  const fallback = `${FRONTEND_URL}/signup`;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const candidate = new URL(value, FRONTEND_URL);
    const allowed = new URL(FRONTEND_URL);
    return candidate.origin === allowed.origin ? candidate.toString() : fallback;
  } catch {
    return fallback;
  }
}

// ==========================================
// 1. ADMIN AUTHENTICATION ROUTES
// ==========================================

/**
 * POST /api/admin/login
 * Verifies username and password against environment variables and issues JWT token
 */
app.post('/api/admin/login', rateLimit('admin-login', 10, 15 * 60 * 1000), (req: Request, res: Response): void => {
  const { username, password, otp } = req.body;

  if (!username || !password || !otp) {
    res.status(400).json({ error: 'Bad Request', message: 'Username, password, and six-digit OTP are required' });
    return;
  }

  // Refuse authentication when production credentials were not configured.
  if (!ADMIN_USERNAME || !ADMIN_PASSWORD || !ADMIN_OTP) {
    res.status(503).json({ error: 'Service Unavailable', message: 'Admin authentication and OTP are not configured.' });
    return;
  }

  // Compare with environment variables
  if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD && secretsMatch(String(otp), ADMIN_OTP)) {
    const token = jwt.sign(
      { username: ADMIN_USERNAME, role: 'super_admin' },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    // Set HTTP-only session cookie
    res.cookie('admin_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    });

    res.json({
      success: true,
      message: 'Login successful',
      user: {
        username: ADMIN_USERNAME,
        role: 'super_admin',
      },
    });
    addLog('info', 'Admin Login', `Admin user '${ADMIN_USERNAME}' authenticated successfully via web panel.`);
  } else {
    addLog('warn', 'Failed Admin Login', `Invalid login attempt for username '${username}'.`);
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Invalid admin username, password, or OTP',
    });
  }
});

/**
 * POST /api/admin/logout
 * Clears the session cookie
 */
app.post('/api/admin/logout', (_req: Request, res: Response): void => {
  res.clearCookie('admin_token');
  res.json({ success: true, message: 'Logged out successfully' });
});

/**
 * GET /api/admin/me
 * Checks if current admin session is valid
 */
app.get('/api/admin/me', (req: Request, res: Response): void => {
  const token = req.cookies.admin_token || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) {
    res.json({ authenticated: false });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { username: string; role: string };
    res.json({
      authenticated: true,
      user: {
        username: decoded.username,
        role: decoded.role,
      },
    });
  } catch {
    res.json({ authenticated: false });
  }
});

// ==========================================
// 1.5 GOOGLE SIGN-IN
// ==========================================
app.get('/api/auth/google', rateLimit('google-start', 20, 15 * 60 * 1000), (req: Request, res: Response): void => {
  if (!googleConfigured()) {
    res.status(503).json({ success: false, message: 'Google authentication is not configured on the server.' });
    return;
  }
  const state = randomBytes(24).toString('hex');
  res.cookie('google_oauth_state', state, { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'lax', maxAge: 10 * 60 * 1000 });
  res.cookie('google_oauth_return_to', safeFrontendRedirect(req.query.returnTo), { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'lax', maxAge: 10 * 60 * 1000 });
  const params = new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: GOOGLE_REDIRECT_URI, response_type: 'code', scope: 'openid email profile', state, access_type: 'online', prompt: 'select_account' });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get('/api/auth/google/callback', rateLimit('google-callback', 20, 15 * 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  const returnTo = safeFrontendRedirect(req.cookies.google_oauth_return_to);
  const state = String(req.query.state || '');
  const expectedState = String(req.cookies.google_oauth_state || '');
  res.clearCookie('google_oauth_state');
  res.clearCookie('google_oauth_return_to');
  if (!googleConfigured() || !state || !expectedState || state !== expectedState) {
    res.redirect(`${returnTo}?google_error=${encodeURIComponent('Google sign-in expired. Please try again.')}`);
    return;
  }
  if (req.query.error) {
    res.redirect(`${returnTo}?google_error=${encodeURIComponent(String(req.query.error_description || 'Google sign-in was cancelled.'))}`);
    return;
  }
  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code: String(req.query.code || ''), client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: GOOGLE_REDIRECT_URI, grant_type: 'authorization_code' }) });
    const tokenPayload = await tokenResponse.json() as { access_token?: string; error_description?: string };
    if (!tokenResponse.ok || !tokenPayload.access_token) throw new Error(tokenPayload.error_description || 'Google token exchange failed.');
    const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${tokenPayload.access_token}` } });
    const profile = await profileResponse.json() as { sub?: string; name?: string; email?: string; picture?: string; email_verified?: boolean };
    if (!profileResponse.ok || !profile.sub || !profile.email || profile.email_verified === false) throw new Error('Google did not return a verified email address.');
    const sessionToken = jwt.sign({ sub: profile.sub, email: profile.email, name: profile.name || profile.email.split('@')[0], picture: profile.picture || '', role: 'user', provider: 'google' }, JWT_SECRET, { expiresIn: '30d' });
    res.cookie('user_token', sessionToken, { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });
    res.redirect(`${returnTo}?google=success`);
  } catch (error: any) {
    res.redirect(`${returnTo}?google_error=${encodeURIComponent(error?.message || 'Google sign-in failed.')}`);
  }
});

app.get('/api/auth/me', (req: Request, res: Response): void => {
  const token = req.cookies.user_token;
  if (!token) { res.json({ authenticated: false }); return; }
  try {
    const user = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    res.json({ authenticated: true, user: { id: user.sub, email: user.email, name: user.name, picture: user.picture, provider: user.provider } });
  } catch { res.json({ authenticated: false }); }
});

app.post('/api/auth/logout', (_req: Request, res: Response): void => {
  res.clearCookie('user_token');
  res.json({ success: true });
});

// ==========================================
// 1.5 ADMIN DASHBOARD EXTRAS
// ==========================================

app.get('/api/admin/logs', requireAdminAuth, (_req: Request, res: Response): void => {
  res.json({ success: true, logs: systemLogs });
});

app.get('/api/admin/health', requireAdminAuth, async (_req: Request, res: Response): Promise<void> => {
  const memory = process.memoryUsage();
  res.json({
    success: true,
    health: {
      uptime: process.uptime(),
      memory: {
        rss: Math.round(memory.rss / 1024 / 1024) + ' MB',
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024) + ' MB',
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024) + ' MB'
      },
      database: 'PostgreSQL / Local SQLite connected',
      version: '1.0.0',
      nodeVersion: process.version,
      timestamp: new Date().toISOString()
    }
  });
});
app.get('/api/admin/database-pool', requireAdminAuth, (_req: Request, res: Response): void => {
  res.json({ success: true, pool: getDatabasePoolMetrics(), checkedAt: new Date().toISOString() });
});
app.get('/api/admin/storage', requireAdminAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json({ success: true, storage: await getStorageUsage() });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error?.message || 'Unable to read storage usage.' });
  }
});
app.get('/api/admin/live-status', requireAdminAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    const liveStatus = await getLiveStatus();
    const adminLiveStatus = liveStatus.map((cafe: any) => {
      const cafeDetails = cafe.cafe_details && typeof cafe.cafe_details === 'object' ? cafe.cafe_details : {};
      const membershipPlans = cafeDetails.membershipPlans ?? cafe.public_metadata?.membershipPlans ?? cafe.membershipPlans;
      return {
        ...cafe,
        cafe_details: {
          ...cafeDetails,
          membershipPlans: Array.isArray(membershipPlans) ? membershipPlans : [],
        },
        devices: cafe.is_online ? mergeLiveCustomerData(cafe.cafe_slug, cafe.devices) : cafe.devices,
      };
    });
    res.json({ success: true, liveStatus: adminLiveStatus });
  } catch (err) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.put('/api/admin/cafes/:id/website-profile', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ success: false, message: 'Invalid café ID.' }); return; }
    const listing = (await getLiveStatus()).find((item: any) => Number(item.cafe_id) === id);
    if (!listing?.cafe_slug) { res.status(404).json({ success: false, message: 'Café not found.' }); return; }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const source = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
    const current = listing.cafe_details || {};
    const textFields = ['about', 'description', 'tagline', 'image', 'address', 'city', 'state', 'phone', 'maps', 'hours'];
    const metadata: Record<string, unknown> = {};
    for (const key of textFields) {
      if (source[key] === undefined) continue;
      if (typeof source[key] !== 'string' || source[key].length > 10_000) { res.status(400).json({ success: false, message: `Invalid ${key} value.` }); return; }
      metadata[key] = source[key].trim();
    }
    if (source.websiteEnabled !== undefined) {
      if (typeof source.websiteEnabled !== 'boolean') { res.status(400).json({ success: false, message: 'websiteEnabled must be a boolean.' }); return; }
      metadata.websiteEnabled = source.websiteEnabled;
    }
    if (source.websiteVisibility !== undefined) {
      if (!source.websiteVisibility || typeof source.websiteVisibility !== 'object' || Array.isArray(source.websiteVisibility)) { res.status(400).json({ success: false, message: 'websiteVisibility must be an object of boolean section controls.' }); return; }
      const allowedSections = ['about', 'gallery', 'amenities', 'games', 'food', 'pricing', 'happyHours', 'hours', 'membership', 'location', 'contact'];
      const visibility: Record<string, boolean> = { ...(current.websiteVisibility || {}) };
      for (const key of allowedSections) if (source.websiteVisibility[key] !== undefined) {
        if (typeof source.websiteVisibility[key] !== 'boolean') { res.status(400).json({ success: false, message: `websiteVisibility.${key} must be a boolean.` }); return; }
        visibility[key] = source.websiteVisibility[key];
      }
      metadata.websiteVisibility = visibility;
    }
    for (const [key, maxItems] of [['gallery', 30], ['amenities', 100], ['games', 300], ['foodItems', 300]] as const) {
      if (source[key] === undefined) continue;
      if (!Array.isArray(source[key]) || source[key].length > maxItems) { res.status(400).json({ success: false, message: `${key} must be an array with at most ${maxItems} entries.` }); return; }
      metadata[key] = source[key];
    }
    const isSafeWebUrl = (value: unknown) => {
      if (typeof value !== 'string' || !value.trim()) return true;
      try { return ['http:', 'https:'].includes(new URL(value.trim()).protocol); } catch { return false; }
    };
    if (!isSafeWebUrl(metadata.image) || !isSafeWebUrl(metadata.maps)) { res.status(400).json({ success: false, message: 'Image and map links must use valid http:// or https:// URLs.' }); return; }
    if (Array.isArray(metadata.gallery) && !metadata.gallery.every((image: any) => isSafeWebUrl(typeof image === 'string' ? image : image?.imageUrl ?? image?.image_url ?? image?.url))) {
      res.status(400).json({ success: false, message: 'Gallery links must use valid http:// or https:// URLs.' }); return;
    }
    if (source.membershipPlans !== undefined) {
      const validatedPlans = validatePublicMembershipPlans(source.membershipPlans);
      if (validatedPlans.valid === false) { res.status(400).json({ success: false, message: validatedPlans.message }); return; }
      metadata.membershipPlans = validatedPlans.plans;
    }
    const configSource = body.configurations && typeof body.configurations === 'object' ? body.configurations : {};
    const configurations: Record<string, unknown> = { ...(listing.configurations || {}) };
    for (const [key, maxItems] of [['pricing', 300], ['happyHours', 100], ['happyHoursPricing', 300], ['foodItems', 300]] as const) {
      if (configSource[key] === undefined) continue;
      if (!Array.isArray(configSource[key]) || configSource[key].length > maxItems) { res.status(400).json({ success: false, message: `${key} must be an array with at most ${maxItems} entries.` }); return; }
      configurations[key] = configSource[key];
    }
    const overrides = { metadata, configurations };
    const saved = await saveCafeWebsiteOverrides(String(listing.cafe_slug), overrides);
    if (!saved) { res.status(404).json({ success: false, message: 'Café was not found while saving the website profile.' }); return; }
    publicDirectoryCache = null;
    addLog('info', 'Website Profile Updated', `Website profile and section visibility for café #${id} updated from Live Monitor.`);
    res.json({ success: true, message: 'Website profile saved.', website_overrides: overrides });
  } catch (error) {
    console.error('Failed to save café website profile:', error);
    res.status(500).json({ success: false, message: 'Failed to save website profile.' });
  }
});

// ==========================================
// 2. ADMIN PROTECTED CAFE MANAGEMENT ROUTES
// ==========================================

/**
 * GET /api/admin/cafes
 * Returns all cafes with their status, creation timestamp, and API keys
 */
app.get('/api/admin/cafes', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page || 1);
    const pageSize = Number(req.query.pageSize || 50);
    const result = await getCafePage({
      page,
      pageSize,
      search: String(req.query.search || ''),
      status: String(req.query.status || ''),
    });
    const safePageSize = Math.min(100, Math.max(1, Math.floor(pageSize || 50)));

    res.json({
      success: true,
      counts: { total: result.total, active: result.active, suspended: result.suspended },
      cafes: result.cafes,
      pagination: {
        page: Math.max(1, Math.floor(page || 1)),
        pageSize: safePageSize,
        totalPages: Math.max(1, Math.ceil(result.total / safePageSize)),
      },
    });
  } catch (err) {
    console.error('Error fetching cafes:', err);
    res.status(500).json({ error: 'Internal Server Error', message: 'Failed to retrieve cafes' });
  }
});

/**
 * POST /api/admin/cafes
 * Creates a new cafe, auto-generates a unique 32-character API key, and saves to database
 */
app.post('/api/admin/cafes', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { cafe_name, owner_name, email } = req.body;

    if (!cafe_name || !owner_name || !email) {
      res.status(400).json({
        error: 'Bad Request',
        message: 'Cafe Name, Owner Name, and Email are required fields',
      });
      return;
    }

    const newCafe = await createCafe({
      cafe_name: String(cafe_name),
      owner_name: String(owner_name),
      email: String(email),
    });

    addLog('info', 'Cafe Created', `New cafe #${newCafe.id} ('${newCafe.cafe_name}') registered by admin.`);

    res.status(201).json({
      success: true,
      message: 'Cafe created successfully with auto-generated API key',
      cafe: newCafe,
    });
  } catch (err) {
    console.error('Error creating cafe:', err);
    res.status(500).json({ error: 'Internal Server Error', message: 'Failed to create cafe' });
  }
});

/**
 * POST /api/admin/cafes/:id/suspend
 * Sets cafe status to "suspended"
 */
app.post('/api/admin/cafes/:id/suspend', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!actionChallengeMatches(req.body)) {
      res.status(401).json({ error: 'Unauthorized', message: 'Username, password, and valid six-digit OTP are required.' });
      return;
    }
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ error: 'Bad Request', message: 'Invalid Cafe ID' });
      return;
    }

    const updated = await updateCafeStatus(id, 'suspended');
    if (!updated) {
      res.status(404).json({ error: 'Not Found', message: `Cafe with ID ${id} not found` });
      return;
    }

    await revokeCafeTemporaryPasswordReset(id);
    addLog('warn', 'Cafe Suspended', `Cafe #${id} ('${updated.cafe_name}') license suspended by admin.`);

    res.json({
      success: true,
      message: `Cafe #${id} (${updated.cafe_name}) has been suspended`,
      cafe: updated,
    });
  } catch (err) {
    console.error('Error suspending cafe:', err);
    res.status(500).json({ error: 'Internal Server Error', message: 'Failed to suspend cafe' });
  }
});

/**
 * DELETE /api/admin/cafes/:id
 * Permanently removes a cafe and its stored live-monitor snapshots.
 */
app.delete('/api/admin/cafes/:id', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!actionChallengeMatches(req.body)) {
      res.status(401).json({ error: 'Unauthorized', message: 'Username, password, and valid six-digit OTP are required.' });
      return;
    }
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ error: 'Bad Request', message: 'Invalid Cafe ID' });
      return;
    }
    const deleted = await deleteCafe(id);
    if (!deleted) {
      res.status(404).json({ error: 'Not Found', message: `Cafe with ID ${id} not found` });
      return;
    }
    await revokeCafeTemporaryPasswordReset(id);
    addLog('warn', 'Cafe Deleted', `Cafe #${id} ('${deleted.cafe_name}') permanently deleted by admin.`);
    res.json({ success: true, message: `Cafe #${id} (${deleted.cafe_name}) has been permanently deleted` });
  } catch (err) {
    console.error('Error deleting cafe:', err);
    res.status(500).json({ error: 'Internal Server Error', message: 'Failed to delete cafe' });
  }
});

/**
 * POST /api/admin/cafes/:id/activate
 * Sets cafe status to "active"
 */
app.post('/api/admin/cafes/:id/activate', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ error: 'Bad Request', message: 'Invalid Cafe ID' });
      return;
    }

    const updated = await updateCafeStatus(id, 'active');
    if (!updated) {
      res.status(404).json({ error: 'Not Found', message: `Cafe with ID ${id} not found` });
      return;
    }

    addLog('info', 'Cafe Activated', `Cafe #${id} ('${updated.cafe_name}') license activated by admin.`);

    res.json({
      success: true,
      message: `Cafe #${id} (${updated.cafe_name}) has been activated`,
      cafe: updated,
    });
  } catch (err) {
    console.error('Error activating cafe:', err);
    res.status(500).json({ error: 'Internal Server Error', message: 'Failed to activate cafe' });
  }
});

/**
 * GET /api/admin/cafes/password-reset-status
 * Returns the enabled state and current recovery OTP for each cafe.
 */
app.get('/api/admin/cafes/password-reset-status', requireAdminAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json({ success: true, statuses: await getCafeTemporaryPasswordResetStatuses() });
  } catch (err) {
    console.error('Error fetching temporary POS login status:', err);
    res.status(500).json({ success: false, message: 'Failed to retrieve temporary POS login status.' });
  }
});

/**
 * POST /api/admin/cafes/:id/password-reset
 * Enables or disables a cafe-scoped admin/admin123 recovery login until manually disabled.
 */
app.post('/api/admin/cafes/:id/password-reset', requireAdminAuth, rateLimit('admin-cafe-password-reset', 10, 15 * 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    if (!actionChallengeMatches(req.body)) {
      res.status(401).json({ success: false, message: 'Username, password, and valid six-digit OTP are required.' });
      return;
    }
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ success: false, message: 'Invalid Cafe ID.' });
      return;
    }
    const cafe = await getCafeById(id);
    if (!cafe) {
      res.status(404).json({ success: false, message: 'Cafe not found.' });
      return;
    }

    if (req.body?.enabled === false) {
      await revokeCafeTemporaryPasswordReset(id);
      addLog('warn', 'POS Recovery Login Disabled', `Temporary POS recovery login was disabled for cafe #${id}.`);
      res.json({ success: true, enabled: false, message: 'Temporary POS recovery login disabled.' });
      return;
    }

    if (cafe.status !== 'active') {
      res.status(409).json({ success: false, message: 'Activate this cafe before enabling the temporary POS login.' });
      return;
    }

    const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const passwordHash = await hashCafeTemporaryPassword('admin123');
    await issueCafeTemporaryPasswordReset(id, passwordHash, otp);
    addLog('warn', 'POS Recovery Login Enabled', `Temporary admin recovery login was enabled for cafe #${id}; it remains enabled until manually disabled.`);
    res.json({ success: true, enabled: true, username: 'admin', otp });
  } catch (err) {
    console.error('Error enabling cafe temporary POS login:', err);
    res.status(500).json({ success: false, message: 'Failed to enable the temporary POS login.' });
  }
});

// ==========================================
// 3. PUBLIC POS REGISTRATION & VERIFICATION
// ==========================================

/**
 * POST /api/pos/register
 * PUBLIC endpoint (no login required)
 * 
 * Called by desktop/tablet POS software if it does not have credentials.
 * Automatically provisions a new cafe in the system and returns credentials.
 */
app.post('/api/pos/register', async (req: Request, res: Response): Promise<void> => {
  try {
    const { machine_id, cafe_name } = req.body;
    
    const detectedName = cafe_name || `Detected POS (${machine_id || 'Unknown Device'})`;
    
    // Auto-create the cafe
    const newCafe = await createCafe({
      cafe_name: detectedName,
      owner_name: 'Auto Registered',
      email: 'auto@detected.pos',
    });

    addLog('info', 'POS Auto-Registered', `New POS client auto-registered as Cafe #${newCafe.id} ('${detectedName}')`);

    res.status(201).json({
      success: true,
      message: 'POS successfully registered',
      id: newCafe.id,
      api_key: newCafe.api_key,
    });
  } catch (err) {
    console.error('Error auto-registering POS:', err);
    res.status(500).json({ error: 'Internal Server Error', message: 'Failed to auto-register POS' });
  }
});

/**
 * POST /api/pos/auth/temporary-password-status
 * Returns the active recovery OTP so the POS login and Render admin panel can show the same code.
 */
app.post('/api/pos/auth/temporary-password-status', rateLimit('pos-temporary-password-status', 30, 15 * 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    const apiKey = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : '';
    const cafeSlug = typeof req.body?.cafe_slug === 'string' ? req.body.cafe_slug.trim() : '';
    const cafe = cafeSlug ? await findCafeBySlug(cafeSlug) : (apiKey ? await findCafeByApiKey(apiKey) : null);
    if (!cafe || cafe.status !== 'active') {
      res.status(404).json({ success: false, enabled: false, otp: '', message: 'Recovery login is not enabled for this cafe.' });
      return;
    }
    const status = await getCafeTemporaryPasswordResetStatus(cafe.id);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, enabled: status.enabled, otp: status.enabled ? status.otp : '' });
  } catch (err) {
    console.error('Error checking POS recovery status:', err);
    res.status(500).json({ success: false, enabled: false, otp: '', message: 'Could not check the cafe recovery status.' });
  }
});

/**
 * POST /api/pos/auth/temporary-password
 * Validates cafe-scoped admin/admin123 recovery credentials while the admin toggle is enabled.
 */
app.post('/api/pos/auth/temporary-password', rateLimit('pos-temporary-password', 8, 15 * 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    const apiKey = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : '';
    const cafeSlug = typeof req.body?.cafe_slug === 'string' ? req.body.cafe_slug.trim() : '';
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if ((!apiKey && !cafeSlug) || username !== 'admin' || !password || password.length > 128) {
      res.status(401).json({ success: false, message: 'Invalid temporary password or recovery login is disabled.' });
      return;
    }

    const cafe = cafeSlug ? await findCafeBySlug(cafeSlug) : await findCafeByApiKey(apiKey);
    if (!cafe || cafe.status !== 'active') {
      res.status(401).json({ success: false, message: 'Invalid temporary password or recovery login is disabled.' });
      return;
    }
    const accepted = await verifyCafeTemporaryPasswordReset(cafe.id, password);
    if (!accepted) {
      res.status(401).json({ success: false, message: 'Invalid temporary password or recovery login is disabled.' });
      return;
    }

    addLog('info', 'POS Recovery Login Used', `Temporary POS admin credentials were accepted for cafe #${cafe.id}.`);
    res.json({ success: true });
  } catch (err) {
    console.error('Error verifying POS temporary password:', err);
    res.status(500).json({ success: false, message: 'Temporary password verification is unavailable. Please try again.' });
  }
});

/**
 * GET /api/pos/verify
 * PUBLIC endpoint (no login required)
 * 
 * Called by desktop/tablet POS software on startup with parameters:
 * - cafe_id (via query parameter ?cafe_id=... or headers/body)
 * - api_key (via query parameter ?api_key=... or Authorization header)
 * 
 * Returns:
 * {
 *   valid: true | false,
 *   status: "active" | "suspended" | "not_found",
 *   message: string,
 *   cafe_name?: string
 * }
 */
app.get('/api/pos/verify', rateLimit('pos-verify', 30, 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    // Extract cafe_id and api_key from query params, headers, or body
    const rawCafeId = req.query.cafe_id || req.headers['x-cafe-id'] || req.body?.cafe_id;
    const apiKey = (req.query.api_key || req.headers['x-api-key'] || req.body?.api_key || req.headers.authorization?.replace(/^Bearer\s+/i, '')) as string;

    if (!rawCafeId || !apiKey) {
      res.status(400).json({
        valid: false,
        status: 'not_found',
        message: 'Missing required parameters: cafe_id and api_key must be provided',
      });
      return;
    }

    const cafeId = parseInt(String(rawCafeId), 10);
    if (isNaN(cafeId)) {
      res.status(400).json({
        valid: false,
        status: 'not_found',
        message: 'Invalid cafe_id parameter. Must be an integer ID.',
      });
      return;
    }

    // Lookup cafe with matching ID and API Key in database
    const cafe = await findCafeByIdAndApiKey(cafeId, apiKey.trim());

    if (!cafe) {
      addLog('warn', 'POS Verify Failed', `Invalid verification attempt for Cafe ID #${cafeId}. Key mismatch.`);
      res.json({
        valid: false,
        status: 'not_found',
        message: 'Authentication failed. Cafe ID and API Key combination does not exist.',
      });
      return;
    }

    if (cafe.status === 'suspended') {
      addLog('warn', 'POS Verify Suspended', `Blocked startup attempt for suspended Cafe ID #${cafe.id} ('${cafe.cafe_name}').`);
      res.json({
        valid: false,
        status: 'suspended',
        cafe_id: cafe.id,
        cafe_name: cafe.cafe_name,
        message: 'Access Suspended: This cafe software license has been suspended by the administrator. Contact support.',
      });
      return;
    }

    // Status is 'active'
    addLog('info', 'POS Verify Success', `Authorized startup for Cafe ID #${cafe.id} ('${cafe.cafe_name}').`);
    res.json({
      valid: true,
      status: 'active',
      cafe_id: cafe.id,
      cafe_name: cafe.cafe_name,
      owner_name: cafe.owner_name,
      message: 'License verified successfully. POS is authorized to run.',
    });
  } catch (err) {
    console.error('Error during POS verification:', err);
    res.status(500).json({
      valid: false,
      status: 'error',
      message: 'Internal server error while verifying POS license',
    });
  }
});

// Also support POST for /api/pos/verify for POS clients preferring POST payloads
app.post('/api/pos/verify', rateLimit('pos-verify', 30, 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  const rawCafeId = req.body?.cafe_id || req.query.cafe_id || req.headers['x-cafe-id'];
  const apiKey = (req.body?.api_key || req.query.api_key || req.headers['x-api-key']) as string;

  if (!rawCafeId || !apiKey) {
    res.status(400).json({
      valid: false,
      status: 'not_found',
      message: 'Missing required parameters: cafe_id and api_key must be provided',
    });
    return;
  }

  const cafeId = parseInt(String(rawCafeId), 10);
  if (isNaN(cafeId)) {
    res.status(400).json({
      valid: false,
      status: 'not_found',
      message: 'Invalid cafe_id parameter',
    });
    return;
  }

  const cafe = await findCafeByIdAndApiKey(cafeId, apiKey.trim());
  if (!cafe) {
    res.json({
      valid: false,
      status: 'not_found',
      message: 'Authentication failed. Cafe ID and API Key combination does not exist.',
    });
    return;
  }

  if (cafe.status === 'suspended') {
    res.json({
      valid: false,
      status: 'suspended',
      cafe_id: cafe.id,
      cafe_name: cafe.cafe_name,
      message: 'Access Suspended: This cafe software license has been suspended by the administrator.',
    });
    return;
  }

  res.json({
    valid: true,
    status: 'active',
    cafe_id: cafe.id,
    cafe_name: cafe.cafe_name,
    owner_name: cafe.owner_name,
    message: 'License verified successfully. POS is authorized to run.',
  });
});


// ==========================================
// 4. PUBLIC DIRECTORY ENDPOINTS (Heartbeat & Player-Facing)
// ==========================================

interface DirectoryListing {
  slug: string;
  data: any;
  lastUpdate: number;
}
const directoryData: Record<string, DirectoryListing> = {};
type LiveCustomerEntry = { category: string; seatName: string; customerName: string; whatsappNumber: string; startTime: string | null; endTime: string | null };
const liveCustomerData: Record<string, { updatedAt: number; entries: LiveCustomerEntry[] }> = {};
let publicDirectoryCache: { expiresAt: number; payload: any } | null = null;
const PUBLIC_DIRECTORY_CACHE_MS = 3_000;
const PRIVATE_FIELD_PATTERN = /(^|_)(api[_-]?key|password|secret|token|authorization|owner[_-]?email)($|_)/i;
function stripPrivateFields(value: unknown): any {
  if (Array.isArray(value)) return value.map(stripPrivateFields);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !PRIVATE_FIELD_PATTERN.test(key))
      .map(([key, child]) => [key, stripPrivateFields(child)]),
  );
}

function publicConfigurations(configurations: any) {
  const config = configurations || {};
  const pick = (item: any, keys: string[]) => Object.fromEntries(
    keys.filter((key) => item?.[key] !== undefined).map((key) => [key, item[key]]),
  );
  return {
    devices: Array.isArray(config.devices) ? config.devices.map((item: any) => pick(item, ['category', 'name', 'seat_name', 'count', 'status', 'start_time', 'end_time', 'enabled', 'specifications'])) : [],
    pricing: Array.isArray(config.pricing) ? config.pricing.map((item: any) => pick(item, ['category', 'duration', 'price', 'person_count', 'pricing_type', 'websiteVisible', 'website_visible'])) : [],
    happyHours: Array.isArray(config.happyHours) ? config.happyHours.map((item: any) => pick(item, ['category', 'start_time', 'end_time', 'enabled'])) : [],
    happyHoursPricing: Array.isArray(config.happyHoursPricing) ? config.happyHoursPricing.map((item: any) => pick(item, ['category', 'duration', 'price', 'person_count', 'websiteVisible', 'website_visible'])) : [],
    foodItems: Array.isArray(config.foodItems) ? stripPrivateFields(config.foodItems) : [],
  };
}
function isTodayAndLive(startTime: unknown, endTime: unknown) {
  const end = new Date(String(endTime || '')).getTime();
  const startDate = new Date(String(startTime || endTime || ''));
  return Number.isFinite(end) && end >= Date.now() && startDate.toDateString() === new Date().toDateString();
}
function seatIdentity(value: any) { return String(value?.seatName ?? value?.seat_name ?? value?.name ?? value?.label ?? value?.id ?? '').trim().toLowerCase(); }
function sanitizeAvailability(value: any[]) {
  return (Array.isArray(value) ? value : []).map((device: any) => ({
    ...device,
    seats: Array.isArray(device?.seats) ? device.seats.map((seat: any) => {
      const { customerName, customer_name, whatsappNumber, whatsapp_number, phone, phoneNumber, phone_number, ...safeSeat } = seat || {};
      return safeSeat;
    }) : device?.seats,
  }));
}
function collectLiveCustomerData(availability: any[]) {
  const entries: LiveCustomerEntry[] = [];
  for (const device of Array.isArray(availability) ? availability : []) for (const seat of Array.isArray(device?.seats) ? device.seats : []) {
    const customerName = String(seat?.customerName ?? seat?.customer_name ?? '').trim();
    const whatsappNumber = String(seat?.whatsappNumber ?? seat?.whatsapp_number ?? seat?.phone ?? '').trim();
    const startTime = seat?.startTime ?? seat?.start_time ?? null;
    const endTime = seat?.endTime ?? seat?.end_time ?? null;
    const isSyntheticMember = /^(member\s*\d+|pending\s*customer)$/i.test(customerName);
    if (customerName && !isSyntheticMember && whatsappNumber && isTodayAndLive(startTime, endTime)) entries.push({ category: String(device?.category ?? ''), seatName: seatIdentity(seat), customerName, whatsappNumber, startTime, endTime });
  }
  return entries;
}
function mergeLiveCustomerData(slug: string, devices: any[]) {
  const live = liveCustomerData[slug];
  if (!live || Date.now() - live.updatedAt > 3 * 60 * 1000) return devices;
  return (Array.isArray(devices) ? devices : []).map((device: any) => ({ ...device, seats: Array.isArray(device?.seats) ? device.seats.map((seat: any) => {
    const match = live.entries.find((entry) => entry.category.toLowerCase() === String(device?.category ?? '').toLowerCase() && entry.seatName === seatIdentity(seat));
    return match ? { ...seat, customerName: match.customerName, whatsappNumber: match.whatsappNumber, customerStartTime: match.startTime, customerEndTime: match.endTime } : seat;
  }) : device?.seats }));
}
function formatListing(listing: DirectoryListing) {
  const isStale = (Date.now() - listing.lastUpdate) > 3 * 60 * 1000; // 3 minutes threshold
  const formattedData = stripPrivateFields(listing.data);

  
  // Rule: a café which stopped reporting shows "unknown" instead of old numbers
  if (isStale) {
    for (const key of Object.keys(formattedData)) {
      if (typeof formattedData[key] === 'number' || String(formattedData[key]).match(/^[0-9]+$/)) {
        formattedData[key] = 'unknown';
      }
    }
    formattedData.status = 'offline';
  } else {
    formattedData.status = 'online';
  }
  
  return {
    slug: listing.slug,
    last_updated: listing.lastUpdate,
    is_stale: isStale,
    ...formattedData
  };
}

/** Stores one POS image in the Render database and returns a public Render URL. */
app.post('/api/directory/image-upload', rateLimit('image-upload', 20, 60 * 60 * 1000), requireHeartbeatSecret, express.json({ limit: '512kb' }), async (req: Request, res: Response): Promise<void> => {
  const uploadId = randomBytes(6).toString('hex');
  try {
    const dataUrl = String(req.body?.dataUrl || '');
    const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      console.error(`[gallery-upload:${uploadId}] invalid data URL`);
      res.status(400).json({ success: false, message: 'Invalid image data. Use a JPEG, PNG, or WebP image.' });
      return;
    }
    const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const imageBuffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
    if (imageBuffer.byteLength > 262144) {
      console.error(`[gallery-upload:${uploadId}] image too large: ${imageBuffer.byteLength} bytes`);
      res.status(413).json({ success: false, message: 'Image must be 256 KB or smaller.' });
      return;
    }
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    const slugHint = String(req.headers['x-cafe-slug'] || '').trim();
    console.log(`[gallery-upload:${uploadId}] received ${mimeType}, ${imageBuffer.byteLength} bytes, slug=${slugHint || '(none)'}, apiKey=${apiKey ? 'present' : 'missing'}`);
    const slug = await saveCafeGalleryImage(apiKey, slugHint, imageBuffer, mimeType);
    if (!slug || (!apiKey && !slugHint)) {
      console.error(`[gallery-upload:${uploadId}] identity failed: resolvedSlug=${slug || '(none)'}`);
      res.status(401).json({ success: false, message: 'A valid cafe API key is required for image upload.' });
      return;
    }
    const publicUrl = `${PUBLIC_API_URL}/api/directory/${encodeURIComponent(slug)}/gallery-image`;
    console.log(`[gallery-upload:${uploadId}] success: slug=${slug}, url=${publicUrl}`);
    res.status(200).json({ success: true, url: publicUrl, storage: 'temporary-memory' });
  } catch (error: any) {
    console.error(`[gallery-upload:${uploadId}] 500:`, error?.stack || error?.message || error);
    res.status(500).json({ success: false, message: error?.message || 'Image upload failed.' });
  }
});

app.get('/api/directory/:slug/gallery-image', rateLimit('gallery-image', 120, 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    const image = await getCafeGalleryImage(String(req.params.slug || '').trim().toLowerCase());
    if (!image) { res.status(404).end(); return; }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.type(image.mimeType).send(image.data);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error?.message || 'Gallery image unavailable.' });
  }
});

/**
 * POST /api/directory/heartbeat
 * Public POS heartbeat endpoint. Uses validation, rate limiting, and payload restrictions instead of API keys.
 * Receives seat counts from the desktop app (POS)
 */
app.post('/api/directory/heartbeat', rateLimit('heartbeat', 600, 60 * 1000), requireHeartbeatSecret, express.json({ limit: '100kb' }), async (req: Request, res: Response): Promise<void> => {
  try {
    const payload = req.body;
    
    // Require a non-empty café ID or slug
    const slug = payload?.slug || payload?.cafe?.id || payload?.listing_name;
    if (!slug || typeof slug !== 'string' || slug.trim() === '') {
      res.status(400).json({ success: false, message: 'Missing or invalid cafe ID/slug' });
      return;
    }
    
    // Require a café name
    const cafeName = payload?.cafe?.name || payload?.cafe_name;
    if (!cafeName || typeof cafeName !== 'string' || cafeName.trim() === '') {
      res.status(400).json({ success: false, message: 'Missing or invalid cafe name' });
      return;
    }

    // Validate availability values as non-negative numbers
    if (payload.availability && Array.isArray(payload.availability)) {
      for (const item of payload.availability) {
        if (typeof item.available === 'number' && item.available < 0) {
          res.status(400).json({ success: false, message: 'Invalid availability: cannot be negative' });
          return;
        }
        if (typeof item.total === 'number' && item.total < 0) {
          res.status(400).json({ success: false, message: 'Invalid total: cannot be negative' });
          return;
        }
      }
    }
    
    // Clean up the payload slightly if needed (hide api_key from public)
    const cleanPayload = { ...payload };
    delete cleanPayload.api_key;
    
    // Sanitize or limit café text fields if needed (omitted full html stripping to keep it simple and preserve existing behavior, but we limit sizes elsewhere or rely on clean JSON).
    
    const requestedSlug = slug.toLowerCase().replace(/\s+/g, '-');
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    const cafeByApiKey = apiKey ? await findCafeByApiKey(apiKey) : null;
    if (cafeByApiKey?.slug && cafeByApiKey.slug !== requestedSlug) {
      await removeDuplicateCafeSlug(requestedSlug, apiKey);
    }
    const normalizedSlug = cafeByApiKey?.slug || requestedSlug;
    const existingCafe = await findCafeBySlug(normalizedSlug) || cafeByApiKey;
    refreshCafeGalleryImage(normalizedSlug);
    if (existingCafe?.status === 'suspended') {
      res.status(423).json({
        success: false,
        status: 'suspended',
        cafe_id: normalizedSlug,
        message: 'You have been suspended due to breaking the Terms and Conditions. If you believe this was a mistake, please contact us.',
      });
      return;
    }
    const capturedAt = payload.capturedAt || new Date().toISOString();
    const categories = payload.cafe?.categories || [];

    const cafeProfile = payload.cafe && typeof payload.cafe === 'object' && !Array.isArray(payload.cafe)
      ? payload.cafe as Record<string, unknown>
      : {};
    const hasIncomingMembershipPlans = Object.prototype.hasOwnProperty.call(cafeProfile, 'membershipPlans');
    let membershipPlans: PublicMembershipPlan[] | undefined;
    if (hasIncomingMembershipPlans) {
      const validation = validatePublicMembershipPlans(cafeProfile.membershipPlans);
      if (validation.valid === false) {
        res.status(400).json({ success: false, message: validation.message });
        return;
      }
      membershipPlans = validation.plans;
    } else if (Array.isArray(existingCafe?.public_metadata?.membershipPlans)) {
      const previousPlans = validatePublicMembershipPlans(existingCafe.public_metadata.membershipPlans);
      if (previousPlans.valid) membershipPlans = previousPlans.plans;
    }

    const safeCafeProfile: Record<string, unknown> = { ...cafeProfile };
    if (membershipPlans !== undefined) safeCafeProfile.membershipPlans = membershipPlans;
    else delete safeCafeProfile.membershipPlans;

    const publicMetadata = { ...safeCafeProfile };
    delete publicMetadata.name;
    delete publicMetadata.categories;
    const availability = Array.isArray(payload.availability) ? payload.availability : [];
    const safeAvailability = sanitizeAvailability(availability);
    liveCustomerData[normalizedSlug] = { updatedAt: Date.now(), entries: collectLiveCustomerData(availability) };

    // Persist to DB
    const syncResult = await syncCafeHeartbeat(normalizedSlug, cafeName, categories, publicMetadata, safeAvailability, capturedAt, payload.configurations || null);

    // Invalidate the short-lived public cache and update the in-memory directory.
    publicDirectoryCache = null;
    directoryData[normalizedSlug] = {
      slug: normalizedSlug,
      data: { ...cleanPayload, cafe: safeCafeProfile, availability: safeAvailability },
      lastUpdate: Date.now()
    };

    console.log(`Heartbeat processed for cafe: ${normalizedSlug} | Cafe Upsert: ${syncResult.cafeUpserted} | Heartbeat Upsert: ${syncResult.heartbeatUpserted}`);

    res.status(200).json({ 
      success: true, 
      message: 'Heartbeat received',
      status: existingCafe?.status || 'active',
      cafe_id: normalizedSlug
    });
  } catch (err) {
    console.error('Error processing heartbeat:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/cafes/check-name
 * PUBLIC: Used by POS onboarding before creating a new café profile.
 */
app.get('/api/cafes/check-name', rateLimit('check-name', 30, 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    const name = String(req.query.name || '').trim();
    if (name.length < 2) {
      res.status(400).json({ available: false, message: 'Enter a café name with at least 2 characters.' });
      return;
    }
    const normalizedName = name.toLocaleLowerCase();
    const cafes = await getAllCafes();
    const taken = cafes.some((cafe) => String(cafe.cafe_name || '').trim().toLocaleLowerCase() === normalizedName);
    res.status(200).json({ available: !taken, name, message: taken ? 'This café name has already been taken. Please use a different name.' : 'Café name is available.' });
  } catch (error: any) {
    console.error('Error checking café-name availability:', error);
    res.status(500).json({ available: false, message: 'Could not check café-name availability right now.' });
  }
});

app.get('/api/directory/game-image', rateLimit('game-image', 60, 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  const name = String(req.query.name || '').trim();
  if (!name) { res.status(400).json({ message: 'Game name is required.' }); return; }
  if (!THEGAMESDB_API_KEY) { res.status(503).json({ message: 'Game image service is not configured.' }); return; }
  try {
    const searchResponse = await fetch(`https://api.thegamesdb.net/v1/Games/ByGameName?apikey=${encodeURIComponent(THEGAMESDB_API_KEY)}&name=${encodeURIComponent(name)}`);
    if (!searchResponse.ok) { res.status(502).json({ message: 'TheGamesDB search failed.' }); return; }
    const search = await searchResponse.json() as any;
    const games = search?.data?.games;
    const game = (Array.isArray(games) ? games[0] : Object.values(games || {})[0]) as any;
    if (!game?.id) { res.status(404).json({ message: 'No game artwork found.' }); return; }
    const imageResponse = await fetch(`https://api.thegamesdb.net/v1/Games/Images?apikey=${encodeURIComponent(THEGAMESDB_API_KEY)}&games_id=${encodeURIComponent(game.id)}`);
    if (!imageResponse.ok) { res.status(502).json({ message: 'TheGamesDB image lookup failed.' }); return; }
    const images = await imageResponse.json() as any;
    const imageList = Object.values(images?.data?.images || {}).flat() as any[];
    const box = imageList.find((image) => image.type === 'boxart' && (!image.side || image.side === 'front')) || imageList.find((image) => image.type === 'boxart') || imageList[0];
    const base = images?.data?.base_url?.medium || images?.data?.base_url?.original;
    if (!box?.filename || !base) { res.status(404).json({ message: 'No game artwork found.' }); return; }
    res.json({ url: `${base}${box.filename}`, source: 'TheGamesDB' });
  } catch (error) {
    console.error('TheGamesDB artwork proxy error:', error);
    res.status(502).json({ message: 'Game image service unavailable.' });
  }
});

/**
 * GET /api/directory
 * Public address for player-facing site (All listings)
 */
app.get('/api/directory', rateLimit('directory', 120, 60 * 1000), async (_req: Request, res: Response): Promise<void> => {
  try {
    if (publicDirectoryCache && publicDirectoryCache.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'public, max-age=3, stale-while-revalidate=5');
      res.json(publicDirectoryCache.payload);
      return;
    }
    const liveStatuses = await getLiveStatus();
    const result = liveStatuses.filter((listing: any) => listing.cafe_details?.websiteEnabled !== false).map((listing: any) => ({
      slug: listing.cafe_slug,
      last_updated: listing.last_heartbeat ? new Date(listing.last_heartbeat).getTime() : 0,
      is_stale: !listing.is_online,
      status: listing.is_online ? 'online' : listing.license_status === 'suspended' ? 'suspended' : 'offline',
      cafe: {
        id: listing.cafe_slug,
        name: listing.cafe_name,
        ...(listing.cafe_details || {}),
      },
      availability: listing.is_online ? listing.devices : [],
      configurations: publicConfigurations(listing.configurations),
      capturedAt: listing.last_heartbeat,
    }));
    const payload = { success: true, data: result };
    publicDirectoryCache = { expiresAt: Date.now() + PUBLIC_DIRECTORY_CACHE_MS, payload };
    res.setHeader('Cache-Control', 'public, max-age=3, stale-while-revalidate=5');
    res.json(payload);
  } catch (err) {
    console.error('Error building public directory:', err);
    const result = Object.values(directoryData).map(listing => formatListing(listing));
    res.json({ success: true, data: result });
  }
});

/**
 * GET /api/directory/:slug
 * Public address for player-facing site (Single listing)
 */
app.get('/api/directory/:slug', rateLimit('directory-detail', 60, 60 * 1000), async (req: Request, res: Response): Promise<void> => {
  try {
    const persisted = (await getLiveStatus()).find((item: any) => item.cafe_slug === req.params.slug && item.cafe_details?.websiteEnabled !== false);
    if (persisted) {
      res.json({
        success: true,
        data: {
          slug: persisted.cafe_slug,
          last_updated: persisted.last_heartbeat ? new Date(persisted.last_heartbeat).getTime() : 0,
          is_stale: !persisted.is_online,
          status: persisted.is_online ? 'online' : persisted.license_status === 'suspended' ? 'suspended' : 'offline',
          cafe: { id: persisted.cafe_slug, name: persisted.cafe_name, ...(persisted.cafe_details || {}) },
          availability: persisted.is_online ? persisted.devices : [],
          configurations: publicConfigurations(persisted.configurations),
          capturedAt: persisted.last_heartbeat,
        },
      });
      return;
    }
  } catch (err) {
    console.error('Error loading persisted directory listing:', err);
  }

  const listing = directoryData[req.params.slug];
  if (listing) {
    res.json({ success: true, data: formatListing(listing) });
    return;
  }
  res.status(404).json({ success: false, message: 'Listing not found' });
});

// ==========================================
// 5. FRONTEND SERVING & DEV VITE MIDDLEWARE
// ==========================================


async function startServer() {
  // Initialize Database tables and seeds
  await initDatabase();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`=================================================`);
    console.log(`🚀 Super Admin Server running on port ${PORT}`);
    console.log(`🔐 Admin login user: ${ADMIN_USERNAME}`);
    console.log(`🌐 POS verify API: GET /api/pos/verify?cafe_id=1&api_key=...`);
    console.log(`=================================================`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
});
