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

export type IdentityLinkLifecycleStatus =
  | 'DRAFT'
  | 'PENDING_JAYSTARBLISS_APPROVAL'
  | 'APPROVED_SYNC_PENDING'
  | 'ADDITIONAL_VERIFICATION_REQUESTED'
  | 'ACTIVE'
  | 'REJECTED'
  | 'SYNC_FAILED'
  | 'REVOKED';

export interface JaystarblissIdentityLink {
  buildBudsUid: string;
  jaystarblissStudentId: string;
  verifiedAt: string;
  linkStatus?: IdentityLinkLifecycleStatus;
  linkRequestId?: string;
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
  lastSsoAuthAt?: string;
  approvedByJaystarblissAt?: string;
  revokedAt?: string;
  revocationReason?: string;
  linkSource?:
    | 'jaystarbliss_sso'
    | 'jaystarbliss_approved_link'
    | 'admin_verified_jaystarbliss'
    | 'admin_manual_link';
  linkedByAdminUid?: string;
  linkedByAdminEmail?: string;
  adminNote?: string;
  linkedAt: string;
  updatedAt: string;
}

export interface JaystarblissIdentityLinkRequest {
  id: string;
  idempotencyKey: string;
  requestType: 'link' | 'unlink';
  status: IdentityLinkLifecycleStatus;
  buildBudsUid: string;
  buildBudsDisplayName?: string;
  buildBudsEmailMasked?: string;
  jaystarblissStudentId: string;
  jaystarblissStudentName?: string;
  jaystarblissSchoolId?: string;
  jaystarblissSchoolName?: string;
  jaystarblissEmailMasked?: string;
  externalRequestId?: string;
  requestedByAdminUid: string;
  requestedByAdminEmail: string;
  adminNote?: string;
  decisionReason?: string;
  syncError?: string;
  retryCount: number;
  requestedAt: string;
  decidedAt?: string;
  activatedAt?: string;
  revokedAt?: string;
  updatedAt: string;
}

export interface JaystarblissStudentSearchResult {
  jaystarblissStudentId: string;
  fullName: string;
  schoolId?: string;
  schoolName?: string;
  maskedEmail?: string;
  verificationStatus: string;
  identityStatus?: StudentEntitlementState;
  alreadyLinked?: boolean;
  alreadyLinkedToBuildBudsUid?: string | null;
}

export interface JaystarblissStudentSearchResponse {
  results: JaystarblissStudentSearchResult[];
  requiresAdditionalVerification: boolean;
  warningMessage?: string;
  source: 'jaystarbliss_live' | 'not_configured';
}

export type IncomingShareDestinationType = 'channel' | 'group' | 'community_feed';

export interface ShareDestinationOption {
  destinationType: IncomingShareDestinationType;
  destinationId: string;
  label: string;
  description?: string;
  channelId?: string;
  isPrivate: boolean;
}

export interface IncomingShareRecord {
  id: string;
  idempotencyKey: string;
  sourceSystem: 'jaystarbliss-studios';
  sourceSubmissionId: string;
  sourceProjectUrl?: string;
  jaystarblissStudentId: string;
  buildBudsUid: string;
  destinationType: IncomingShareDestinationType;
  destinationId: string;
  destinationUrl: string;
  createdRecordId: string;
  createdCollection: 'messages' | 'publicPosts';
  title: string;
  createdAt: string;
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
  | 'identity_link.approved'
  | 'identity_link.rejected'
  | 'identity_link.verification_requested'
  | 'identity_link.revoked'
  | 'identity_link.unlinked'
  // Legacy event names accepted during the cross-deployment transition.
  | 'student.identity_link_approved'
  | 'student.identity_link_revoked'
  | 'showcase.status_updated';

export interface CanonicalWebhookEnvelope<TPayload = Record<string, unknown>> {
  apiVersion: 'v1';
  eventId: string;
  idempotencyKey?: string;
  sourceSystem?: 'jaystarbliss-studios';
  targetApp?: 'build-buds';
  eventType: EcosystemWebhookEventType;
  entityType?: 'school' | 'student' | 'showcase' | 'identity_link';
  entityId?: string;
  occurredAt: string;
  payload: TPayload;
}

export type IntegrationDiagnosticCategory =
  | 'sso'
  | 'entitlement'
  | 'identity_link'
  | 'incoming_share'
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
  lastSsoError?: string | null;
  lastSsoErrorAt?: string | null;
  lastIdentitySyncError?: string | null;
  lastIdentitySyncErrorAt?: string | null;
  lastVerifiedStudentAuthAt?: string | null;
  ssoConfirmedAt?: string | null;
  lastForwardAttemptAt: string | null;
  lastStatisticsServedAt: string | null;
  lastVerifiedCommunicationAt: string | null;
  failedWebhookCount?: number;
  failedEntitlementCount?: number;
  failedSchoolSyncCount?: number;
  failedSsoCount?: number;
  failedIdentitySyncCount?: number;
  pendingIdentityLinkCount?: number;
  approvedSyncPendingCount?: number;
  syncFailedIdentityLinkCount?: number;
  activeIdentityLinkCount?: number;
  revokedIdentityLinkCount?: number;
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

export const IDENTITY_LINK_STATUS_LABELS: Record<IdentityLinkLifecycleStatus, string> = {
  DRAFT: 'Draft',
  PENDING_JAYSTARBLISS_APPROVAL: 'Awaiting Jaystarbliss Approval',
  ADDITIONAL_VERIFICATION_REQUESTED: 'Additional Verification Requested',
  APPROVED_SYNC_PENDING: 'Approved (Sync Pending)',
  ACTIVE: 'Active Linked',
  REJECTED: 'Rejected by Jaystarbliss',
  SYNC_FAILED: 'Sync Failed (Retryable)',
  REVOKED: 'Revoked / Unlinked',
};
