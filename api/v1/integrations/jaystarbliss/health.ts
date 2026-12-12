import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  ECOSYSTEM_API_VERSION,
  ECOSYSTEM_CONTRACT_VERSION,
  getBuildBudsServiceId,
} from '../../../_lib/ecosystemSecurity.ts';
import { getJaystarblissConfigState } from '../../../_lib/jaystarblissClient.ts';
import { adminGetDoc, isFirestoreAdminConfigured } from '../../../_lib/firestoreAdmin.ts';

/**
 * Integration Health Check Endpoint (V1.1).
 * Route: GET /api/v1/integrations/jaystarbliss/health
 * Exposes honest readiness & verified communication metadata without leaking secrets.
 */
export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (!applyStrictCorsHeaders(req, res, 'GET, OPTIONS')) {
    return res.status(403).json({ error: 'Origin not permitted.' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  const jbsCfg = getJaystarblissConfigState();
  const firebaseAdminReady = isFirestoreAdminConfigured();
  const cloudinaryReady = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME?.trim() &&
      process.env.CLOUDINARY_API_KEY?.trim() &&
      process.env.CLOUDINARY_API_SECRET?.trim()
  );

  let lastVerifiedCommunicationAt: string | null = null;
  if (firebaseAdminReady) {
    try {
      const snap = await adminGetDoc('integrationStatus/jaystarbliss');
      if (snap.exists && typeof snap.data?.lastVerifiedCommunicationAt === 'string') {
        lastVerifiedCommunicationAt = snap.data.lastVerifiedCommunicationAt;
      }
    } catch {
      // Non-fatal
    }
  }

  const status = !jbsCfg.configured || !firebaseAdminReady
    ? 'awaiting_external_configuration'
    : lastVerifiedCommunicationAt
      ? 'connected'
      : 'configured_unverified';

  return res.status(200).json({
    service: 'build-buds-ecosystem-integration',
    serviceId: getBuildBudsServiceId(),
    apiVersion: ECOSYSTEM_API_VERSION,
    contractVersion: ECOSYSTEM_CONTRACT_VERSION,
    status,
    lastVerifiedCommunicationAt,
    timestamp: new Date().toISOString(),
    checks: {
      jaystarblissApiConfigured: jbsCfg.configured,
      outboundApiConfigured: jbsCfg.outboundConfigured,
      outboundKeyId: jbsCfg.outboundKeyId,
      inboundWebhookConfigured: jbsCfg.inboundWebhookConfigured,
      inboundWebhookKeyId: jbsCfg.inboundWebhookKeyId,
      hmacSigningConfigured: jbsCfg.hmacSecretConfigured,
      ssoStateSecretConfigured: jbsCfg.ssoStateSecretConfigured,
      ssoConfigured: jbsCfg.ssoConfigured,
      firebaseAdminConfigured: firebaseAdminReady,
      cloudinaryConfigured: cloudinaryReady,
    },
  });
}
