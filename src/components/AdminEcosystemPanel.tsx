import React from 'react';
import {
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  Activity,
  Link2,
  Send,
  ShieldCheck,
  Database,
  Image as ImageIcon,
  UserCheck,
  Search,
} from 'lucide-react';
import type { BuilderProfile } from '../firebase.ts';
import {
  IDENTITY_LINK_STATUS_LABELS,
  SHOWCASE_FORWARD_STATUS_LABELS,
  type IdentityLinkLifecycleStatus,
  type IntegrationConnectionSummary,
  type IntegrationDiagnosticEvent,
  type JaystarblissIdentityLink,
  type JaystarblissIdentityLinkRequest,
  type JaystarblissShowcaseForward,
  type OfficialAffiliatedSchool,
  type ShowcaseForwardStatus,
} from '../types/ecosystem.ts';
import { adminRetryIdentityLinkRequest } from '../utils/ecosystemClient.ts';

interface AdminEcosystemPanelProps {
  connection: IntegrationConnectionSummary | null;
  officialSchools: OfficialAffiliatedSchool[];
  showcaseForwards: JaystarblissShowcaseForward[];
  identityLinkRequests: JaystarblissIdentityLinkRequest[];
  diagnostics: IntegrationDiagnosticEvent[];
  allUsers: BuilderProfile[];
  identityLinksMap: Record<string, JaystarblissIdentityLink>;
  isLoading: boolean;
  isSyncingSchools: boolean;
  isRefreshingStatuses: boolean;
  onReload: () => void;
  onSyncSchools: (mode: 'full' | 'incremental') => void;
  onRefreshForwardStatuses: (forwardId?: string) => void;
  onOpenPostsTab: () => void;
  onOpenMembersTab: () => void;
  onOpenLinkStudentModal: (member: BuilderProfile) => void;
  onFeedback?: (message: string, isError?: boolean) => void;
}

const STATUS_BADGE_STYLES: Record<ShowcaseForwardStatus, string> = {
  pending_review: 'bg-[#FFF025] text-black border-[#FFF025]',
  under_review: 'bg-sky-500/20 text-sky-300 border-sky-400/30',
  changes_requested: 'bg-amber-500/20 text-amber-300 border-amber-400/30',
  approved: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30',
  published: 'bg-[#B11469] text-white border-[#B11469]',
  rejected: 'bg-white/10 text-white/60 border-white/15',
};

function formatShortTime(iso?: string | null): string {
  if (!iso) return 'Not yet';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

const LINK_REQUEST_BADGE_STYLES: Record<IdentityLinkLifecycleStatus, string> = {
  DRAFT: 'bg-white/10 text-white/70 border-white/15',
  PENDING_JAYSTARBLISS_APPROVAL: 'bg-sky-500/20 text-sky-300 border-sky-400/30',
  ADDITIONAL_VERIFICATION_REQUESTED: 'bg-amber-500/20 text-amber-300 border-amber-400/30',
  APPROVED_SYNC_PENDING: 'bg-amber-500/20 text-amber-300 border-amber-400/30',
  ACTIVE: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30',
  REJECTED: 'bg-rose-500/20 text-rose-300 border-rose-400/30',
  SYNC_FAILED: 'bg-rose-500/25 text-rose-200 border-rose-400/40',
  REVOKED: 'bg-white/10 text-white/60 border-white/20',
};

export const AdminEcosystemPanel: React.FC<AdminEcosystemPanelProps> = ({
  connection,
  officialSchools,
  showcaseForwards,
  identityLinkRequests,
  diagnostics,
  allUsers,
  identityLinksMap,
  isLoading,
  isSyncingSchools,
  isRefreshingStatuses,
  onReload,
  onSyncSchools,
  onRefreshForwardStatuses,
  onOpenPostsTab,
  onOpenMembersTab,
  onOpenLinkStudentModal,
  onFeedback,
}) => {
  const [quickLinkSearch, setQuickLinkSearch] = React.useState('');
  const [retryingRequestId, setRetryingRequestId] = React.useState<string | null>(null);
  const statusCounts: Record<ShowcaseForwardStatus, number> = {
    pending_review: 0,
    under_review: 0,
    changes_requested: 0,
    approved: 0,
    published: 0,
    rejected: 0,
  };
  for (const fwd of showcaseForwards) {
    if (fwd.status in statusCounts) {
      statusCounts[fwd.status] += 1;
    }
  }

  const activeOfficialSchools = officialSchools.filter((s) => s.affiliationStatus === 'active');
  const suspendedOfficialSchools = officialSchools.filter(
    (s) => s.affiliationStatus === 'suspended'
  );
  const deaffiliatedOfficialSchools = officialSchools.filter(
    (s) => s.affiliationStatus === 'deaffiliated'
  );

  const activeLinkedCount =
    connection?.activeIdentityLinkCount ??
    allUsers.filter((u) => {
      const link = identityLinksMap[u.uid];
      return (
        link &&
        (!link.linkStatus || link.linkStatus === 'ACTIVE') &&
        link.linkSource !== 'admin_manual_link' &&
        link.identityStatus !== 'suspended_or_revoked'
      );
    }).length;
  const revokedLinkedCount =
    connection?.revokedIdentityLinkCount ??
    Object.values(identityLinksMap).filter(
      (l) => l.linkStatus === 'REVOKED' || l.identityStatus === 'suspended_or_revoked'
    ).length;
  const pendingLinkRequestsCount =
    connection?.pendingIdentityLinkCount ??
    identityLinkRequests.filter((r) => r.status === 'PENDING_JAYSTARBLISS_APPROVAL').length;
  const approvedSyncPendingCount =
    connection?.approvedSyncPendingCount ??
    identityLinkRequests.filter((r) => r.status === 'APPROVED_SYNC_PENDING').length;
  const syncFailedCount =
    connection?.syncFailedIdentityLinkCount ??
    identityLinkRequests.filter((r) => r.status === 'SYNC_FAILED').length;

  const handleRetrySyncRequest = async (reqItem: JaystarblissIdentityLinkRequest) => {
    setRetryingRequestId(reqItem.id);
    try {
      const result = await adminRetryIdentityLinkRequest(reqItem.id);
      onFeedback?.(
        result.message || `Retried request ${reqItem.id} (status: ${result.request.status}).`,
        false
      );
      onReload();
    } catch (err) {
      onFeedback?.(
        err instanceof Error ? err.message : 'Failed to retry identity link sync.',
        true
      );
    } finally {
      setRetryingRequestId(null);
    }
  };

  const quickLinkMatches = React.useMemo(() => {
    const q = quickLinkSearch.trim().toLowerCase();
    const list = allUsers.filter((u) => {
      if (!q) return true;
      const link = identityLinksMap[u.uid];
      const hay = `${u.displayName || ''} ${u.uid} ${u.schoolName || ''} ${
        link?.jaystarblissStudentId || ''
      }`.toLowerCase();
      return hay.includes(q);
    });
    // Show unlinked accounts first so admins can link existing students quickly
    return list
      .sort((a, b) => Number(Boolean(identityLinksMap[a.uid])) - Number(Boolean(identityLinksMap[b.uid])))
      .slice(0, 8);
  }, [allUsers, identityLinksMap, quickLinkSearch]);

  const hasIntegrationAlerts = Boolean(
    connection?.schoolDirectoryStale ||
      connection?.lastSchoolSyncError ||
      connection?.lastWebhookError ||
      connection?.lastEntitlementError ||
      connection?.lastSsoError ||
      connection?.lastIdentitySyncError ||
      syncFailedCount > 0 ||
      (connection?.failedWebhookCount || 0) > 0 ||
      (connection?.failedEntitlementCount || 0) > 0 ||
      (connection?.failedSsoCount || 0) > 0 ||
      (connection?.failedIdentitySyncCount || 0) > 0 ||
      (connection?.failedSchoolSyncCount || 0) > 0
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-bold text-white flex items-center gap-2">
            <span>Jaystarbliss Studios Ecosystem Integration</span>
            <span className="px-2 py-0.5 rounded bg-[#B11469] text-white text-[10px] font-bold uppercase tracking-wider">
              API {connection?.apiVersion || 'v1'} • {connection?.contractVersion || 'v1.1'}
            </span>
          </h1>
          <p className="text-xs text-white/55 mt-0.5">
            Monitor Jaystarbliss SSO, live Private Hub verification, official school directory sync,
            and Showcase forwarding status.
          </p>
        </div>

        <button
          type="button"
          onClick={onReload}
          disabled={isLoading}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Refresh Panel</span>
        </button>
      </div>

      {/* SUBSECTION 1: JAYSTARBLISS CONNECTION */}
      <section className="rounded-xl border border-white/10 bg-[#13161E] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-[#FFF025]" />
            <h2 className="text-sm font-bold text-white">1. Jaystarbliss Connection</h2>
          </div>
          <span
            className={`px-2.5 py-1 rounded text-[11px] font-bold uppercase tracking-wider ${
              connection?.healthStatus === 'connected'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
                : connection?.healthStatus === 'configured_unverified'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-400/30'
                  : connection?.healthStatus === 'degraded'
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-400/30'
                    : 'bg-white/10 text-white/75 border border-white/15'
            }`}
          >
            {connection?.healthStatus === 'connected'
              ? 'Connected (Verified)'
              : connection?.healthStatus === 'configured_unverified'
                ? 'Configured — Unverified'
                : connection?.healthStatus === 'degraded'
                  ? 'Degraded / Action Needed'
                  : 'Awaiting External Configuration'}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] space-y-1">
            <div className="text-[11px] text-white/50 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[#FFF025]" />
              <span>SSO &amp; HMAC {connection?.contractVersion || 'v1.1'}</span>
            </div>
            <div className="text-xs font-bold text-white">
              {connection?.ssoConfigured
                ? `Configured (${connection.serviceId || 'build-buds'})`
                : 'Waiting for Directional JBS Keys / SSO Secret'}
            </div>
            <div className="text-[11px] text-white/45">
              Keys: Out <span className="font-mono">{connection?.outboundKeyId || 'jbs-bb-k1'}</span> •
              In <span className="font-mono">{connection?.inboundKeyId || 'jbs-wh-k1'}</span>
              {connection?.inboundKeyIdStrict ? ' (strict)' : ''}
            </div>
            <div className="text-[11px] text-white/45 truncate">
              SSO Auth: {formatShortTime(connection?.ssoConfirmedAt || connection?.lastVerifiedStudentAuthAt)}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] space-y-1">
            <div className="text-[11px] text-white/50 flex items-center gap-1.5">
              <Database className="w-3.5 h-3.5 text-[#B11469]" />
              <span>Private Hub Auth Gate</span>
            </div>
            <div className="text-xs font-bold text-white">
              {connection?.firebaseAdminConfigured
                ? 'Fail-Closed Server Enforcement'
                : 'Admin Key Required'}
            </div>
            <div className="text-[11px] text-white/45">
              Last check: {formatShortTime(connection?.lastEntitlementCheckAt)}
            </div>
            <div className="text-[11px] text-white/45">
              Host: {connection?.jaystarblissApiBaseHost || 'Not configured'}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] space-y-1">
            <div className="text-[11px] text-white/50 flex items-center justify-between gap-1.5">
              <span className="flex items-center gap-1.5">
                <CheckCircle2
                  className={`w-3.5 h-3.5 ${
                    connection?.schoolDirectoryStale ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                />
                <span>Official School Directory</span>
              </span>
              {connection?.schoolDirectoryStale && (
                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-400/30 text-[9px] font-bold uppercase">
                  Stale
                </span>
              )}
            </div>
            <div className="text-xs font-bold text-white tabular-nums">
              {activeOfficialSchools.length} active school
              {activeOfficialSchools.length === 1 ? '' : 's'}
            </div>
            <div className="text-[11px] text-white/45">
              {suspendedOfficialSchools.length > 0 || deaffiliatedOfficialSchools.length > 0
                ? `${suspendedOfficialSchools.length} suspended • ${deaffiliatedOfficialSchools.length} de-affiliated`
                : `Status: ${connection?.lastSchoolSyncStatus || 'never_synced'}`}
            </div>
            <div className="text-[11px] text-white/45">
              Last sync: {formatShortTime(connection?.lastSchoolSyncAt)}
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] space-y-1">
            <div className="text-[11px] text-white/50 flex items-center gap-1.5">
              <ImageIcon className="w-3.5 h-3.5 text-[#C15D00]" />
              <span>Shared Cloudinary Presets</span>
            </div>
            <div className="text-xs font-bold text-white">
              {connection?.cloudinaryConfigured ? 'Signed Uploads Active' : 'Credentials Needed'}
            </div>
            <div className="text-[11px] text-white/45 truncate">
              {connection?.cloudinaryProjectPreset || 'bb-student-projects-signed'}
            </div>
            <div className="text-[11px] text-white/45 truncate">
              {connection?.cloudinaryProfilePreset || 'bb-profiles-signed'}
            </div>
          </div>
        </div>

        {/* 11-State Operational Health Breakdown (zero raw secrets or student PII) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2 text-center">
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-sky-300 tabular-nums">
              {pendingLinkRequestsCount}
            </div>
            <div className="text-[10px] font-semibold text-white/55">Awaiting JBS</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-amber-300 tabular-nums">
              {approvedSyncPendingCount}
            </div>
            <div className="text-[10px] font-semibold text-white/55">Approved Syncing</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-rose-300 tabular-nums">{syncFailedCount}</div>
            <div className="text-[10px] font-semibold text-white/55">Sync Failed</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-emerald-300 tabular-nums">
              {activeLinkedCount}
            </div>
            <div className="text-[10px] font-semibold text-white/55">Active Links</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-white/65 tabular-nums">
              {revokedLinkedCount}
            </div>
            <div className="text-[10px] font-semibold text-white/55">Revoked Links</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-rose-300 tabular-nums">
              {connection?.failedSsoCount || 0}
            </div>
            <div className="text-[10px] font-semibold text-white/55">SSO Failures</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-rose-300 tabular-nums">
              {connection?.failedWebhookCount || 0}
            </div>
            <div className="text-[10px] font-semibold text-white/55">Webhook Failures</div>
          </div>
          <div className="p-2.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <div className="text-base font-black text-rose-300 tabular-nums">
              {connection?.failedEntitlementCount || 0}
            </div>
            <div className="text-[10px] font-semibold text-white/55">Entitlement Fails</div>
          </div>
        </div>

        {hasIntegrationAlerts && (
          <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 p-3.5 space-y-1.5 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-amber-200">
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span>Ecosystem Sync &amp; Verification Telemetry</span>
              </span>
              <div className="flex flex-wrap items-center gap-3 tabular-nums text-[10px]">
                <span>SSO fails: {connection?.failedSsoCount || 0}</span>
                <span>• Identity sync fails: {connection?.failedIdentitySyncCount || 0}</span>
                <span>• Webhook fails: {connection?.failedWebhookCount || 0}</span>
                <span>• Entitlement fails: {connection?.failedEntitlementCount || 0}</span>
                <span>• School sync fails: {connection?.failedSchoolSyncCount || 0}</span>
              </div>
            </div>
            {connection?.schoolDirectoryStale && (
              <div className="text-amber-100/90">
                Official school directory requires a fresh Jaystarbliss sync (missing schools,
                failed sync, or older than 24 hours).
              </div>
            )}
            {connection?.lastSsoError && (
              <div className="text-rose-200">
                SSO error ({formatShortTime(connection.lastSsoErrorAt)}): {connection.lastSsoError}
              </div>
            )}
            {connection?.lastIdentitySyncError && (
              <div className="text-rose-200">
                Identity sync error ({formatShortTime(connection.lastIdentitySyncErrorAt)}):{' '}
                {connection.lastIdentitySyncError}
              </div>
            )}
            {connection?.lastSchoolSyncError && (
              <div className="text-rose-200">
                School sync error ({formatShortTime(connection.lastSchoolSyncErrorAt)}):{' '}
                {connection.lastSchoolSyncError}
              </div>
            )}
            {connection?.lastWebhookError && (
              <div className="text-rose-200">
                Webhook error ({formatShortTime(connection.lastWebhookErrorAt)}):{' '}
                {connection.lastWebhookError}
              </div>
            )}
            {connection?.lastEntitlementError && (
              <div className="text-rose-200">
                Entitlement error ({formatShortTime(connection.lastEntitlementErrorAt)}):{' '}
                {connection.lastEntitlementError}
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={isSyncingSchools}
            onClick={() => onSyncSchools('full')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncingSchools ? 'animate-spin' : ''}`} />
            <span>Sync Official Schools (Full)</span>
          </button>
          <button
            type="button"
            disabled={isSyncingSchools}
            onClick={() => onSyncSchools('incremental')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            <span>Incremental Sync</span>
          </button>
          <div className="text-[11px] text-white/50 ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Verified Traffic: {formatShortTime(connection?.lastVerifiedCommunicationAt)}</span>
            <span>
              • Webhook OK:{' '}
              {formatShortTime(
                connection?.lastWebhookSuccessAt || connection?.lastWebhookReceivedAt
              )}
            </span>
            <span>• Stats Served: {formatShortTime(connection?.lastStatisticsServedAt)}</span>
            {typeof connection?.failedDiagnosticsCount === 'number' &&
              connection.failedDiagnosticsCount > 0 && (
                <span className="text-amber-300 font-semibold">
                  • {connection.failedDiagnosticsCount} diagnostic alert
                  {connection.failedDiagnosticsCount === 1 ? '' : 's'}
                </span>
              )}
          </div>
        </div>
      </section>

      {/* SUBSECTION 2: EXISTING STUDENT ACCOUNT LINKING */}
      <section className="rounded-xl border border-white/10 bg-[#13161E] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <UserCheck className="w-4 h-4 text-[#FFF025]" />
            <h2 className="text-sm font-bold text-white">
              2. Link Existing Student Accounts to Jaystarbliss Studios
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 rounded border border-white/15 bg-[#0D0F14] text-[11px] font-semibold text-white/80 tabular-nums">
              {activeLinkedCount} Active / {allUsers.length} Accounts
            </span>
            <button
              type="button"
              onClick={onOpenMembersTab}
              className="px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-white text-xs font-semibold cursor-pointer"
            >
              View All Members
            </button>
          </div>
        </div>

        <p className="text-xs text-white/60 leading-relaxed">
          Search any existing Build Buds account below to initiate a two-sided identity link request
          with Jaystarbliss Studios. Links activate only after Jaystarbliss confirms via signed
          webhook — preserving all existing messages, projects, and profile history.
        </p>

        {identityLinkRequests.length > 0 && (
          <div className="space-y-2">
            <div className="text-[11px] font-bold uppercase tracking-wider text-white/60">
              Identity Link &amp; Unlink Requests ({identityLinkRequests.length})
            </div>
            <div className="rounded-lg border border-white/10 bg-[#0D0F14] divide-y divide-white/10 max-h-64 overflow-y-auto">
              {identityLinkRequests.slice(0, 15).map((reqItem) => {
                const canRetry =
                  reqItem.status === 'SYNC_FAILED' ||
                  reqItem.status === 'PENDING_JAYSTARBLISS_APPROVAL' ||
                  reqItem.status === 'APPROVED_SYNC_PENDING';
                return (
                  <div
                    key={reqItem.id}
                    className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-white">
                          {reqItem.buildBudsDisplayName || reqItem.buildBudsUid}
                        </span>
                        <span className="font-mono text-[10px] text-[#FFF025]">
                          → {reqItem.jaystarblissStudentId}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-bold uppercase ${
                            LINK_REQUEST_BADGE_STYLES[reqItem.status] ||
                            LINK_REQUEST_BADGE_STYLES.DRAFT
                          }`}
                        >
                          {IDENTITY_LINK_STATUS_LABELS[reqItem.status] || reqItem.status}
                        </span>
                        {reqItem.requestType === 'unlink' && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 text-[10px] font-bold uppercase">
                            Unlink
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-white/45 flex flex-wrap gap-x-2">
                        <span className="font-mono">Req: {reqItem.id}</span>
                        <span>• Updated: {formatShortTime(reqItem.updatedAt)}</span>
                        {reqItem.retryCount > 0 && <span>• Retries: {reqItem.retryCount}</span>}
                      </div>
                      {reqItem.syncError && (
                        <div className="text-[11px] text-rose-300">{reqItem.syncError}</div>
                      )}
                      {reqItem.decisionReason && (
                        <div className="text-[11px] text-amber-200">
                          Reason: {reqItem.decisionReason}
                        </div>
                      )}
                    </div>

                    {canRetry && (
                      <button
                        type="button"
                        disabled={retryingRequestId === reqItem.id}
                        onClick={() => handleRetrySyncRequest(reqItem)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-400/30 bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${retryingRequestId === reqItem.id ? 'animate-spin' : ''}`}
                        />
                        <span>Retry Sync</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="relative max-w-md">
          <Search className="w-3.5 h-3.5 text-white/40 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={quickLinkSearch}
            onChange={(e) => setQuickLinkSearch(e.target.value)}
            placeholder="Search by builder name, school, UID, or JBS Student ID..."
            className="w-full pl-8 pr-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
          />
        </div>

        {quickLinkMatches.length === 0 ? (
          <div className="p-4 rounded-lg border border-white/10 bg-[#0D0F14] text-center text-xs text-white/50">
            No Build Buds accounts match &ldquo;{quickLinkSearch}&rdquo;.
          </div>
        ) : (
          <div className="rounded-lg border border-white/10 bg-[#0D0F14] divide-y divide-white/10">
            {quickLinkMatches.map((member) => {
              const link = identityLinksMap[member.uid];
              const isActive =
                link &&
                (!link.linkStatus || link.linkStatus === 'ACTIVE') &&
                link.linkSource !== 'admin_manual_link' &&
                link.identityStatus !== 'suspended_or_revoked';
              return (
                <div
                  key={member.uid}
                  className="p-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-white truncate">{member.displayName}</span>
                      {isActive && link ? (
                        <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 text-[10px] font-mono font-bold">
                          JBS: {link.jaystarblissStudentId}
                        </span>
                      ) : link ? (
                        <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400/30 text-rose-200 text-[10px] font-bold uppercase">
                          {link.linkStatus || link.identityStatus}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-white/10 text-white/60 text-[10px] font-bold uppercase">
                          Unlinked
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-white/50 truncate">
                      {member.schoolName || link?.schoolName || 'No school recorded'} •{' '}
                      <span className="font-mono">{member.uid.slice(0, 12)}…</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onOpenLinkStudentModal(member)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer shrink-0 ${
                      isActive
                        ? 'border border-white/15 bg-white/5 hover:bg-white/10 text-white'
                        : 'bg-[#FFF025] hover:bg-[#ffe500] text-black'
                    }`}
                  >
                    <Link2 className="w-3 h-3" />
                    <span>{isActive ? 'Manage JBS Link' : 'Request JBS Link'}</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* SUBSECTION 3: SHOWCASE FORWARDING */}
      <section className="rounded-xl border border-white/10 bg-[#13161E] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Send className="w-4 h-4 text-[#B11469]" />
            <h2 className="text-sm font-bold text-white">
              3. Showcase Forwarding (Editorial Review Queue)
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenPostsTab}
              className="px-3 py-1.5 rounded-lg bg-[#FFF025] text-black text-xs font-bold hover:bg-[#ffe500] cursor-pointer"
            >
              Forward a Published Project
            </button>
            <button
              type="button"
              disabled={isRefreshingStatuses || showcaseForwards.length === 0}
              onClick={() => onRefreshForwardStatuses()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-white text-xs font-semibold cursor-pointer disabled:opacity-40"
            >
              <RefreshCw className={`w-3 h-3 ${isRefreshingStatuses ? 'animate-spin' : ''}`} />
              <span>Sync Statuses</span>
            </button>
          </div>
        </div>

        {/* Counts by Jaystarbliss editorial status */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {(Object.keys(statusCounts) as ShowcaseForwardStatus[]).map((st) => (
            <div
              key={st}
              className="p-3 rounded-lg border border-white/10 bg-[#0D0F14] text-center"
            >
              <div className="text-lg font-black text-white tabular-nums">{statusCounts[st]}</div>
              <div className="text-[10px] font-semibold text-white/55 uppercase tracking-wide mt-0.5">
                {SHOWCASE_FORWARD_STATUS_LABELS[st]}
              </div>
            </div>
          ))}
        </div>

        <p className="text-[11px] text-white/50">
          Submission statuses are strictly read-only in Build Buds and updated exclusively by
          authenticated Jaystarbliss Studios API responses or signed webhooks.
        </p>

        {showcaseForwards.length === 0 ? (
          <div className="p-6 rounded-lg border border-white/10 bg-[#0D0F14] text-center text-xs text-white/50">
            No Build Buds student projects have been forwarded to Jaystarbliss Showcase yet. Open
            the <strong>Posts &amp; Moderation</strong> tab and click{' '}
            <strong>Forward to Jaystarbliss Showcase</strong> on any published project.
          </div>
        ) : (
          <div className="rounded-lg border border-white/10 bg-[#0D0F14] divide-y divide-white/10">
            {showcaseForwards.map((fwd) => (
              <div
                key={fwd.id}
                className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-white truncate">
                      {fwd.projectTitle}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded border text-[10px] font-bold uppercase ${
                        STATUS_BADGE_STYLES[fwd.status] || STATUS_BADGE_STYLES.pending_review
                      }`}
                    >
                      {SHOWCASE_FORWARD_STATUS_LABELS[fwd.status] || fwd.status}
                    </span>
                  </div>
                  <div className="text-[11px] text-white/60 flex flex-wrap gap-x-2 gap-y-0.5">
                    <span>Creator: {fwd.approvedDisplayName}</span>
                    {fwd.schoolName && <span>• {fwd.schoolName}</span>}
                    <span>• Submitted: {formatShortTime(fwd.submittedAt)}</span>
                    <span>• Updated: {formatShortTime(fwd.lastStatusSyncAt)}</span>
                  </div>
                  {fwd.reviewerResponse && (
                    <div className="text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-400/20 rounded px-2.5 py-1.5 mt-1">
                      Jaystarbliss Reviewer Note: {fwd.reviewerResponse}
                    </div>
                  )}
                  {fwd.publishedUrl && (
                    <a
                      href={fwd.publishedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] font-bold text-[#FFF025] hover:underline pt-0.5"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>
                        View Published Feature{' '}
                        {fwd.publishedAt ? `(${formatShortTime(fwd.publishedAt)})` : ''}
                      </span>
                    </a>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isRefreshingStatuses}
                    onClick={() => onRefreshForwardStatuses(fwd.id)}
                    className="px-2.5 py-1.5 rounded border border-white/15 bg-white/5 hover:bg-white/10 text-[11px] font-semibold text-white/80 cursor-pointer disabled:opacity-40"
                  >
                    Refresh
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* SUBSECTION 4: INTEGRATION DIAGNOSTICS */}
      <section className="rounded-xl border border-white/10 bg-[#13161E] p-5 space-y-4">
        <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#C15D00]" />
            <h2 className="text-sm font-bold text-white">4. Integration Diagnostics</h2>
          </div>
          <span className="text-[11px] text-white/50 tabular-nums">
            Showing {diagnostics.length} recent event{diagnostics.length === 1 ? '' : 's'}
          </span>
        </div>

        {diagnostics.length === 0 ? (
          <div className="p-6 rounded-lg border border-white/10 bg-[#0D0F14] text-center text-xs text-white/50">
            No integration diagnostic events recorded yet. Sync events, SSO exchanges, entitlement
            checks, webhooks, and signed Cloudinary diagnostics will appear here automatically.
          </div>
        ) : (
          <div className="rounded-lg border border-white/10 bg-[#0D0F14] divide-y divide-white/10 max-h-96 overflow-y-auto">
            {diagnostics.map((evt) => (
              <div
                key={evt.id}
                className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                        evt.status === 'success'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : evt.status === 'denied'
                            ? 'bg-amber-500/20 text-amber-300'
                            : evt.status === 'not_configured'
                              ? 'bg-white/10 text-white/70'
                              : 'bg-rose-500/20 text-rose-300'
                      }`}
                    >
                      {evt.status}
                    </span>
                    <span className="font-mono text-[11px] text-[#FFF025]">
                      {evt.category}:{evt.action}
                    </span>
                    {evt.httpStatus && (
                      <span className="text-[10px] text-white/45 font-mono">
                        HTTP {evt.httpStatus}
                      </span>
                    )}
                    {typeof evt.retryCount === 'number' && evt.retryCount > 0 && (
                      <span className="text-[10px] text-amber-300 font-mono">
                        retries: {evt.retryCount}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-white/75">{evt.message}</div>
                </div>
                <div className="text-[10px] text-white/45 tabular-nums shrink-0 flex items-center gap-1">
                  {evt.status === 'failed' && (
                    <AlertTriangle className="w-3 h-3 text-rose-400 shrink-0" />
                  )}
                  <span>{formatShortTime(evt.createdAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
