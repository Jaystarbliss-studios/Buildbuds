import React, { useState } from 'react';
import { X, Send, ShieldCheck, AlertCircle, Image as ImageIcon, CheckCircle2 } from 'lucide-react';
import type { PublicPost } from '../types/community.ts';
import type { JaystarblissShowcaseForward } from '../types/ecosystem.ts';
import { getCloudinaryResponsiveUrl } from '../utils/communityService.ts';
import { adminForwardProjectToJaystarbliss } from '../utils/ecosystemClient.ts';

interface ForwardToJaystarblissModalProps {
  post: PublicPost | null;
  schoolName?: string;
  onClose: () => void;
  onForwarded: (forward: JaystarblissShowcaseForward, message: string) => void;
}

export const ForwardToJaystarblissModal: React.FC<ForwardToJaystarblissModalProps> = ({
  post,
  schoolName,
  onClose,
  onForwarded,
}) => {
  const [editorialNote, setEditorialNote] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!post) return null;

  const mediaAssets = (post.media || []).filter(
    (m) => m.publicId && m.secureUrl?.startsWith('https://res.cloudinary.com/')
  );

  const handleConfirmForward = async () => {
    setError(null);
    setIsSubmitting(true);
    try {
      const result = await adminForwardProjectToJaystarbliss(post.id, editorialNote);
      onForwarded(result.forward, result.message);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not forward project to Jaystarbliss Showcase.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="forward-jbs-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto"
    >
      <div className="relative w-full max-w-xl rounded-3xl border-3 border-black bg-white text-black brand-shadow p-6 sm:p-7 my-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4 border-b-2 border-black/10 pb-4 mb-5">
          <div>
            <span className="inline-block px-2.5 py-0.5 rounded-lg border-2 border-black bg-[#FFF025] text-black text-[10px] font-black uppercase tracking-wider mb-1">
              Jaystarbliss Studios Showcase
            </span>
            <h2 id="forward-jbs-title" className="font-chewy text-2xl sm:text-3xl leading-tight">
              Forward to Jaystarbliss Showcase
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close forward modal"
            className="p-2 rounded-xl border-2 border-black bg-white hover:bg-[#FFF025] cursor-pointer"
          >
            <X className="w-4 h-4 stroke-[2.5]" />
          </button>
        </div>

        {error && (
          <div className="mb-4 p-3.5 rounded-xl bg-rose-50 border-2 border-rose-600 text-xs font-bold text-rose-800 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Submission Preview */}
        <div className="p-4 rounded-2xl border-2 border-black bg-[#FFFDF5] space-y-3 mb-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="px-2.5 py-0.5 rounded-lg bg-[#B11469] text-white text-[11px] font-black">
              {post.categoryName}
            </span>
            <span className="text-[11px] font-bold text-slate-600">
              Approved Display Name: <strong className="text-black">{post.authorName}</strong>
            </span>
          </div>

          <div>
            <h3 className="font-black text-base text-black">{post.title}</h3>
            <p className="text-xs text-slate-700 mt-1 line-clamp-3 leading-relaxed">
              {post.summary || post.body}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] pt-1 border-t border-black/10">
            <div>
              <span className="font-bold text-slate-500">School Reference:</span>{' '}
              <span className="font-black text-black">{schoolName || 'Synced from Jaystarbliss'}</span>
            </div>
            <div>
              <span className="font-bold text-slate-500">Cloudinary Assets Reused:</span>{' '}
              <span className="font-black text-emerald-700">{mediaAssets.length} asset(s)</span>
            </div>
          </div>

          {mediaAssets.length > 0 && (
            <div className="grid grid-cols-3 gap-2 pt-1">
              {mediaAssets.slice(0, 3).map((asset) => (
                <div
                  key={asset.publicId}
                  className="rounded-xl border-2 border-black overflow-hidden bg-slate-100 aspect-video relative"
                >
                  <img
                    src={getCloudinaryResponsiveUrl(asset.secureUrl, 'thumb')}
                    alt={post.title}
                    className="w-full h-full object-cover"
                  />
                  <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-white text-[9px] font-mono truncate max-w-[90%]">
                    {asset.publicId.split('/').pop()}
                  </span>
                </div>
              ))}
            </div>
          )}

          {mediaAssets.length === 0 && (
            <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-xs font-bold text-amber-900 flex items-center gap-2">
              <ImageIcon className="w-4 h-4 shrink-0" />
              <span>No Cloudinary asset reference found on this project.</span>
            </div>
          )}
        </div>

        {/* Optional Admin Editorial Note */}
        <div className="mb-4">
          <label
            htmlFor="jbs-editorial-note"
            className="block text-xs font-black uppercase tracking-wider text-slate-800 mb-1"
          >
            Optional Editorial Note for Jaystarbliss Review Team
          </label>
          <textarea
            id="jbs-editorial-note"
            rows={3}
            maxLength={1000}
            value={editorialNote}
            onChange={(e) => setEditorialNote(e.target.value)}
            placeholder="Highlight what makes this student build stand out (creativity, coding depth, school demo impact)..."
            className="w-full px-3.5 py-2.5 text-xs font-semibold rounded-xl border-2 border-black bg-white text-black focus:outline-none focus:ring-2 focus:ring-[#FFF025]"
          />
        </div>

        {/* Explicit Non-Auto-Publish Governance Notice */}
        <div className="p-3.5 rounded-xl bg-slate-50 border-2 border-black/15 text-xs text-slate-700 flex items-start gap-2.5 mb-5">
          <ShieldCheck className="w-4 h-4 text-[#B11469] shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-black text-black">Editorial Review Guarantee</div>
            <p className="leading-relaxed">
              Forwarding submits this project to Jaystarbliss Studios with status{' '}
              <strong>Pending Review</strong>. It will <strong>never auto-publish</strong> on the
              main website, re-upload media, or change the project&apos;s ownership or privacy inside
              Build Buds.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="px-4 py-2.5 rounded-xl border-2 border-black/20 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isSubmitting || mediaAssets.length === 0}
            onClick={handleConfirmForward}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black brand-shadow cursor-pointer disabled:opacity-50"
          >
            {isSubmitting ? (
              <>
                <CheckCircle2 className="w-4 h-4 animate-pulse" />
                <span>Forwarding...</span>
              </>
            ) : (
              <>
                <Send className="w-3.5 h-3.5 stroke-[2.5]" />
                <span>FORWARD TO JAYSTARBLISS SHOWCASE</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
