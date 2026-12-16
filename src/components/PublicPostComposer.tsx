import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Upload,
  Trash2,
  AlertCircle,
  CheckCircle2,
  Globe,
  Gamepad2,
  Code2,
  Save,
  Send,
  Image as ImageIcon,
} from 'lucide-react';
import { auth, BuilderProfile } from '../firebase.ts';
import {
  CloudinaryMediaItem,
  PostLinkPreview,
  PublicCategory,
  PublicPost,
  CommunityChallenge,
  DEFAULT_PUBLIC_CATEGORIES,
} from '../types/community.ts';
import { ProjectPreviewHero } from './ProjectPreviewHero.tsx';
import {
  validateCloudinaryUploadBatch,
  uploadImageToCloudinarySigned,
  deleteCloudinaryAsset,
  savePostDraftLocally,
  loadPostDraftLocally,
  savePublicPost,
  subscribeToCommunityChallenges,
  MAX_IMAGES_PER_POST,
  getCloudinaryResponsiveUrl,
} from '../utils/communityService.ts';
import { validatePublicShowcaseUrl } from '../utils/moderation.ts';
import { MentionAutocompletePopover, useMentionableUsers } from './MentionAndEmotes.tsx';
import { useTheme } from '../utils/themeContext.tsx';
import { fetchLiveStudentEntitlementStatus } from '../utils/ecosystemClient.ts';
import type { StudentEntitlementCheckResponse } from '../types/ecosystem.ts';

interface PublicPostComposerProps {
  isOpen: boolean;
  onClose: () => void;
  authorProfile: BuilderProfile;
  categories: PublicCategory[];
  editingPost?: PublicPost | null;
  requireReview?: boolean;
  onSaved: (post: PublicPost) => void;
}

export const PublicPostComposer: React.FC<PublicPostComposerProps> = ({
  isOpen,
  onClose,
  authorProfile,
  categories,
  editingPost,
  requireReview = false,
  onSaved,
}) => {
  const { isDark } = useTheme();
  const activeCategories =
    categories.filter((c) => c.isActive).length > 0
      ? categories.filter((c) => c.isActive)
      : DEFAULT_PUBLIC_CATEGORIES;

  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [body, setBody] = useState('');
  const [categoryId, setCategoryId] = useState(activeCategories[0]?.id || 'project-showcases');
  const [tagsInput, setTagsInput] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [gameUrl, setGameUrl] = useState('');
  const [githubUrl, setGithubUrl] = useState('');
  const [media, setMedia] = useState<CloudinaryMediaItem[]>([]);
  const [linkPreview, setLinkPreview] = useState<PostLinkPreview | undefined>(undefined);
  const [isFetchingPreview, setIsFetchingPreview] = useState(false);
  const [challenges, setChallenges] = useState<CommunityChallenge[]>([]);
  const [challengeId, setChallengeId] = useState('');
  const lastFetchedPreviewUrlRef = useRef<string>('');

  const [uploadingFiles, setUploadingFiles] = useState<
    Array<{ name: string; progress: number; error?: string }>
  >([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [entitlementState, setEntitlementState] = useState<StudentEntitlementCheckResponse | null>(
    null
  );
  const [isCheckingEntitlement, setIsCheckingEntitlement] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const directoryUsers = useMentionableUsers();
  const isModOrAdmin = authorProfile.role === 'admin' || authorProfile.role === 'moderator';
  const isGamePost = categoryId === 'games' || Boolean(gameUrl.trim());
  const gameUrlCheck = gameUrl.trim()
    ? validatePublicShowcaseUrl(gameUrl, { label: 'Game link', required: true })
    : null;
  const websiteUrlCheck = websiteUrl.trim()
    ? validatePublicShowcaseUrl(websiteUrl, { label: 'Live Website link', required: false })
    : null;

  useEffect(() => {
    const unsub = subscribeToCommunityChallenges((list) => {
      setChallenges(list.filter((c) => c.challengeStatus === 'active' || c.publishStatus === 'published'));
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMessage(null);
    setStatusBanner(null);

    if (authorProfile.role === 'admin') {
      setEntitlementState(null);
      setIsCheckingEntitlement(false);
    } else {
      let active = true;
      setIsCheckingEntitlement(true);
      fetchLiveStudentEntitlementStatus()
        .then((res) => {
          if (active) setEntitlementState(res);
        })
        .catch(() => {
          if (active) setEntitlementState(null);
        })
        .finally(() => {
          if (active) setIsCheckingEntitlement(false);
        });
      return () => {
        active = false;
      };
    }
  }, [isOpen, authorProfile.role, authorProfile.uid]);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMessage(null);
    setStatusBanner(null);

    if (editingPost) {
      setTitle(editingPost.title);
      setSummary(editingPost.summary);
      setBody(editingPost.body);
      setCategoryId(editingPost.categoryId);
      setTagsInput((editingPost.tags || []).join(', '));
      setWebsiteUrl(editingPost.websiteUrl || '');
      setGameUrl(editingPost.gameUrl || '');
      setGithubUrl(editingPost.githubUrl || '');
      setMedia(editingPost.media || []);
      setLinkPreview(editingPost.linkPreview);
      lastFetchedPreviewUrlRef.current = editingPost.linkPreview?.url || '';
      setChallengeId(editingPost.challengeId || '');
      return;
    }

    const savedDraft = loadPostDraftLocally(authorProfile.uid);
    if (savedDraft) {
      setTitle(savedDraft.title || '');
      setSummary(savedDraft.summary || '');
      setBody(savedDraft.body || '');
      setCategoryId(savedDraft.categoryId || activeCategories[0]?.id || 'project-showcases');
      setTagsInput(savedDraft.tagsInput || '');
      setWebsiteUrl(savedDraft.websiteUrl || '');
      setGameUrl(savedDraft.gameUrl || '');
      setGithubUrl(savedDraft.githubUrl || '');
      setMedia(savedDraft.media || []);
      setLinkPreview(undefined);
      lastFetchedPreviewUrlRef.current = '';
      setChallengeId(savedDraft.challengeId || '');
      if (savedDraft.title || savedDraft.body) {
        setStatusBanner('Restored your unsaved post draft automatically.');
      }
    } else {
      setTitle('');
      setSummary('');
      setBody('');
      setCategoryId(activeCategories[0]?.id || 'project-showcases');
      setTagsInput('');
      setWebsiteUrl('');
      setGameUrl('');
      setGithubUrl('');
      setMedia([]);
      setLinkPreview(undefined);
      lastFetchedPreviewUrlRef.current = '';
      setChallengeId('');
    }
  }, [isOpen, editingPost, authorProfile.uid]);

  // Automatically fetch a safe server-side preview once when a valid live project URL changes
  useEffect(() => {
    if (!isOpen) return;
    const candidateUrl =
      (gameUrlCheck?.valid && gameUrlCheck.normalizedUrl) ||
      (websiteUrlCheck?.valid && websiteUrlCheck.normalizedUrl) ||
      '';
    if (!candidateUrl) {
      setLinkPreview(undefined);
      lastFetchedPreviewUrlRef.current = '';
      return;
    }
    if (candidateUrl === lastFetchedPreviewUrlRef.current) {
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const user = auth.currentUser;
      if (!user) return;
      setIsFetchingPreview(true);
      try {
        const token = await user.getIdToken();
        const res = await fetch('/api/link-preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ url: candidateUrl }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as PostLinkPreview;
        if (!cancelled) {
          lastFetchedPreviewUrlRef.current = candidateUrl;
          setLinkPreview(data);
        }
      } catch {
        // Non-fatal; branded fallback preview card will still render cleanly
      } finally {
        if (!cancelled) setIsFetchingPreview(false);
      }
    }, 650);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, gameUrlCheck?.valid, gameUrlCheck?.normalizedUrl, websiteUrlCheck?.valid, websiteUrlCheck?.normalizedUrl]);

  // Auto-preserve draft locally whenever content changes so upload failures never lose user work
  useEffect(() => {
    if (!isOpen || editingPost) return;
    if (!title && !body && !summary && media.length === 0) return;
    savePostDraftLocally(authorProfile.uid, {
      title,
      summary,
      body,
      categoryId,
      tagsInput,
      websiteUrl,
      gameUrl,
      githubUrl,
      media,
      updatedAt: new Date().toISOString(),
    });
  }, [
    isOpen,
    editingPost,
    authorProfile.uid,
    title,
    summary,
    body,
    categoryId,
    tagsInput,
    websiteUrl,
    gameUrl,
    githubUrl,
    media,
  ]);

  if (!isOpen) return null;

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    e.target.value = '';
    setErrorMessage(null);

    const validation = validateCloudinaryUploadBatch(files, media.length);
    if (!validation.valid) {
      setErrorMessage(validation.error || 'Invalid image files selected.');
      return;
    }

    setUploadingFiles(files.map((f) => ({ name: f.name, progress: 5 })));

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      try {
        const uploadedItem = await uploadImageToCloudinarySigned(
          file,
          (pct) => {
            setUploadingFiles((prev) =>
              prev.map((item, idx) => (idx === i ? { ...item, progress: pct } : item))
            );
          },
          'student_project'
        );
        setMedia((prev) => [...prev, uploadedItem]);
        setUploadingFiles((prev) =>
          prev.map((item, idx) => (idx === i ? { ...item, progress: 100 } : item))
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Upload failed.';
        setUploadingFiles((prev) =>
          prev.map((item, idx) => (idx === i ? { ...item, error: msg } : item))
        );
        setErrorMessage(
          `${msg} — Your post text and draft have been preserved. Retry image upload before submitting.`
        );
      }
    }

    setTimeout(() => {
      setUploadingFiles((prev) => prev.filter((item) => item.error));
    }, 1500);
  };

  const handleRemoveImage = async (index: number) => {
    const target = media[index];
    setMedia((prev) => prev.filter((_, idx) => idx !== index));
    if (target?.publicId) {
      await deleteCloudinaryAsset(target.publicId, editingPost?.id);
    }
  };

  const handleSubmit = async (desiredStatus: 'draft' | 'published') => {
    setErrorMessage(null);
    setStatusBanner(null);

    if (desiredStatus !== 'draft') {
      const hasValidLiveLink = Boolean(
        (gameUrlCheck && gameUrlCheck.valid) || (websiteUrlCheck && websiteUrlCheck.valid)
      );
      if (media.length < 1 && !hasValidLiveLink) {
        setErrorMessage(
          'Please upload at least 1 cover image OR provide a valid live https:// project link before submitting.'
        );
        return;
      }
      if (categoryId === 'games' || gameUrl.trim()) {
        const check = validatePublicShowcaseUrl(gameUrl, {
          label: 'Game link',
          required: categoryId === 'games',
        });
        if (!check.valid) {
          setErrorMessage(check.error || 'Please enter a valid live https:// game link on .netlify.app, .vercel.app, .com, or .name.ng.');
          return;
        }
      }
      if (websiteUrl.trim()) {
        const webCheck = validatePublicShowcaseUrl(websiteUrl, {
          label: 'Live Website link',
          required: false,
        });
        if (!webCheck.valid) {
          setErrorMessage(webCheck.error || 'Please enter a valid live https:// website link on .netlify.app, .vercel.app, .com, or .name.ng.');
          return;
        }
      }
    }

    setIsSubmitting(true);

    try {
      const selectedCat =
        activeCategories.find((c) => c.id === categoryId) || activeCategories[0];
      const tags = tagsInput
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      const selectedChal = challenges.find((c) => c.id === challengeId);
      const saved = await savePublicPost({
        existingPostId: editingPost?.id,
        title,
        summary,
        body,
        categoryId: selectedCat.id,
        categoryName: selectedCat.name,
        tags,
        media,
        websiteUrl,
        gameUrl,
        githubUrl,
        linkPreview,
        challengeId: challengeId || '',
        challengeTitle: selectedChal?.title || '',
        authorProfile,
        desiredStatus,
        requireReview,
      });

      onSaved(saved);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not save post.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="composer-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto"
    >
      <div
        className={`relative w-full max-w-2xl rounded-3xl border-3 border-black brand-shadow p-6 sm:p-8 my-6 max-h-[92vh] overflow-y-auto transition-colors ${
          isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
        }`}
      >
        <div
          className={`flex items-center justify-between gap-4 border-b-2 pb-4 mb-5 ${
            isDark ? 'border-white/15' : 'border-black/10'
          }`}
        >
          <div>
            <span className="inline-block px-2.5 py-0.5 rounded-lg border-2 border-black bg-[#FFF025] text-black text-[11px] font-black uppercase tracking-wider mb-1">
              {editingPost ? 'Edit Community Post' : 'Share With The Community'}
            </span>
            <h2 id="composer-modal-title" className="font-chewy text-2xl sm:text-3xl">
              {editingPost
                ? 'Update Your Post or Creation'
                : 'Publish a Creation, Update or Question'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close composer"
            className={`p-2 rounded-xl border-2 border-black cursor-pointer shrink-0 ${
              isDark
                ? 'bg-[#1b1b2f] hover:bg-[#FFF025] hover:text-black text-white'
                : 'bg-white hover:bg-[#FFF025] text-black'
            }`}
          >
            <X className="w-5 h-5 stroke-[2.5]" />
          </button>
        </div>

        {statusBanner && (
          <div className="mb-4 p-3 rounded-xl bg-emerald-50 border-2 border-emerald-700 text-xs font-bold text-emerald-900 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{statusBanner}</span>
          </div>
        )}

        {errorMessage && (
          <div className="mb-4 p-3.5 rounded-xl bg-rose-50 border-2 border-rose-600 text-xs font-bold text-rose-800 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
        )}

        {!isCheckingEntitlement &&
          entitlementState &&
          !entitlementState.canPublishStudentContent && (
            <div className="mb-5 p-5 rounded-2xl border-2 border-black bg-[#FFFDF5] text-black space-y-3">
              <div className="inline-block px-2.5 py-0.5 rounded-lg bg-[#B11469] text-white text-[10px] font-black uppercase tracking-wider">
                Private Hub Access Required
              </div>
              <h3 className="font-chewy text-2xl">Student Publishing Is Restricted</h3>
              <p className="text-xs font-semibold text-slate-700 leading-relaxed">
                {entitlementState.message ||
                  'Only verified Jaystarbliss Studios students with active Private Hub access can publish projects or upload student showcase media.'}
              </p>
              <p className="text-[11px] text-slate-600">
                You can continue exploring creations, reacting, commenting, and bookmarking across
                Build Buds Community while your Private Hub status is activated.
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <a
                  href="/student-access"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black"
                >
                  Check Student Hub Access
                </a>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl border-2 border-black/20 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  Return to Community
                </button>
              </div>
            </div>
          )}

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-black uppercase tracking-wider mb-1">
                Post / Project Title *
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Solar Circuit Simulator v2 — Interactive Web Lab"
                className={`w-full px-3.5 py-2.5 text-sm font-semibold rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                }`}
              />
            </div>

            <div>
              <label className="block text-xs font-black uppercase tracking-wider mb-1">
                Category *
              </label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className={`w-full px-3 py-2.5 text-sm font-bold rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                }`}
              >
                {activeCategories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.emoji} {cat.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {challenges.length > 0 && (
            <div>
              <label className="block text-xs font-black uppercase tracking-wider mb-1">
                Register for Community Challenge (Optional)
              </label>
              <select
                value={challengeId}
                onChange={(e) => setChallengeId(e.target.value)}
                className={`w-full px-3.5 py-2.5 text-xs font-bold rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                }`}
              >
                <option value="">-- None (General Showcase Post) --</option>
                {challenges.map((chal) => (
                  <option key={chal.id} value={chal.id}>
                    🎯 {chal.title} ({chal.category})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-black uppercase tracking-wider mb-1">
              Short Summary (Shown in Feed Cards)
            </label>
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              maxLength={200}
              placeholder="One or two sentences summarizing what you built or discovered..."
              className={`w-full px-3.5 py-2 text-sm rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
              }`}
            />
          </div>

          <div className="relative">
            <label className="block text-xs font-black uppercase tracking-wider mb-1">
              Full Story, Details, or Tutorial Steps * (Type @ to tag a creator)
            </label>
            <MentionAutocompletePopover
              inputValue={body}
              onSelectMention={(nextVal) => setBody(nextVal)}
              overrideUsers={directoryUsers}
              position="above"
              variant={isDark ? 'dark' : 'light'}
            />
            <textarea
              rows={6}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Explain how your project works, what tools you used, or type @username / @all to tag fellow builders..."
              className={`w-full px-3.5 py-2.5 text-sm rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] leading-relaxed ${
                isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
              }`}
            />
          </div>

          {/* Project Links */}
          <div
            className={`p-4 rounded-2xl border-2 border-black space-y-3 ${
              isDark ? 'bg-[#1b1b2f]' : 'bg-slate-50'
            }`}
          >
            <div className="text-xs font-black uppercase tracking-wider">
              Optional Creation & Demo Links
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label
                  className={`flex items-center gap-1 text-[11px] font-bold mb-1 ${
                    isDark ? 'text-slate-300' : 'text-slate-700'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5 text-[#B11469]" />
                  <span>Live Website URL</span>
                </label>
                <input
                  type="url"
                  value={websiteUrl}
                  onChange={(e) => setWebsiteUrl(e.target.value)}
                  placeholder="https://my-project.netlify.app or https://mysite.com"
                  className={`w-full px-2.5 py-1.5 text-xs rounded-lg border-2 ${
                    websiteUrlCheck && !websiteUrlCheck.valid ? 'border-rose-500' : 'border-black'
                  } ${isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'}`}
                />
                {websiteUrlCheck && !websiteUrlCheck.valid && (
                  <p className="text-[10px] font-bold mt-1 text-rose-500">
                    {websiteUrlCheck.error}
                  </p>
                )}
              </div>

              <div>
                <label
                  className={`flex items-center gap-1 text-[11px] font-bold mb-1 ${
                    isDark ? 'text-slate-300' : 'text-slate-700'
                  }`}
                >
                  <Gamepad2 className="w-3.5 h-3.5 text-[#C15D00]" />
                  <span>Playable Game Link {categoryId === 'games' ? '*' : ''}</span>
                </label>
                <input
                  type="url"
                  value={gameUrl}
                  onChange={(e) => setGameUrl(e.target.value)}
                  placeholder="https://game-name.netlify.app or .com / .name.ng"
                  className={`w-full px-2.5 py-1.5 text-xs rounded-lg border-2 ${
                    gameUrlCheck && !gameUrlCheck.valid
                      ? 'border-rose-500'
                      : 'border-black'
                  } ${isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'}`}
                />
                {isGamePost && (
                  <p
                    className={`text-[10px] font-bold mt-1 ${
                      gameUrlCheck && !gameUrlCheck.valid
                        ? 'text-rose-500'
                        : isDark
                        ? 'text-amber-300'
                        : 'text-amber-800'
                    }`}
                  >
                    {gameUrlCheck && !gameUrlCheck.valid
                      ? gameUrlCheck.error
                      : 'Live https:// website required (.netlify.app, .vercel.app, .com, or .name.ng). File-sharing links belong in Private Hub.'}
                  </p>
                )}
              </div>

              <div>
                <label
                  className={`flex items-center gap-1 text-[11px] font-bold mb-1 ${
                    isDark ? 'text-slate-300' : 'text-slate-700'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" />
                  <span>Code / GitHub Link</span>
                </label>
                <input
                  type="url"
                  value={githubUrl}
                  onChange={(e) => setGithubUrl(e.target.value)}
                  placeholder="https://github.com/..."
                  className={`w-full px-2.5 py-1.5 text-xs rounded-lg border-2 border-black ${
                    isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>
            </div>
          </div>

          {/* Tags */}
          <div>
            <label className="block text-xs font-black uppercase tracking-wider mb-1">
              Topic Tags (Comma separated, up to 8)
            </label>
            <input
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="e.g. gamedev, typescript, robotics, scratch, webdesign"
              className={`w-full px-3.5 py-2 text-sm rounded-xl border-2 border-black ${
                isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
              }`}
            />
          </div>

          {/* Signed Cloudinary Image Uploader */}
          <div
            className={`p-4 rounded-2xl border-2 space-y-3 ${
              media.length === 0
                ? 'border-amber-500'
                : 'border-black'
            } ${isDark ? 'bg-[#1b1b2f]' : 'bg-[#FFFDF5]'}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-black uppercase tracking-wider flex items-center gap-1.5 flex-wrap">
                  <ImageIcon className="w-4 h-4 text-[#B11469]" />
                  <span>Project Image / Cover ({media.length}/{MAX_IMAGES_PER_POST})</span>
                  <span className="px-2 py-0.5 rounded bg-[#B11469] text-white text-[10px] font-black">
                    {gameUrlCheck?.valid || websiteUrlCheck?.valid
                      ? 'Optional Override • Cloudinary Hosted'
                      : 'Required without Live Link'}
                  </span>
                </div>
                <p
                  className={`text-[11px] mt-0.5 ${
                    isDark ? 'text-slate-300' : 'text-slate-600'
                  }`}
                >
                  Uploaded images always take highest display priority. If you attach a live project link without uploading an image, Build Buds automatically shows a verified link preview card.
                </p>
              </div>

              {media.length < MAX_IMAGES_PER_POST && (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black cursor-pointer brand-shadow-sm"
                >
                  <Upload className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>Upload Images</span>
                </button>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/avif"
                multiple
                onChange={handleFilesSelected}
                className="hidden"
              />
            </div>

            {uploadingFiles.length > 0 && (
              <div className="space-y-2 pt-1">
                {uploadingFiles.map((uf, idx) => (
                  <div
                    key={`${uf.name}-${idx}`}
                    className={`p-2.5 rounded-xl border text-xs ${
                      isDark ? 'bg-[#121222] border-white/20' : 'bg-white border-black/20'
                    }`}
                  >
                    <div className="flex justify-between font-bold mb-1">
                      <span className="truncate max-w-xs">{uf.name}</span>
                      <span>{uf.error ? 'Failed' : `${uf.progress}%`}</span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-200 overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          uf.error ? 'bg-rose-500' : 'bg-[#B11469]'
                        }`}
                        style={{ width: `${uf.progress}%` }}
                      />
                    </div>
                    {uf.error && (
                      <p className="text-[11px] text-rose-500 mt-1 font-bold">{uf.error}</p>
                    )}
                  </div>
                ))}
              </div>
            )}

            {media.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-2">
                {media.map((item, idx) => (
                  <div
                    key={item.publicId || idx}
                    className="relative group rounded-xl border-2 border-black overflow-hidden bg-slate-100 aspect-video"
                  >
                    <img
                      src={getCloudinaryResponsiveUrl(item.secureUrl, 'thumb')}
                      alt={`Upload preview ${idx + 1}`}
                      className="w-full h-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() => handleRemoveImage(idx)}
                      title="Remove image"
                      className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/80 hover:bg-rose-600 text-white cursor-pointer transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    {idx === 0 && (
                      <span className="absolute bottom-2 left-2 px-2 py-0.5 rounded bg-[#FFF025] border border-black text-[10px] font-black text-black">
                        Cover
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {media.length === 0 &&
              (linkPreview ||
                isFetchingPreview ||
                gameUrlCheck?.valid ||
                websiteUrlCheck?.valid) && (
                <div className="pt-2 space-y-1.5">
                  <div className="text-[11px] font-bold text-slate-400">
                    {isFetchingPreview
                      ? 'Fetching safe link preview from your project URL...'
                      : 'Automatic Link Preview (upload an image above to override):'}
                  </div>
                  <div className="rounded-xl border-2 border-black overflow-hidden">
                    <ProjectPreviewHero
                      post={{
                        id: editingPost?.id || 'draft-preview',
                        title: title || linkPreview?.title || 'Project Preview',
                        summary: summary || linkPreview?.description || '',
                        media: [],
                        linkPreview,
                        websiteUrl: websiteUrlCheck?.valid ? websiteUrlCheck.normalizedUrl : '',
                        gameUrl: gameUrlCheck?.valid ? gameUrlCheck.normalizedUrl : '',
                        categoryId,
                        categoryName:
                          activeCategories.find((c) => c.id === categoryId)?.name ||
                          'Project Showcases',
                      }}
                      variant="composer"
                    />
                  </div>
                </div>
              )}
          </div>

          {!isModOrAdmin && (
            <div
              className={`p-3 rounded-xl border text-xs font-bold ${
                isDark
                  ? 'bg-amber-500/10 border-amber-400/30 text-amber-200'
                  : 'bg-amber-50 border-amber-300 text-amber-900'
              }`}
            >
              🛡️ Moderator Check Required: Submitted posts go to the Moderator Review Queue before appearing live and notifying your followers.
            </div>
          )}

          {/* Action Buttons */}
          <div
            className={`pt-3 flex flex-wrap items-center justify-between gap-3 border-t-2 ${
              isDark ? 'border-white/15' : 'border-black/10'
            }`}
          >
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => handleSubmit('draft')}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border-2 border-black text-xs font-black cursor-pointer ${
                isDark
                  ? 'bg-[#1b1b2f] hover:bg-white/10 text-white'
                  : 'bg-white hover:bg-slate-100 text-black'
              }`}
            >
              <Save className="w-4 h-4" />
              <span>Save as Draft</span>
            </button>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className={`px-4 py-2.5 rounded-xl border-2 text-xs font-bold cursor-pointer ${
                  isDark
                    ? 'border-white/20 text-slate-200 hover:bg-white/10'
                    : 'border-black/20 text-slate-700 hover:bg-slate-100'
                }`}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleSubmit('published')}
                className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-sm font-black brand-shadow cursor-pointer transition-transform hover:-translate-y-0.5 active:translate-y-0.5 disabled:opacity-60"
              >
                <Send className="w-4 h-4 stroke-[2.5]" />
                <span>
                  {isSubmitting
                    ? 'Submitting...'
                    : !isModOrAdmin
                    ? editingPost
                      ? 'Save & Re-Submit for Review'
                      : 'Submit for Review'
                    : editingPost
                    ? 'Save Changes'
                    : 'Publish Post'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
