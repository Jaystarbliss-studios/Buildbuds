import React, { useState, useEffect, useRef } from 'react';
import { Globe, Gamepad2, Layers, Link2, Image as ImageIcon } from 'lucide-react';
import type { PublicPost } from '../types/community.ts';
import { getCloudinaryResponsiveUrl } from '../utils/communityService.ts';

export type ProjectPreviewTier =
  | 'uploaded_image'
  | 'og_image'
  | 'twitter_image'
  | 'verified_preview_image'
  | 'fallback_card';

export interface ResolvedProjectPreview {
  tier: ProjectPreviewTier;
  imageUrl?: string;
  imageCount: number;
  domain: string;
  title: string;
  description: string;
  liveUrl: string;
}

function isSafeHttpsUrl(raw?: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function extractDomain(raw?: string): string {
  if (!raw) return '';
  try {
    return new URL(raw).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/**
 * Deterministic 4-tier + fallback project preview resolver (zero per-render external fetches).
 * Priority order:
 * 1. User-uploaded project cover image (Cloudinary)
 * 2. Valid HTTPS Open Graph image (persisted via server-side /api/link-preview)
 * 3. Valid HTTPS Twitter Card image (persisted via server-side /api/link-preview)
 * 4. Valid HTTPS verified server preview image
 * 5. Branded Build Buds fallback preview card (title, domain, short description — never fakes a screenshot)
 */
export function resolveProjectPreviewSource(
  post: Pick<
    PublicPost,
    'title' | 'summary' | 'media' | 'linkPreview' | 'websiteUrl' | 'gameUrl' | 'categoryName'
  >,
  brokenUrls?: Record<string, boolean>
): ResolvedProjectPreview {
  const broken = brokenUrls || {};
  const liveUrl = (post.gameUrl || post.websiteUrl || post.linkPreview?.url || '').trim();
  const domain =
    (post.linkPreview?.domain || '').trim() ||
    extractDomain(liveUrl) ||
    'buildbuds.jaystarblissstudios.com';
  const title = (post.title || post.linkPreview?.title || 'Build Buds Project').trim();
  const description = (post.summary || post.linkPreview?.description || '').trim();

  const validUploaded = (post.media || []).filter(
    (m) => m && isSafeHttpsUrl(m.secureUrl) && !broken[m.secureUrl]
  );

  // Tier 1: Uploaded Cloudinary image (highest priority)
  if (validUploaded.length > 0) {
    return {
      tier: 'uploaded_image',
      imageUrl: validUploaded[0].secureUrl,
      imageCount: validUploaded.length,
      domain,
      title,
      description,
      liveUrl,
    };
  }

  // Tiers 2, 3, 4: Persisted server-verified preview image
  const previewImg = post.linkPreview?.image?.trim() || '';
  if (previewImg && isSafeHttpsUrl(previewImg) && !broken[previewImg]) {
    const src = post.linkPreview?.imageSource;
    const tier: ProjectPreviewTier =
      src === 'og'
        ? 'og_image'
        : src === 'twitter'
          ? 'twitter_image'
          : 'verified_preview_image';
    return {
      tier,
      imageUrl: previewImg,
      imageCount: 1,
      domain,
      title,
      description,
      liveUrl,
    };
  }

  // Tier 5: Polished Build Buds fallback card (no fake screenshot)
  return {
    tier: 'fallback_card',
    imageCount: 0,
    domain,
    title,
    description,
    liveUrl,
  };
}

interface ProjectPreviewHeroProps {
  post: Pick<
    PublicPost,
    | 'id'
    | 'title'
    | 'summary'
    | 'media'
    | 'linkPreview'
    | 'websiteUrl'
    | 'gameUrl'
    | 'categoryName'
    | 'categoryId'
  >;
  variant?: 'feed' | 'detail' | 'composer';
  prioritizeImage?: boolean;
  isResolvingPreview?: boolean;
  onClick?: () => void;
}

export const ProjectPreviewHero: React.FC<ProjectPreviewHeroProps> = ({
  post,
  variant = 'feed',
  prioritizeImage = false,
  isResolvingPreview = false,
  onClick,
}) => {
  const [brokenUrls, setBrokenUrls] = useState<Record<string, boolean>>({});
  const [isImageLoaded, setIsImageLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const resolved = resolveProjectPreviewSource(post, brokenUrls);

  const displaySrc =
    resolved.imageUrl && resolved.tier !== 'fallback_card'
      ? resolved.tier === 'uploaded_image'
        ? getCloudinaryResponsiveUrl(
            resolved.imageUrl,
            variant === 'detail' ? 'detail' : 'feed'
          )
        : resolved.imageUrl
      : '';

  useEffect(() => {
    if (!displaySrc) {
      setIsImageLoaded(false);
      return;
    }
    if (imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0) {
      setIsImageLoaded(true);
    } else {
      setIsImageLoaded(false);
    }
  }, [displaySrc]);

  const heightClass =
    variant === 'detail'
      ? 'min-h-[220px] max-h-[460px]'
      : variant === 'composer'
        ? 'h-36'
        : 'h-40 sm:h-44';

  if (displaySrc && resolved.imageUrl && resolved.tier !== 'fallback_card') {
    const eager = prioritizeImage || variant === 'detail' || variant === 'composer';
    return (
      <div
        onClick={onClick}
        className={`relative border-b-2 border-black bg-[#10101f] ${heightClass} overflow-hidden ${
          onClick ? 'cursor-pointer group' : ''
        }`}
      >
        {!isImageLoaded && (
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-[#17172a] animate-pulse flex items-center justify-center"
          >
            <div className="flex items-center gap-2 text-white/30 text-xs font-bold">
              <ImageIcon className="w-5 h-5" />
            </div>
          </div>
        )}
        <img
          ref={imgRef}
          src={displaySrc}
          alt={resolved.title}
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          fetchPriority={eager ? 'high' : 'auto'}
          onLoad={() => setIsImageLoaded(true)}
          onError={() =>
            setBrokenUrls((prev) => ({
              ...prev,
              [resolved.imageUrl!]: true,
            }))
          }
          className={`w-full h-full ${
            variant === 'detail' ? 'object-contain max-h-[460px]' : 'object-cover group-hover:scale-105'
          } relative z-10 transition-transform duration-300`}
        />
        {resolved.tier === 'uploaded_image' && resolved.imageCount > 1 && (
          <span className="absolute bottom-2 right-2 z-20 px-2 py-0.5 rounded-lg border border-black bg-black/85 text-[#FFF025] text-[11px] font-black flex items-center gap-1">
            <Layers className="w-3 h-3" />
            <span>+{resolved.imageCount - 1}</span>
          </span>
        )}
        {resolved.tier !== 'uploaded_image' && resolved.domain && (
          <span className="absolute bottom-2 left-2 z-20 px-2 py-0.5 rounded-lg border border-black bg-black/85 text-white text-[10px] font-bold flex items-center gap-1">
            <Globe className="w-3 h-3 text-[#FFF025]" />
            <span>{resolved.domain}</span>
          </span>
        )}
      </div>
    );
  }

  // Only render fallback card when a live link exists (or in detail/composer preview)
  if (!resolved.liveUrl && variant === 'feed') {
    return null;
  }

  const isGame = post.categoryId === 'games' || Boolean(post.gameUrl);

  return (
    <div
      onClick={onClick}
      className={`relative border-b-2 border-black bg-gradient-to-br from-[#0e0f24] via-[#171232] to-[#23102d] text-white p-4 sm:p-5 flex flex-col justify-between ${heightClass} ${
        onClick ? 'cursor-pointer group' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border border-[#FFF025]/50 bg-[#FFF025]/15 text-[#FFF025] text-[10px] font-black uppercase tracking-wider">
          {isGame ? <Gamepad2 className="w-3 h-3" /> : <Globe className="w-3 h-3" />}
          <span>{resolved.domain}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 text-[10px] font-bold text-white/60">
          {isResolvingPreview && (
            <span
              aria-hidden="true"
              className="w-2 h-2 rounded-full bg-[#FFF025] animate-pulse"
            />
          )}
          <Link2 className="w-3 h-3 text-[#ff75bc]" />
          <span>Build Buds Project Link</span>
        </span>
      </div>

      <div className="space-y-1 mt-3">
        <div className="font-chewy text-lg sm:text-xl leading-snug text-white line-clamp-2 group-hover:text-[#FFF025] transition-colors">
          {resolved.title}
        </div>
        {resolved.description && (
          <p className="text-xs text-slate-300 line-clamp-2 leading-relaxed">
            {resolved.description}
          </p>
        )}
      </div>
    </div>
  );
};
