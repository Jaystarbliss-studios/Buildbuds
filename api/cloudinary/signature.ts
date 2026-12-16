import {
  verifyFirebaseIdTokenOptional,
  signCloudinaryParameters,
} from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import { evaluateStudentPublishingEntitlement } from '../_lib/privateHubEntitlement.ts';
import { recordIntegrationDiagnostic } from '../_lib/jaystarblissClient.ts';
import type { CloudinaryUploadPurpose } from '../../src/types/ecosystem.ts';

export interface ApiRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

export interface ApiResponse {
  status: (code: number) => ApiResponse;
  json: (data: unknown) => void;
  setHeader: (name: string, value: string) => void;
  end: (data?: string) => void;
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
]);
const ALLOWED_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif']);

const ALLOWED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
]);
const ALLOWED_VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov']);

const MAX_PROJECT_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_PROJECT_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_PROFILE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB

export interface ResolvedCloudinaryUploadPolicy {
  purpose: CloudinaryUploadPurpose;
  folder: string;
  uploadPreset: string;
  maxBytes: number;
  resourceType: 'image' | 'video';
  allowedResourceTypes: Array<'image' | 'video'>;
  requiresPrivateHubEntitlement: boolean;
}

/**
 * Maps an explicit upload purpose + resource type to strict server-controlled Cloudinary folder,
 * signed preset, resource type, and size limit (V1.1).
 * - `student_project`: supports `image` (5 MB) and `video` (25 MB), requires live Private Hub entitlement.
 * - `hub_cover`: supports `image` only (5 MB), requires live Private Hub entitlement.
 * - `profile_media`: supports `image` only (2 MB), independent community permission.
 * Never accepts arbitrary folder, preset, `raw`, or `auto` resource types from clients.
 */
export function resolveCloudinaryUploadPolicy(
  rawPurpose: unknown,
  rawResourceType: unknown = 'image'
): ResolvedCloudinaryUploadPolicy {
  const purpose: CloudinaryUploadPurpose =
    rawPurpose === 'profile_media'
      ? 'profile_media'
      : rawPurpose === 'hub_cover'
        ? 'hub_cover'
        : 'student_project';

  const requestedType =
    typeof rawResourceType === 'string' ? rawResourceType.toLowerCase().trim() : 'image';

  if (purpose === 'profile_media') {
    return {
      purpose: 'profile_media',
      folder: (process.env.CLOUDINARY_PROFILE_FOLDER || 'build-buds/profile-media').trim(),
      uploadPreset: (
        process.env.CLOUDINARY_PROFILE_UPLOAD_PRESET ||
        process.env.CLOUDINARY_UPLOAD_PRESET ||
        'bb-profile-media-signed'
      ).trim(),
      maxBytes: MAX_PROFILE_IMAGE_BYTES,
      resourceType: 'image',
      allowedResourceTypes: ['image'],
      requiresPrivateHubEntitlement: false,
    };
  }

  if (purpose === 'hub_cover') {
    return {
      purpose: 'hub_cover',
      folder: (process.env.CLOUDINARY_PROJECT_FOLDER || 'build-buds/student-projects').trim(),
      uploadPreset: (
        process.env.CLOUDINARY_PROJECT_UPLOAD_PRESET ||
        process.env.CLOUDINARY_UPLOAD_PRESET ||
        'bb-student-projects-signed'
      ).trim(),
      maxBytes: MAX_PROJECT_IMAGE_BYTES,
      resourceType: 'image',
      allowedResourceTypes: ['image'],
      requiresPrivateHubEntitlement: true,
    };
  }

  const isVideo = requestedType === 'video';
  return {
    purpose: 'student_project',
    folder: (process.env.CLOUDINARY_PROJECT_FOLDER || 'build-buds/student-projects').trim(),
    uploadPreset: (
      process.env.CLOUDINARY_PROJECT_UPLOAD_PRESET ||
      process.env.CLOUDINARY_UPLOAD_PRESET ||
      'bb-student-projects-signed'
    ).trim(),
    maxBytes: isVideo ? MAX_PROJECT_VIDEO_BYTES : MAX_PROJECT_IMAGE_BYTES,
    resourceType: isVideo ? 'video' : 'image',
    allowedResourceTypes: ['image', 'video'],
    requiresPrivateHubEntitlement: true,
  };
}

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

  try {
    // 1. Verify Firebase Auth ID token
    const verifiedUser = await verifyFirebaseIdTokenOptional(req.headers.authorization);
    if (!verifiedUser) {
      return res.status(401).json({
        error: 'Authentication required. Please sign in before uploading media.',
      });
    }

    const rl = checkRateLimit(`cloudinary_sig:${verifiedUser.uid}`, 30, 60_000);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'Too many upload requests. Please try again shortly.' });
    }

    // 2. Inspect upload request and strictly reject client-supplied arbitrary folders or presets
    const body = parseBody(req.body);
    if (typeof body.folder === 'string' && body.folder.trim().length > 0) {
      return res.status(400).json({
        error: 'Custom upload folders are not allowed. Upload destinations are enforced server-side.',
      });
    }
    if (typeof body.uploadPreset === 'string' && body.uploadPreset.trim().length > 0) {
      return res.status(400).json({
        error: 'Custom upload presets are not allowed. Signed upload presets are enforced server-side.',
      });
    }

    const rawResourceType =
      typeof body.resourceType === 'string' ? body.resourceType.toLowerCase().trim() : 'image';
    if (rawResourceType !== 'image' && rawResourceType !== 'video') {
      return res.status(400).json({
        error: `Unsupported resource type "${rawResourceType}". Only governed image or student project video uploads are permitted.`,
      });
    }

    const policy = resolveCloudinaryUploadPolicy(body.purpose, rawResourceType);
    if (!policy.allowedResourceTypes.includes(rawResourceType as 'image' | 'video')) {
      return res.status(400).json({
        error: `Resource type "${rawResourceType}" is not permitted for "${policy.purpose}".`,
      });
    }

    // 3. Enforce fresh live Jaystarbliss Private Hub entitlement for student project/cover uploads
    if (policy.requiresPrivateHubEntitlement) {
      const entitlement = await evaluateStudentPublishingEntitlement({
        verifiedUser,
        action: 'upload_student_media',
      });
      if (!entitlement.allowed) {
        return res.status(entitlement.httpStatus).json({
          error: entitlement.message,
          code: 'PRIVATE_HUB_ENTITLEMENT_REQUIRED',
          identityStatus: entitlement.identityStatus,
          privateHubAccess: false,
        });
      }
    }

    // 4. Validate server-only Cloudinary credentials (never exposed in client bundle)
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
    const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
    const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();

    if (!cloudName || !apiKey || !apiSecret) {
      await recordIntegrationDiagnostic({
        category: 'cloudinary',
        action: 'sign_upload',
        status: 'not_configured',
        httpStatus: 500,
        actorUid: verifiedUser.uid,
        message: 'Missing server Cloudinary credentials during signature request.',
      });
      return res.status(500).json({
        error:
          'Cloudinary server credentials are not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in Netlify environment variables.',
      });
    }

    // 5. Validate file type, extension, and size limits server-side
    const fileType = typeof body.fileType === 'string' ? body.fileType.toLowerCase().trim() : '';
    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const fileSize = typeof body.fileSize === 'number' ? body.fileSize : Number(body.fileSize);
    const ext = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() || '' : '';

    if (policy.resourceType === 'video') {
      if (
        !fileType ||
        !ALLOWED_VIDEO_MIME_TYPES.has(fileType) ||
        (fileName && !ALLOWED_VIDEO_EXTENSIONS.has(ext))
      ) {
        return res.status(400).json({
          error: 'Unsupported video format. Allowed formats: MP4, WebM, and MOV.',
        });
      }
    } else {
      if (
        !fileType ||
        !ALLOWED_IMAGE_MIME_TYPES.has(fileType) ||
        (fileName && !ALLOWED_IMAGE_EXTENSIONS.has(ext))
      ) {
        return res.status(400).json({
          error: 'Unsupported image format. Allowed formats: JPEG, PNG, WebP, and AVIF.',
        });
      }
    }

    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      return res.status(400).json({ error: 'Media file size is invalid or empty.' });
    }

    if (fileSize > policy.maxBytes) {
      const maxMb = (policy.maxBytes / (1024 * 1024)).toFixed(0);
      return res.status(400).json({
        error: `File exceeds the ${maxMb} MB maximum size for ${policy.purpose.replace('_', ' ')} ${policy.resourceType} uploads.`,
      });
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const safeUid = verifiedUser.uid.replace(/[^a-zA-Z0-9_-]/g, '');
    const context = `owner_uid=${safeUid}|app=buildbuds|purpose=${policy.purpose}|resource=${policy.resourceType}`;

    // Build signed parameters strictly matching the Cloudinary upload form fields
    const paramsToSign: Record<string, string | number> = {
      context,
      folder: policy.folder,
      timestamp,
      upload_preset: policy.uploadPreset,
    };

    const signature = signCloudinaryParameters(paramsToSign, apiSecret);

    await recordIntegrationDiagnostic({
      category: 'cloudinary',
      action: `sign_${policy.purpose}_${policy.resourceType}`,
      status: 'success',
      httpStatus: 200,
      actorUid: verifiedUser.uid,
      message: `Issued signed Cloudinary ${policy.resourceType} upload token for ${policy.folder} (${policy.uploadPreset}).`,
    });

    return res.status(200).json({
      signature,
      timestamp,
      cloudName,
      apiKey,
      uploadPreset: policy.uploadPreset,
      folder: policy.folder,
      context,
      purpose: policy.purpose,
      resourceType: policy.resourceType,
      maxBytes: policy.maxBytes,
    });
  } catch (err) {
    return res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to generate Cloudinary upload signature.',
    });
  }
}
