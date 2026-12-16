import React, { useEffect, useState } from 'react';
import {
  X,
  Link2,
  Unlink,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Search,
  RefreshCw,
  Clock,
} from 'lucide-react';
import type { BuilderProfile } from '../firebase.ts';
import {
  IDENTITY_LINK_STATUS_LABELS,
  type JaystarblissIdentityLink,
  type JaystarblissIdentityLinkRequest,
  type JaystarblissStudentSearchResult,
  type OfficialAffiliatedSchool,
} from '../types/ecosystem.ts';
import {
  adminRequestStudentIdentityLink,
  adminRequestStudentIdentityUnlink,
  adminRetryIdentityLinkRequest,
  adminSearchJaystarblissStudents,
} from '../utils/ecosystemClient.ts';
import { VerifiedAvatarFrame } from './MentionAndEmotes.tsx';
import { resolveBuilderAvatarUrl } from '../utils/avatars.ts';

interface AdminLinkStudentModalProps {
  member: BuilderProfile | null;
  existingLink: JaystarblissIdentityLink | null;
  latestRequest?: JaystarblissIdentityLinkRequest | null;
  currentSchoolName: string;
  officialSchools: OfficialAffiliatedSchool[];
  onClose: () => void;
  onRequestSubmitted: (request: JaystarblissIdentityLinkRequest, message: string) => void;
  onUnlinkRequested: (
    uid: string,
    request: JaystarblissIdentityLinkRequest,
    revoked: boolean,
    message: string
  ) => void;
}

export const AdminLinkStudentModal: React.FC<AdminLinkStudentModalProps> = ({
  member,
  existingLink,
  latestRequest = null,
  currentSchoolName,
  officialSchools,
  onClose,
  onRequestSubmitted,
  onUnlinkRequested,
}) => {
  // Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchBy, setSearchBy] = useState<'auto' | 'student_id' | 'name' | 'email' | 'school'>(
    'auto'
  );
  const [searchSchoolId, setSearchSchoolId] = useState('');
  const [searchResults, setSearchResults] = useState<JaystarblissStudentSearchResult[]>([]);
  const [requiresAdditionalVerification, setRequiresAdditionalVerification] = useState(false);
  const [searchWarning, setSearchWarning] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);

  // Selected candidate & confirmation state
  const [selectedCandidate, setSelectedCandidate] =
    useState<JaystarblissStudentSearchResult | null>(null);
  const [manualStudentId, setManualStudentId] = useState('');
  const [verifiedMatchChecked, setVerifiedMatchChecked] = useState(false);
  const [adminNote, setAdminNote] = useState('');

  // Action states
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isUnlinking, setIsUnlinking] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeSchools = officialSchools.filter((s) => s.affiliationStatus === 'active');

  const isActiveLink = Boolean(
    existingLink &&
      existingLink.jaystarblissStudentId &&
      existingLink.linkStatus !== 'REVOKED' &&
      existingLink.linkStatus !== 'REJECTED'
  );

  useEffect(() => {
    if (!member) return;
    setSearchQuery('');
    setSearchBy('auto');
    setSearchSchoolId('');
    setSearchResults([]);
    setRequiresAdditionalVerification(false);
    setSearchWarning(null);
    setHasSearched(false);
    setSelectedCandidate(null);
    setManualStudentId('');
    setVerifiedMatchChecked(false);
    setAdminNote('');
    setConfirmUnlink(false);
    setError(null);
  }, [member?.uid, existingLink?.jaystarblissStudentId]);

  if (!member) return null;

  const effectiveStudentId = selectedCandidate?.jaystarblissStudentId || manualStudentId.trim();

  const handleSearch = async () => {
    setError(null);
    setSearchWarning(null);
    if (searchQuery.trim().length < 2) {
      setError('Enter at least 2 characters (Student ID, name, email, or school) to search.');
      return;
    }

    setIsSearching(true);
    try {
      const res = await adminSearchJaystarblissStudents({
        query: searchQuery.trim(),
        searchBy,
        schoolId: searchSchoolId || undefined,
      });
      const safeList = Array.isArray(res?.results) ? res.results : [];
      setSearchResults(safeList);
      setRequiresAdditionalVerification(Boolean(res?.requiresAdditionalVerification));
      setSearchWarning(res?.warningMessage || null);
      setHasSearched(true);
      setSelectedCandidate(null);
      setVerifiedMatchChecked(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not search official Jaystarbliss student records.'
      );
    } finally {
      setIsSearching(false);
    }
  };

  const handleSubmitLinkRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!effectiveStudentId) {
      setError('Select an official Jaystarbliss student match or enter a verified Student ID.');
      return;
    }

    if (requiresAdditionalVerification && !verifiedMatchChecked) {
      setError(
        'Additional verification is required for this match. Confirm that the Student ID, school, and masked email belong to this builder before submitting.'
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await adminRequestStudentIdentityLink({
        buildBudsUid: member.uid,
        jaystarblissStudentId: effectiveStudentId,
        jaystarblissStudentName: selectedCandidate?.fullName,
        jaystarblissEmailMasked: selectedCandidate?.maskedEmail,
        schoolId: selectedCandidate?.schoolId || searchSchoolId || undefined,
        schoolName: selectedCandidate?.schoolName || currentSchoolName || undefined,
        adminNote: adminNote.trim() || undefined,
      });

      onRequestSubmitted(result.request, result.message);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not submit identity link request to Jaystarbliss Studios.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRetryRequest = async () => {
    if (!latestRequest) return;
    setError(null);
    setIsRetrying(true);
    try {
      const res = await adminRetryIdentityLinkRequest(latestRequest.id);
      onRequestSubmitted(res.request, res.message);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setIsRetrying(false);
    }
  };

  const handleRequestUnlink = async () => {
    setError(null);
    setIsUnlinking(true);
    try {
      const result = await adminRequestStudentIdentityUnlink({
        buildBudsUid: member.uid,
        reason: adminNote.trim() || 'Requested unlink from Build Buds Admin Control Center',
      });
      onUnlinkRequested(member.uid, result.request, result.revoked, result.message);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not submit authoritative unlink request to Jaystarbliss Studios.'
      );
    } finally {
      setIsUnlinking(false);
    }
  };

  const canRetryLatest = Boolean(
    latestRequest &&
      (latestRequest.status === 'SYNC_FAILED' ||
        latestRequest.status === 'PENDING_JAYSTARBLISS_APPROVAL')
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-link-student-title"
    >
      <div className="w-full max-w-xl rounded-xl border border-white/15 bg-[#13161E] text-white overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#FFF025] text-black flex items-center justify-center shrink-0">
              <Link2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="admin-link-student-title" className="text-sm font-bold text-white truncate">
                {isActiveLink
                  ? 'Manage Verified Jaystarbliss Link'
                  : 'Request Official Jaystarbliss Student Link'}
              </h2>
              <p className="text-[11px] text-white/55 truncate">
                Two-sided verification — links activate only after Jaystarbliss Super Admin approval
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-white/60 hover:text-white hover:bg-white/10 cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={handleSubmitLinkRequest}
          className="p-5 space-y-4 max-h-[82vh] overflow-y-auto"
        >
          {/* Selected Build Buds Account Summary */}
          <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <VerifiedAvatarFrame
                src={resolveBuilderAvatarUrl(member.avatarUrl, member.uid)}
                alt={member.displayName}
                isVerified={Boolean(isActiveLink && existingLink?.privateHubAccess)}
                sizeClass="w-9 h-9"
              />
              <div className="min-w-0">
                <div className="text-xs font-bold text-white truncate">{member.displayName}</div>
                <div className="text-[11px] text-white/50 font-mono truncate">UID: {member.uid}</div>
                {currentSchoolName && (
                  <div className="text-[11px] text-white/60 truncate">
                    School: {currentSchoolName}
                  </div>
                )}
              </div>
            </div>
            {isActiveLink ? (
              <span className="px-2 py-1 rounded bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 text-[10px] font-bold uppercase shrink-0">
                Active Link
              </span>
            ) : latestRequest ? (
              <span className="px-2 py-1 rounded bg-[#FFF025]/15 border border-[#FFF025]/35 text-[#FFF025] text-[10px] font-bold uppercase shrink-0">
                {IDENTITY_LINK_STATUS_LABELS[latestRequest.status] || latestRequest.status}
              </span>
            ) : (
              <span className="px-2 py-1 rounded bg-white/10 text-white/65 text-[10px] font-bold uppercase shrink-0">
                Unlinked
              </span>
            )}
          </div>

          {/* Governance Notice */}
          <div className="p-3 rounded-lg border border-white/10 bg-white/[0.03] text-[11px] text-white/75 leading-relaxed">
            <strong className="text-white">Preserves existing Build Buds history:</strong> The
            student keeps their existing UID, projects, posts, and messages. Private Hub entitlement
            is governed strictly by Jaystarbliss Studios and cannot be granted manually from Build
            Buds.
          </div>

          {/* Active Link Banner */}
          {isActiveLink && existingLink && (
            <div className="p-3.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 text-[11px] text-emerald-200 space-y-1.5">
              <div className="flex items-center gap-1.5 font-bold">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Actively linked to{' '}
                  <span className="font-mono text-white">{existingLink.jaystarblissStudentId}</span>
                </span>
              </div>
              <div className="text-emerald-200/85">
                Entitlement: <strong>{existingLink.identityStatus}</strong> • Private Hub:{' '}
                <strong>{existingLink.privateHubAccess ? 'Authorized' : 'Not Granted'}</strong>
              </div>
              <div className="text-emerald-200/70">
                Approved{' '}
                {existingLink.approvedByJaystarblissAt || existingLink.linkedAt
                  ? new Date(
                      existingLink.approvedByJaystarblissAt || existingLink.linkedAt
                    ).toLocaleString()
                  : 'by Jaystarbliss Studios'}
              </div>
            </div>
          )}

          {/* Latest Identity Link Request Status (Pending / Sync Failed / Rejected / Revoked) */}
          {latestRequest && (
            <div className="p-3.5 rounded-lg border border-white/15 bg-[#0D0F14] space-y-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-bold text-white">
                  <Clock className="w-3.5 h-3.5 text-[#FFF025]" />
                  <span>
                    Latest {latestRequest.requestType === 'unlink' ? 'Unlink' : 'Link'} Request (
                    {latestRequest.id})
                  </span>
                </div>
                <span className="px-2 py-0.5 rounded bg-white/10 text-[#FFF025] font-mono text-[10px]">
                  {latestRequest.status}
                </span>
              </div>
              <div className="text-white/70">
                Student ID:{' '}
                <span className="font-mono text-white">{latestRequest.jaystarblissStudentId}</span>{' '}
                • Requested {new Date(latestRequest.requestedAt).toLocaleString()}
              </div>
              {latestRequest.decisionReason && (
                <div className="text-rose-300">Decision note: {latestRequest.decisionReason}</div>
              )}
              {latestRequest.syncError && (
                <div className="text-amber-300">Sync error: {latestRequest.syncError}</div>
              )}
              {canRetryLatest && (
                <button
                  type="button"
                  disabled={isRetrying}
                  onClick={handleRetryRequest}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#FFF025] text-black text-[11px] font-bold cursor-pointer disabled:opacity-50"
                >
                  {isRetrying ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3" />
                  )}
                  <span>Retry Sync to Jaystarbliss</span>
                </button>
              )}
            </div>
          )}

          {error && (
            <div className="p-3 rounded-lg border border-rose-500/40 bg-rose-500/10 text-xs text-rose-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* New Link Request Workflow (only when account does not already hold an ACTIVE link) */}
          {!isActiveLink && (
            <>
              {/* Step 1: Search Official Jaystarbliss Student Records */}
              <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] space-y-3">
                <div className="text-[11px] font-bold uppercase tracking-wider text-white/80">
                  1. Search Official Jaystarbliss Student Directory
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    value={searchBy}
                    onChange={(e) =>
                      setSearchBy(
                        e.target.value as 'auto' | 'student_id' | 'name' | 'email' | 'school'
                      )
                    }
                    className="px-2.5 py-2 rounded-lg border border-white/15 bg-[#13161E] text-xs text-white focus:outline-none focus:border-[#FFF025]"
                  >
                    <option value="auto">Smart Search</option>
                    <option value="student_id">Official Student ID</option>
                    <option value="name">Full Name</option>
                    <option value="email">Registered Email</option>
                    <option value="school">School Name</option>
                  </select>
                  <select
                    value={searchSchoolId}
                    onChange={(e) => setSearchSchoolId(e.target.value)}
                    className="sm:col-span-2 px-2.5 py-2 rounded-lg border border-white/15 bg-[#13161E] text-xs text-white focus:outline-none focus:border-[#FFF025]"
                  >
                    <option value="">All Official Schools (Optional Filter)</option>
                    {activeSchools.map((sch) => (
                      <option key={sch.id} value={sch.id}>
                        {sch.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSearch();
                      }
                    }}
                    placeholder="Search by Student ID, full name, or registered email..."
                    className="flex-1 px-3 py-2 rounded-lg border border-white/15 bg-[#13161E] text-xs text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
                  />
                  <button
                    type="button"
                    disabled={isSearching}
                    onClick={() => void handleSearch()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#FFF025] text-black text-xs font-bold cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {isSearching ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>Search</span>
                  </button>
                </div>

                {searchWarning && (
                  <div className="p-2.5 rounded border border-amber-400/35 bg-amber-500/10 text-[11px] text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                    <span>{searchWarning}</span>
                  </div>
                )}

                {hasSearched && (!Array.isArray(searchResults) || searchResults.length === 0) && (
                  <div className="text-[11px] text-white/55">
                    No matching official Jaystarbliss student records found. Try searching by exact
                    Student ID.
                  </div>
                )}

                {Array.isArray(searchResults) && searchResults.length > 0 && (
                  <div className="space-y-1.5 max-h-44 overflow-y-auto">
                    {searchResults.map((cand) => {
                      const isSelected =
                        selectedCandidate?.jaystarblissStudentId === cand.jaystarblissStudentId;
                      const linkedElsewhere = Boolean(
                        cand.alreadyLinkedToBuildBudsUid &&
                          cand.alreadyLinkedToBuildBudsUid !== member.uid
                      );
                      return (
                        <button
                          key={cand.jaystarblissStudentId}
                          type="button"
                          disabled={linkedElsewhere}
                          onClick={() => {
                            setSelectedCandidate(cand);
                            setManualStudentId(cand.jaystarblissStudentId);
                            setVerifiedMatchChecked(false);
                          }}
                          className={`w-full text-left p-2.5 rounded-lg border text-xs transition-colors ${
                            linkedElsewhere
                              ? 'border-white/10 bg-white/[0.02] opacity-50 cursor-not-allowed'
                              : isSelected
                                ? 'border-[#FFF025] bg-[#FFF025]/10 cursor-pointer'
                                : 'border-white/10 bg-[#13161E] hover:border-white/30 cursor-pointer'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-white">{cand.fullName}</span>
                            <span className="font-mono text-[10px] text-[#FFF025]">
                              {cand.jaystarblissStudentId}
                            </span>
                          </div>
                          <div className="text-[11px] text-white/60 mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                            {cand.schoolName && <span>School: {cand.schoolName}</span>}
                            {cand.maskedEmail && <span>Email: {cand.maskedEmail}</span>}
                            <span>Status: {cand.verificationStatus}</span>
                          </div>
                          {linkedElsewhere && (
                            <div className="text-[10px] text-rose-300 mt-1">
                              Already linked to another Build Buds account (1-to-1 conflict).
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Step 2: Confirm Official Student ID */}
              <div className="space-y-1.5">
                <label
                  htmlFor="jbs-student-id-input"
                  className="block text-[11px] font-bold uppercase tracking-wider text-white/75"
                >
                  2. Selected Official Jaystarbliss Student ID <span className="text-[#FFF025]">*</span>
                </label>
                <input
                  id="jbs-student-id-input"
                  type="text"
                  required
                  value={manualStudentId}
                  onChange={(e) => {
                    setManualStudentId(e.target.value);
                    if (
                      selectedCandidate &&
                      e.target.value.trim() !== selectedCandidate.jaystarblissStudentId
                    ) {
                      setSelectedCandidate(null);
                    }
                  }}
                  placeholder="Select from search above or enter exact Student ID (e.g. stu_jbs_2026_001)"
                  className="w-full px-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs font-mono text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
                />
              </div>

              {requiresAdditionalVerification && effectiveStudentId && (
                <label className="flex items-start gap-2.5 p-3 rounded-lg border border-amber-400/35 bg-amber-500/10 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={verifiedMatchChecked}
                    onChange={(e) => setVerifiedMatchChecked(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-[#FFF025]"
                  />
                  <div className="text-[11px] text-amber-100 leading-relaxed">
                    I have verified additional identifying attributes (official Student ID{' '}
                    <span className="font-mono font-bold">{effectiveStudentId}</span>, school, and
                    masked email) and confirm this is not a name-only guess.
                  </div>
                </label>
              )}

              {/* Admin Audit Note */}
              <div className="space-y-1.5">
                <label
                  htmlFor="jbs-admin-note"
                  className="block text-[11px] font-bold uppercase tracking-wider text-white/75"
                >
                  Verification Note for Jaystarbliss Super Admin (Optional)
                </label>
                <input
                  id="jbs-admin-note"
                  type="text"
                  maxLength={300}
                  value={adminNote}
                  onChange={(e) => setAdminNote(e.target.value)}
                  placeholder="e.g. Existing Build Buds student matched to Term 2 Jaystarbliss roster"
                  className="w-full px-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
                />
              </div>

              {/* Submit Request Actions */}
              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-white/10">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={onClose}
                  className="px-3.5 py-2 rounded-lg border border-white/15 text-xs font-medium text-white/75 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isSubmitting ||
                    !effectiveStudentId ||
                    (requiresAdditionalVerification && !verifiedMatchChecked)
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-3.5 h-3.5" />
                  )}
                  <span>Submit for Jaystarbliss Approval</span>
                </button>
              </div>
            </>
          )}

          {/* Authoritative Unlink Request Section (when actively linked) */}
          {isActiveLink && existingLink && (
            <div className="pt-3 border-t border-white/10 space-y-2.5">
              <div className="space-y-1.5">
                <label
                  htmlFor="jbs-unlink-reason"
                  className="block text-[11px] font-bold uppercase tracking-wider text-white/75"
                >
                  Reason for Unlink / Revocation Request
                </label>
                <input
                  id="jbs-unlink-reason"
                  type="text"
                  maxLength={300}
                  value={adminNote}
                  onChange={(e) => setAdminNote(e.target.value)}
                  placeholder="e.g. Incorrect student mapping or student left programme"
                  className="w-full px-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
                />
              </div>

              {!confirmUnlink ? (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setConfirmUnlink(true)}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-300 hover:text-rose-200 cursor-pointer"
                  >
                    <Unlink className="w-3.5 h-3.5" />
                    <span>Request Authoritative Unlink from Jaystarbliss</span>
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-3.5 py-2 rounded-lg border border-white/15 text-xs font-medium text-white/75 hover:text-white cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              ) : (
                <div className="p-3.5 rounded-lg border border-rose-500/35 bg-rose-500/10 space-y-2.5">
                  <div className="text-xs font-bold text-rose-200">
                    Submit unlink request for {existingLink.jaystarblissStudentId}?
                  </div>
                  <p className="text-[11px] text-rose-100/85 leading-relaxed">
                    Build Buds sends an authoritative revocation request to Jaystarbliss Studios and
                    retains full audit history. The active mapping is revoked only upon Jaystarbliss
                    confirmation.
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isUnlinking}
                      onClick={() => void handleRequestUnlink()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-rose-500 hover:bg-rose-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {isUnlinking && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>Submit Unlink Request</span>
                    </button>
                    <button
                      type="button"
                      disabled={isUnlinking}
                      onClick={() => setConfirmUnlink(false)}
                      className="px-3 py-1.5 rounded border border-white/15 text-xs text-white/75 hover:text-white cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </form>
      </div>
    </div>
  );
};
