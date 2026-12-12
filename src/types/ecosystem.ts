/**
 * Shared TypeScript contracts for Build Buds <-> Jaystarbliss Studios Ecosystem Integration (API v1.1).
 * Build Buds remains an independent application with its own Firebase project and Firestore database;
 * Jaystarbliss Studios remains the authoritative source of truth for student identity, official school
 * affiliation, publicity consent, and Private Hub entitlement.
 */

export type StudentEntitlementState =
  | 'registered_student'
  | 'identity_verified'
  | 'active_private_hub'
  | 'suspended_or_revoked';

export type PublicityPermissionStatus =
  | 'approved'
  | 'parent_consent_required'
  | 'private_only'
  | 'unknown';

export type PublicityAttributionPreference =
  | 'display_name'
  | 'first_name_initial'
  | 'nickname_only'
  | 'nickname_or_first_initial'
  | 'school_attributed_only'
  | 'full_name_approved'
  | 'anonymous'
  | 'private_only';

export interface PublicityConsentEvidence {
  consentRecordId?: string;
  grantedAt?: string;
  verifiedAt: string;
  scope?: string;
  source: 'jaystarbliss_sso' | 'jaystarbliss_live_check' | 'jaystarbliss_webhook' | 'jaystarbliss_identity_link';
}

export interface JaystarblissIdentityLink {
  buildBudsUid: string;
  jaystarblissStudentId: string;
  verifiedAt: string;
  identityStatus: StudentEntitlementState;
  privateHubAccess: boolean;
  explicitPrivateHubGrant?: boolean;
  entitlementCheckedAt: string;
  entitlementLastUpdatedAt: string;
  displayName?: string;
  approvedPublicityPreference?: PublicityAttributionPreference;
  schoolId?: string;
  schoolName?: string;
  publicityPermission?: PublicityPermissionStatus;
  publicityConsentEvidence?: PublicityConsentEvidence;
  sessionInvalidatedAt?: string;
  linkSource?: 'jaystarbliss_sso' | 'admin_manual_link' | 'admin_verified_jaystarbliss';
  linkedByAdminUid?: string;
  linkedByAdminEmail?: string;
  adminNote?: string;
  linkedAt: string;
  updatedAt: string;
}

export type OfficialSchoolAffiliationStatus = 'active' | 'suspended' | 'deaffiliated';

export interface OfficialAffiliatedSchool {
  id: string;
  name: string;
  logoUrl?: string;
  location?: string;
  affiliationStatus: OfficialSchoolAffiliationStatus;
  source: 'jaystarbliss_official';
  syncedAt: string;
  updatedAt: string;
}

export type ShowcaseForwardStatus =
  | 'pending_review'
  | 'under_review'
  | 'changes_requested'
  | 'approved'
  | 'published'
  | 'rejected';

export interface ShowcaseForwardMediaRef {
  publicId: string;
  secureUrl: string;
  resourceType?: 'image' | 'video';
  ownerUid?: string;
  format?: string;
  width?: number;
  height?: number;
  bytes?: number;
}

export interface JaystarblissShowcaseForward {
  id: string;
  idempotencyKey: string;
  projectId: string;
  sourceProjectUrl?: string;
  projectTitle: string;
  projectSummary?: string;
  projectCategoryId: string;
  projectCategoryName: string;
  authorUid: string;
  jaystarblissStudentId?: string;
  approvedDisplayName: string;
  approvedPublicityPreference?: PublicityAttributionPreference;
  schoolId?: string;
  schoolName?: string;
  publicityPermission: PublicityPermissionStatus;
  publicityConsentEvidence?: PublicityConsentEvidence;
  editorialNote?: string;
  mediaAssets: ShowcaseForwardMediaRef[];
  websiteUrl?: string;
  gameUrl?: string;
  githubUrl?: string;
  externalSubmissionId?: string;
  status: ShowcaseForwardStatus;
  reviewerResponse?: string;
  publishedUrl?: string;
  publishedAt?: string;
  forwardedByUid: string;
  forwardedByEmail: string;
  submittedAt: string;
  lastStatusSyncAt: string;
  updatedAt: string;
}

export type EcosystemWebhookEventType =
  | 'school.approved'
  | 'school.created'
  | 'school.updated'
  | 'school.suspended'
  | 'school.deaffiliated'
  | 'school.reactivated'
  | 'student.entitlement_updated'
  | 'student.suspended'
  | 'student.revoked'
  | 'student.entitlement_restored'
  | 'student.session.logout'
  | 'showcase.status_updated';

export interface CanonicalWebhookEnvelope<TPayload = Record<string, unknown>> {
  apiVersion: 'v1';
  eventId: string;
  idempotencyKey?: string;
  sourceSystem?: 'jaystarbliss-studios';
  targetApp?: 'build-buds';
  eventType: EcosystemWebhookEventType;
  entityType?: 'school' | 'student' | 'showcase';
  entityId?: string;
  occurredAt: string;
  payload: TPayload;
}

export type IntegrationDiagnosticCategory =
  | 'sso'
  | 'entitlement'
  | 'school_sync'
  | 'showcase_forward'
  | 'webhook'
  | 'cloudinary'
  | 'statistics';

export type IntegrationDiagnosticOutcome =
  | 'success'
  | 'denied'
  | 'failed'
  | 'retrying'
  | 'not_configured';

export interface IntegrationDiagnosticEvent {
  id: string;
  category: IntegrationDiagnosticCategory;
  action: string;
  status: IntegrationDiagnosticOutcome;
  httpStatus?: number;
  retryCount?: number;
  message: string;
  actorUid?: string;
  correlationId?: string;
  createdAt: string;
}

export interface IntegrationConnectionSummary {
  apiVersion: 'v1';
  contractVersion?: string;
  jaystarblissApiConfigured: boolean;
  outboundApiConfigured?: boolean;
  inboundWebhookConfigured?: boolean;
  jaystarblissApiBaseHost: string | null;
  hmacSigningConfigured: boolean;
  hmacRotationSecretConfigured: boolean;
  outboundRotationConfigured?: boolean;
  inboundWebhookRotationConfigured?: boolean;
  outboundKeyConfigured?: boolean;
  outboundKeyId?: string;
  outboundKeyIdPrevious?: string;
  inboundKeyConfigured?: boolean;
  inboundKeyId?: string;
  inboundWebhookKeyIdPrevious?: string;
  inboundKeyIdStrict?: boolean;
  ssoStateSecretConfigured?: boolean;
  serviceId: string;
  ssoConfigured: boolean;
  firebaseAdminConfigured: boolean;
  cloudinaryConfigured: boolean;
  cloudinaryProjectPreset: string;
  cloudinaryProfilePreset: string;
  lastSchoolSyncAt: string | null;
  lastSchoolSyncStatus: string;
  lastSchoolSyncCount: number;
  lastSchoolSyncError?: string | null;
  lastSchoolSyncErrorAt?: string | null;
  schoolDirectoryStale?: boolean;
  lastWebhookReceivedAt: string | null;
  lastWebhookSuccessAt?: string | null;
  lastWebhookError?: string | null;
  lastWebhookErrorAt?: string | null;
  lastEntitlementCheckAt: string | null;
  lastEntitlementError?: string | null;
  lastEntitlementErrorAt?: string | null;
  lastVerifiedStudentAuthAt?: string | null;
  ssoConfirmedAt?: string | null;
  lastForwardAttemptAt: string | null;
  lastStatisticsServedAt: string | null;
  lastVerifiedCommunicationAt: string | null;
  failedWebhookCount?: number;
  failedEntitlementCount?: number;
  failedSchoolSyncCount?: number;
  failedDiagnosticsCount: number;
  healthStatus: 'connected' | 'configured_unverified' | 'degraded' | 'waiting_for_configuration';
}

export interface AffiliatedSchoolParticipationMetric {
  schoolId?: string;
  schoolName: string;
  builderCount: number;
  projectCount: number;
  officialAffiliated: boolean;
}

export interface CommunityStatisticsPayload {
  apiVersion: 'v1';
  generatedAt: string;
  metrics: {
    totalRegisteredBuilders: number;
    activeBuilders30d: number;
    activeBuildersWindowDays: number;
    activeBuildersDefinition: string;
    totalPublishedStudentProjects: number;
    totalApprovedShowcasedProjects: number;
    totalCommunityMessages: number;
    totalPublicReactions: number;
    totalPublicComments: number;
    affiliatedSchoolParticipation: AffiliatedSchoolParticipationMetric[];
    trends: {
      last7Days: {
        newBuilders: number;
        publishedProjects: number;
      };
      last30Days: {
        newBuilders: number;
        publishedProjects: number;
      };
    };
  };
}

export type CloudinaryUploadPurpose = 'student_project' | 'profile_media' | 'hub_cover';

export interface StudentEntitlementCheckResponse {
  authenticated: boolean;
  uid: string;
  isAdmin: boolean;
  linkedToJaystarbliss: boolean;
  jaystarblissStudentId?: string;
  identityStatus: StudentEntitlementState | 'unlinked';
  canPublishStudentContent: boolean;
  privateHubAccess: boolean;
  checkedAt: string;
  source: 'jaystarbliss_live' | 'admin_override' | 'unlinked' | 'configuration_required';
  message: string;
}

export const SHOWCASE_FORWARD_STATUS_LABELS: Record<ShowcaseForwardStatus, string> = {
  pending_review: 'Pending Review',
  under_review: 'Under Review',
  changes_requested: 'Changes Requested',
  approved: 'Approved',
  published: 'Published on Jaystarbliss',
  rejected: 'Not Selected',
};
