import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  BUILD_BUDS_SERVICE_ID,
  checkRateLimit,
  createSignedSsoStateToken,
  DEFAULT_PRODUCTION_ORIGIN,
  validateStrictSsoRedirectUri,
} from '../../_lib/ecosystemSecurity.ts';
import {
  getJaystarblissConfigState,
  recordIntegrationDiagnostic,
} from '../../_lib/jaystarblissClient.ts';
import { adminSetDoc, isFirestoreAdminConfigured } from '../../_lib/firestoreAdmin.ts';

function parseBody(body: unknown): Record<string, unknown> {
  if (!body) return {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (!applyStrictCorsHeaders(req, res, 'POST, OPTIONS')) {
    return res.status(403).json({ error: 'Origin not permitted.' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const rl = checkRateLimit('sso_start_global', 60, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many sign-in attempts. Please wait a moment.' });
  }

  const cfg = getJaystarblissConfigState();
  if (!cfg.ssoConfigured) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_start',
      status: 'not_configured',
      httpStatus: 503,
      message:
        'Jaystarbliss SSO requested before JBS_INTEGRATION_API_BASE_URL, JBS_OUTBOUND_HMAC_SECRET, or JBS_SSO_STATE_SECRET configured.',
    });
    return res.status(503).json({
      error:
        'Jaystarbliss Studios SSO is awaiting external configuration (JBS_INTEGRATION_API_BASE_URL, JBS_OUTBOUND_HMAC_SECRET, and JBS_SSO_STATE_SECRET).',
      configured: false,
    });
  }

  const body = parseBody(req.body);
  const rawReturnTo = typeof body.returnTo === 'string' ? body.returnTo.trim() : '/community';
  const safeReturnTo =
    rawReturnTo.startsWith('/') && !rawReturnTo.startsWith('//') ? rawReturnTo : '/community';

  const baseOrigin = (
    (typeof body.origin === 'string' && body.origin.trim()) ||
    process.env.BUILDBUDS_APP_URL ||
    process.env.APP_URL ||
    DEFAULT_PRODUCTION_ORIGIN
  ).replace(/\/+$/, '');

  const candidateRedirectUri = `${baseOrigin}/auth/jaystarbliss/callback`;
  const redirectCheck = validateStrictSsoRedirectUri(candidateRedirectUri);
  if (!redirectCheck.valid || !redirectCheck.normalized) {
    return res.status(400).json({ error: redirectCheck.error || 'Invalid SSO redirect URI.' });
  }

  if (!isFirestoreAdminConfigured()) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_start',
      status: 'not_configured',
      httpStatus: 503,
      message: 'SSO start blocked (fail-closed): FB_ADMIN_SERVICE_ACCOUNT_JSON is not configured.',
    });
    return res.status(503).json({
      error:
        'Build Buds SSO challenge store is unavailable while Firebase Admin credentials are not configured.',
      configured: false,
    });
  }

  const nonce = crypto.randomBytes(20).toString('hex');
  // Preserve full-length cryptographic signed state token (never truncated)
  const stateToken = createSignedSsoStateToken({
    nonce,
    returnTo: safeReturnTo,
    redirectUri: redirectCheck.normalized,
    ttlSeconds: 300,
  });

  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + 300_000).toISOString();
  try {
    await adminSetDoc(`ssoChallenges/${nonce}`, {
      nonce,
      stateSha256: crypto.createHash('sha256').update(stateToken).digest('hex'),
      redirectUri: redirectCheck.normalized,
      returnTo: safeReturnTo,
      used: false,
      createdAt: nowIso,
      expiresAt: expiresAtIso,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Failed to persist SSO challenge.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_start',
      status: 'failed',
      httpStatus: 503,
      message: `SSO start aborted (fail-closed): ${errMsg}`,
    });
    return res.status(503).json({
      error: 'Unable to initialize a verifiable SSO challenge right now. Please try again shortly.',
    });
  }

  const authorizeUrl = new URL(cfg.ssoAuthorizeUrl);
  authorizeUrl.searchParams.set('client_id', cfg.serviceId || BUILD_BUDS_SERVICE_ID);
  authorizeUrl.searchParams.set('redirect_uri', redirectCheck.normalized);
  authorizeUrl.searchParams.set('state', stateToken);
  authorizeUrl.searchParams.set('nonce', nonce);

  await recordIntegrationDiagnostic({
    category: 'sso',
    action: 'sso_start',
    status: 'success',
    httpStatus: 200,
    message: `Initiated Jaystarbliss SSO challenge targeting ${redirectCheck.normalized}.`,
  });

  return res.status(200).json({
    authorizeUrl: authorizeUrl.toString(),
    redirectUri: redirectCheck.normalized,
    expiresInSeconds: 300,
  });
}
