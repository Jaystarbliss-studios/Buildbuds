import React, { useEffect, useState } from 'react';
import {
  X,
  Link2,
  Unlink,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import type { BuilderProfile } from '../firebase.ts';
import type {
  JaystarblissIdentityLink,
  OfficialAffiliatedSchool,
} from '../types/ecosystem.ts';
import {
  adminLinkStudentIdentity,
  adminUnlinkStudentIdentity,
} from '../utils/ecosystemClient.ts';
import { VerifiedAvatarFrame } from './MentionAndEmotes.tsx';
import { resolveBuilderAvatarUrl } from '../utils/avatars.ts';

interface AdminLinkStudentModalProps {
  member: BuilderProfile | null;
  existingLink: JaystarblissIdentityLink | null;
  currentSchoolName: string;
  officialSchools: OfficialAffiliatedSchool[];
  onClose: () => void;
  onLinked: (link: JaystarblissIdentityLink, message: string) => void;
  onUnlinked: (uid: string, message: string) => void;
}

export const AdminLinkStudentModal: React.FC<AdminLinkStudentModalProps> = ({
  member,
  existingLink,
  currentSchoolName,
  officialSchools,
  onClose,
  onLinked,
  onUnlinked,
}) => {
  const [jaystarblissStudentId, setJaystarblissStudentId] = useState('');
  const [selectedSchoolId, setSelectedSchoolId] = useState('');
  const [grantPrivateHubAccess, setGrantPrivateHubAccess] = useState(true);
  const [verifyWithJaystarbliss, setVerifyWithJaystarbliss] = useState(true);
  const [replaceExistingLink, setReplaceExistingLink] = useState(false);
  const [revokeOnUnlink, setRevokeOnUnlink] = useState(false);
  const [adminNote, setAdminNote] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isUnlinking, setIsUnlinking] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeSchools = officialSchools.filter((s) => s.affiliationStatus === 'active');

  useEffect(() => {
    if (!member) return;
    setJaystarblissStudentId(existingLink?.jaystarblissStudentId || '');
    const matchedSchool =
      activeSchools.find((s) => s.id === existingLink?.schoolId) ||
      activeSchools.find(
        (s) =>
          s.name.toLowerCase() ===
          (existingLink?.schoolName || currentSchoolName || '').toLowerCase()
      );
    setSelectedSchoolId(matchedSchool?.id || '');
    setGrantPrivateHubAccess(existingLink ? existingLink.privateHubAccess : true);
    setVerifyWithJaystarbliss(true);
    setReplaceExistingLink(Boolean(existingLink));
    setRevokeOnUnlink(false);
    setAdminNote(existingLink?.adminNote || '');
    setConfirmUnlink(false);
    setError(null);
  }, [member?.uid, existingLink?.jaystarblissStudentId]);

  if (!member) return null;

  const isReplacingDifferentId = Boolean(
    existingLink?.jaystarblissStudentId &&
      jaystarblissStudentId.trim() &&
      existingLink.jaystarblissStudentId !== jaystarblissStudentId.trim()
  );

  const handleSubmitLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanStudentId = jaystarblissStudentId.trim();
    if (!cleanStudentId) {
      setError('Enter the student’s official Jaystarbliss Studios Student ID.');
      return;
    }

    const chosenSchool = activeSchools.find((s) => s.id === selectedSchoolId);

    setIsSubmitting(true);
    try {
      const result = await adminLinkStudentIdentity({
        targetUid: member.uid,
        jaystarblissStudentId: cleanStudentId,
        schoolId: chosenSchool?.id || existingLink?.schoolId || undefined,
        schoolName: chosenSchool?.name || existingLink?.schoolName || currentSchoolName || undefined,
        grantPrivateHubAccess,
        verifyWithJaystarbliss,
        allowManualFallback: true,
        replaceExistingLink: isReplacingDifferentId ? replaceExistingLink : true,
        adminNote: adminNote.trim() || undefined,
      });

      const summary = result.verificationNote
        ? `${result.message} ${result.verificationNote}`
        : result.message;
      onLinked(result.identityLink, summary);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not link this student account to Jaystarbliss Studios.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUnlink = async () => {
    setError(null);
    setIsUnlinking(true);
    try {
      const result = await adminUnlinkStudentIdentity({
        targetUid: member.uid,
        revokePrivateHubAccess: revokeOnUnlink,
        adminNote: adminNote.trim() || undefined,
      });
      onUnlinked(member.uid, result.message);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not unlink this account from Jaystarbliss Studios.'
      );
    } finally {
      setIsUnlinking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-link-student-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-white/15 bg-[#13161E] text-white overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#FFF025] text-black flex items-center justify-center shrink-0">
              <Link2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="admin-link-student-title" className="text-sm font-bold text-white truncate">
                {existingLink
                  ? 'Manage Jaystarbliss Account Link'
                  : 'Link Existing Student to Jaystarbliss Studios'}
              </h2>
              <p className="text-[11px] text-white/55 truncate">
                Bind a Build Buds account 1-to-1 with an official Jaystarbliss Student ID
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

        <form onSubmit={handleSubmitLink} className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
          {/* Selected Account Summary */}
          <div className="p-3.5 rounded-lg border border-white/10 bg-[#0D0F14] flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <VerifiedAvatarFrame
                src={resolveBuilderAvatarUrl(member.avatarUrl, member.uid)}
                alt={member.displayName}
                isVerified={Boolean(member.isApprovedStudent || existingLink?.privateHubAccess)}
                sizeClass="w-9 h-9"
              />
              <div className="min-w-0">
                <div className="text-xs font-bold text-white truncate">{member.displayName}</div>
                <div className="text-[11px] text-white/50 font-mono truncate">UID: {member.uid}</div>
                {currentSchoolName && (
                  <div className="text-[11px] text-white/60 truncate">
                    Current School: {currentSchoolName}
                  </div>
                )}
              </div>
            </div>
            {existingLink ? (
              <span className="px-2 py-1 rounded bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 text-[10px] font-bold uppercase shrink-0">
                Linked
              </span>
            ) : (
              <span className="px-2 py-1 rounded bg-white/10 text-white/65 text-[10px] font-bold uppercase shrink-0">
                Unlinked
              </span>
            )}
          </div>

          {existingLink && (
            <div className="p-3 rounded-lg border border-emerald-400/25 bg-emerald-500/10 text-[11px] text-emerald-200 space-y-1">
              <div className="flex items-center gap-1.5 font-bold">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Currently linked to{' '}
                  <span className="font-mono text-white">{existingLink.jaystarblissStudentId}</span>
                </span>
              </div>
              <div className="text-emerald-200/80">
                Status: {existingLink.identityStatus} • Linked{' '}
                {existingLink.linkedAt ? new Date(existingLink.linkedAt).toLocaleDateString() : 'previously'}
                {existingLink.linkSource ? ` (${existingLink.linkSource.replace(/_/g, ' ')})` : ''}
              </div>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-lg border border-rose-500/40 bg-rose-500/10 text-xs text-rose-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Official Jaystarbliss Student ID */}
          <div className="space-y-1.5">
            <label
              htmlFor="jbs-student-id-input"
              className="block text-[11px] font-bold uppercase tracking-wider text-white/75"
            >
              Official Jaystarbliss Studios Student ID <span className="text-[#FFF025]">*</span>
            </label>
            <input
              id="jbs-student-id-input"
              type="text"
              required
              value={jaystarblissStudentId}
              onChange={(e) => setJaystarblissStudentId(e.target.value)}
              placeholder="e.g. stu_jbs_2026_001 or JBS-STU-0412"
              className="w-full px-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs font-mono text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
            />
            <p className="text-[11px] text-white/45">
              Must match the student’s unique ID in Jaystarbliss Studios. Each Student ID can only
              be linked to one Build Buds account.
            </p>
          </div>

          {/* Official Affiliated School */}
          <div className="space-y-1.5">
            <label
              htmlFor="jbs-school-select"
              className="block text-[11px] font-bold uppercase tracking-wider text-white/75"
            >
              Official Affiliated School (Optional)
            </label>
            <select
              id="jbs-school-select"
              value={selectedSchoolId}
              onChange={(e) => setSelectedSchoolId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs text-white focus:outline-none focus:border-[#FFF025]"
            >
              <option value="">
                Keep existing school ({currentSchoolName || 'None recorded'})
              </option>
              {activeSchools.map((sch) => (
                <option key={sch.id} value={sch.id}>
                  {sch.name}
                </option>
              ))}
            </select>
          </div>

          {/* Access & Verification Checkboxes */}
          <div className="space-y-2.5 p-3.5 rounded-lg border border-white/10 bg-[#0D0F14]">
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={grantPrivateHubAccess}
                onChange={(e) => setGrantPrivateHubAccess(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-[#FFF025]"
              />
              <div>
                <div className="text-xs font-semibold text-white">
                  Grant Private Student Hub Access
                </div>
                <div className="text-[11px] text-white/50">
                  Sets student status to approved and enables Private Hub chat, channels, and
                  publishing immediately.
                </div>
              </div>
            </label>

            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={verifyWithJaystarbliss}
                onChange={(e) => setVerifyWithJaystarbliss(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-[#FFF025]"
              />
              <div>
                <div className="text-xs font-semibold text-white">
                  Verify live against Jaystarbliss API when configured
                </div>
                <div className="text-[11px] text-white/50">
                  Automatically syncs school &amp; publicity consent from Jaystarbliss Studios and
                  blocks suspended accounts; falls back safely to Super Admin link if API is offline.
                </div>
              </div>
            </label>

            {isReplacingDifferentId && (
              <label className="flex items-start gap-2.5 cursor-pointer pt-1 border-t border-white/10">
                <input
                  type="checkbox"
                  checked={replaceExistingLink}
                  onChange={(e) => setReplaceExistingLink(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-[#FFF025]"
                />
                <div>
                  <div className="text-xs font-semibold text-[#FFF025]">
                    Replace existing Student ID ({existingLink?.jaystarblissStudentId})
                  </div>
                  <div className="text-[11px] text-white/55">
                    Removes the old reverse-index binding and links this account to the new ID.
                  </div>
                </div>
              </label>
            )}
          </div>

          {/* Admin Audit Note */}
          <div className="space-y-1.5">
            <label
              htmlFor="jbs-admin-note"
              className="block text-[11px] font-bold uppercase tracking-wider text-white/75"
            >
              Admin Audit Note (Optional)
            </label>
            <input
              id="jbs-admin-note"
              type="text"
              maxLength={300}
              value={adminNote}
              onChange={(e) => setAdminNote(e.target.value)}
              placeholder="e.g. Matched against Term 2 Jaystarbliss school roster"
              className="w-full px-3 py-2 rounded-lg border border-white/15 bg-[#0D0F14] text-xs text-white placeholder:text-white/35 focus:outline-none focus:border-[#FFF025]"
            />
          </div>

          {/* Primary Actions */}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-white/10">
            <button
              type="button"
              disabled={isSubmitting || isUnlinking}
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg border border-white/15 text-xs font-medium text-white/75 hover:text-white cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isUnlinking || (isReplacingDifferentId && !replaceExistingLink)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5" />
              )}
              <span>{existingLink ? 'Save Link Changes' : 'Link Student Account'}</span>
            </button>
          </div>

          {/* Unlink Section (when already linked) */}
          {existingLink && (
            <div className="pt-3 border-t border-white/10 space-y-2.5">
              {!confirmUnlink ? (
                <button
                  type="button"
                  onClick={() => setConfirmUnlink(true)}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-300 hover:text-rose-200 cursor-pointer"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  <span>Unlink Jaystarbliss Studios Student ID</span>
                </button>
              ) : (
                <div className="p-3.5 rounded-lg border border-rose-500/35 bg-rose-500/10 space-y-2.5">
                  <div className="text-xs font-bold text-rose-200">
                    Confirm unlink from {existingLink.jaystarblissStudentId}?
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer text-[11px] text-rose-100/90">
                    <input
                      type="checkbox"
                      checked={revokeOnUnlink}
                      onChange={(e) => setRevokeOnUnlink(e.target.checked)}
                      className="w-3.5 h-3.5 accent-rose-400"
                    />
                    <span>Also revoke Private Student Hub access for this account</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isUnlinking}
                      onClick={handleUnlink}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-rose-500 hover:bg-rose-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {isUnlinking && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>Confirm Unlink</span>
                    </button>
                    <button
                      type="button"
                      disabled={isUnlinking}
                      onClick={() => setConfirmUnlink(false)}
                      className="px-3 py-1.5 rounded border border-white/15 text-xs text-white/75 hover:text-white cursor-pointer"
                    >
                      Keep Linked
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
