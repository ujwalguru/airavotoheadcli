import express, { type ErrorRequestHandler, type Express, type Request, type Response } from 'express';


const TOKEN_URL = 'https://oauth2.googleapis.com/token';
type JsonObject = Record<string, unknown>;
type BrokerOptions = { clientId?: string; clientSecret?: string; fetchImpl?: typeof fetch; production?: boolean };


function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}
function isObject(value: unknown): value is JsonObject { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function cleanText(value: unknown, secrets: string[], limit: number): string {
  let text = typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F]/g, '') : '';
  for (const secret of secrets) if (secret) text = text.split(secret).join('[redacted]');
  return Array.from(text).slice(0, limit).join('');
}
function isLoopback(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false;
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(value);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
function isVerifier(value: unknown): value is string { return typeof value === 'string' && value.length >= 43 && value.length <= 128 && /^[A-Za-z0-9._~-]+$/.test(value); }
function rateLimit(limit: number, windowMs: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: (error?: unknown) => void): void => {
    const now = Date.now(); const key = req.ip || req.socket.remoteAddress || 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) { bucket = { count: 0, resetAt: now + windowMs }; buckets.set(key, bucket); }
    bucket.count += 1;
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - bucket.count)));
    res.setHeader('RateLimit-Reset', String(Math.max(0, Math.ceil((bucket.resetAt - now) / 1000))));
    if (bucket.count > limit) { res.status(429).json({ error: 'rate_limited', error_description: 'Too many OAuth requests. Try again later.' }); return; }
    if (buckets.size > 10000) for (const [address, item] of buckets) if (item.resetAt <= now) buckets.delete(address);
    next();
  };
}
async function readResponse(response: globalThis.Response): Promise<JsonObject | null> {
  if (!response.body) return null;
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; total += value.byteLength; if (total > 32768) { await reader.cancel(); return null; } chunks.push(value); }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes)); return isObject(parsed) ? parsed : null; } catch { return null; }
}


export function createGoogleDriveOAuthBrokerRouter(options: BrokerOptions = {}) {
  const router = express.Router();
  router.use((req, res, next) => {
    noStore(res); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
    if (req.get('origin')) { res.status(403).json({ error: 'forbidden', error_description: 'Browser-origin requests are not accepted.' }); return; }
    if (req.method === 'OPTIONS') { res.status(405).json({ error: 'method_not_allowed' }); return; }
    next();
  });
  router.use(express.json({ limit: '16kb', strict: true, type: 'application/json' }));
  const exchangeLimit = rateLimit(30, 15 * 60 * 1000); const refreshLimit = rateLimit(120, 15 * 60 * 1000);


  async function forward(req: Request, res: Response, fields: Record<string, string>, redactions: string[], needsRefresh: boolean): Promise<void> {
    const clientId = options.clientId ?? process.env.GOOGLE_DRIVE_OAUTH_CLIENT_ID ?? '';
    const clientSecret = options.clientSecret ?? process.env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET ?? '';
    if (!clientId || !clientSecret) { res.status(503).json({ error: 'broker_not_configured', error_description: 'Server-side Google Drive OAuth credentials are not configured.' }); return; }
    const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim();
    const production = options.production ?? (process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER));
    if (production && proto !== 'https' && !req.secure) { res.status(400).json({ error: 'https_required', error_description: 'The OAuth broker requires HTTPS.' }); return; }
    try {
      const response = await (options.fetchImpl ?? globalThis.fetch)(TOKEN_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...fields }).toString(), signal: AbortSignal.timeout(15000),
      });
      const payload = await readResponse(response);
      if (!payload) { res.status(502).json({ error: 'invalid_upstream_response', error_description: 'Google returned an unreadable OAuth response.' }); return; }
      if (!response.ok) {
        const error = typeof payload.error === 'string' ? payload.error.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) : 'upstream_error';
        const description = cleanText(payload.error_description, [clientSecret, ...redactions], 400).trim();
        res.status(response.status >= 400 && response.status < 500 ? response.status : 502).json(description ? { error: error || 'upstream_error', error_description: description } : { error: error || 'upstream_error' }); return;
      }
      if (typeof payload.access_token !== 'string' || !payload.access_token || typeof payload.expires_in !== 'number' || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) { res.status(502).json({ error: 'invalid_upstream_response', error_description: 'Google returned an incomplete OAuth token response.' }); return; }
      if (needsRefresh && (typeof payload.refresh_token !== 'string' || !payload.refresh_token)) { res.status(502).json({ error: 'missing_refresh_token', error_description: 'Google did not issue a refresh token.' }); return; }
      const tokens: JsonObject = { access_token: payload.access_token, expires_in: payload.expires_in, token_type: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer' };
      if (typeof payload.refresh_token === 'string' && payload.refresh_token) tokens.refresh_token = payload.refresh_token;
      res.status(200).json(tokens);
    } catch { res.status(502).json({ error: 'upstream_unavailable', error_description: 'Could not reach Google OAuth. Try again.' }); }
  }


  router.post('/exchange', exchangeLimit, async (req, res) => {
    const body: unknown = req.body; const clientId = options.clientId ?? process.env.GOOGLE_DRIVE_OAUTH_CLIENT_ID ?? ''; const clientSecret = options.clientSecret ?? process.env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET ?? '';
    if (!clientId || !clientSecret) { res.status(503).json({ error: 'broker_not_configured', error_description: 'Server-side Google Drive OAuth credentials are not configured.' }); return; }
    if (!isObject(body) || Object.keys(body).some((key) => !['client_id', 'code', 'code_verifier', 'redirect_uri'].includes(key))) { res.status(400).json({ error: 'invalid_request', error_description: 'The OAuth exchange request is invalid.' }); return; }
    if (body.client_id !== clientId || typeof body.code !== 'string' || body.code.length < 1 || body.code.length > 4096 || /[\u0000-\u001F\u007F]/.test(body.code) || !isVerifier(body.code_verifier) || !isLoopback(body.redirect_uri)) { res.status(400).json({ error: 'invalid_request', error_description: 'The OAuth client, callback, code, or PKCE verifier is invalid.' }); return; }
    await forward(req, res, { code: body.code, code_verifier: body.code_verifier, grant_type: 'authorization_code', redirect_uri: body.redirect_uri }, [body.code, body.code_verifier], true);
  });
  router.post('/refresh', refreshLimit, async (req, res) => {
    const body: unknown = req.body;
    if (!isObject(body) || Object.keys(body).some((key) => key !== 'refresh_token')) { res.status(400).json({ error: 'invalid_request', error_description: 'The OAuth refresh request is invalid.' }); return; }
    const token = body.refresh_token;
    if (typeof token !== 'string' || !token || token.length > 8192 || /[\u0000-\u001F\u007F]/.test(token)) { res.status(400).json({ error: 'invalid_request', error_description: 'The Google refresh token is invalid.' }); return; }
    await forward(req, res, { refresh_token: token, grant_type: 'refresh_token' }, [token], false);
  });
  const parserError: ErrorRequestHandler = (error, _req, res, _next) => {
    noStore(res); if (res.headersSent) return;
    if (isObject(error) && error.type === 'entity.too.large') { res.status(413).json({ error: 'request_too_large', error_description: 'The OAuth request exceeds the allowed size.' }); return; }
    res.status(400).json({ error: 'invalid_request', error_description: 'The OAuth request body is invalid.' });
  };
  router.use(parserError);
  return router;
}


export function registerGoogleDriveOAuthBroker(app: Express): void {
  app.use('/oauth-broker/v1', createGoogleDriveOAuthBrokerRouter());
}
