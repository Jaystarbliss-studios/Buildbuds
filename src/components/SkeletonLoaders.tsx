import React from 'react';

interface SkeletonProps {
  className?: string;
  isDark?: boolean;
}

export const SkeletonBlock: React.FC<SkeletonProps> = ({ className = '', isDark = true }) => (
  <div
    aria-hidden="true"
    className={`animate-pulse rounded-xl ${
      isDark ? 'bg-white/10' : 'bg-slate-200/90'
    } ${className}`}
  />
);

export const CommunityFeedCardSkeleton: React.FC<{ isDark?: boolean }> = ({ isDark = true }) => (
  <div
    aria-hidden="true"
    className={`rounded-2xl border-3 border-black overflow-hidden brand-shadow ${
      isDark ? 'bg-[#121222]' : 'bg-white'
    }`}
  >
    {/* Top 16:9 image-first preview skeleton */}
    <div
      className={`relative h-40 sm:h-44 w-full border-b-2 border-black overflow-hidden ${
        isDark ? 'bg-[#1a1a2e]' : 'bg-slate-200'
      }`}
    >
      <div className="absolute inset-0 animate-pulse bg-gradient-to-r from-transparent via-white/10 to-transparent" />
      <div className="absolute bottom-3 left-3 flex items-center gap-2">
        <SkeletonBlock isDark={isDark} className="h-5 w-28 rounded-lg" />
      </div>
    </div>

    <div className="p-3.5 sm:p-4 space-y-3">
      {/* Category & bookmark row */}
      <div className="flex items-center justify-between gap-2">
        <SkeletonBlock isDark={isDark} className="h-5 w-24 rounded-md" />
        <SkeletonBlock isDark={isDark} className="h-7 w-7 rounded-lg" />
      </div>

      {/* Title & excerpt */}
      <div className="space-y-2">
        <SkeletonBlock isDark={isDark} className="h-6 w-3/4 rounded-lg" />
        <SkeletonBlock isDark={isDark} className="h-3.5 w-full rounded-md" />
        <SkeletonBlock isDark={isDark} className="h-3.5 w-5/6 rounded-md" />
      </div>

      {/* Footer author + reactions */}
      <div
        className={`pt-2.5 border-t flex items-center justify-between gap-2 ${
          isDark ? 'border-white/10' : 'border-black/10'
        }`}
      >
        <div className="flex items-center gap-2">
          <SkeletonBlock isDark={isDark} className="w-7 h-7 rounded-full" />
          <div className="space-y-1">
            <SkeletonBlock isDark={isDark} className="h-3 w-24 rounded" />
            <SkeletonBlock isDark={isDark} className="h-2.5 w-16 rounded" />
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <SkeletonBlock isDark={isDark} className="h-6 w-12 rounded-lg" />
          <SkeletonBlock isDark={isDark} className="h-6 w-12 rounded-lg" />
          <SkeletonBlock isDark={isDark} className="h-6 w-20 rounded-lg" />
        </div>
      </div>
    </div>
  </div>
);

export const FeaturedBannerSkeleton: React.FC<{ isDark?: boolean }> = ({ isDark = true }) => (
  <div
    aria-hidden="true"
    className={`rounded-2xl border-3 border-black brand-shadow overflow-hidden ${
      isDark ? 'bg-[#121222]' : 'bg-[#FFFDF5]'
    }`}
  >
    <div className="bg-[#FFF025] border-b-3 border-black px-4 sm:px-5 py-3 flex items-center justify-between gap-2">
      <div className="space-y-1.5">
        <div className="h-3 w-44 rounded bg-black/15 animate-pulse" />
        <div className="h-6 w-72 max-w-full rounded bg-black/20 animate-pulse" />
      </div>
    </div>
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 p-3.5 sm:p-4 items-center">
      <div className="lg:col-span-5">
        <SkeletonBlock isDark={isDark} className="aspect-[16/9] max-h-44 w-full rounded-xl border-2 border-black" />
      </div>
      <div className="lg:col-span-7 space-y-2.5">
        <SkeletonBlock isDark={isDark} className="h-3.5 w-36 rounded" />
        <SkeletonBlock isDark={isDark} className="h-7 w-4/5 rounded-lg" />
        <SkeletonBlock isDark={isDark} className="h-3.5 w-full rounded" />
        <SkeletonBlock isDark={isDark} className="h-3.5 w-2/3 rounded" />
        <div className="flex items-center justify-between pt-2">
          <div className="flex items-center gap-2">
            <SkeletonBlock isDark={isDark} className="w-7 h-7 rounded-full" />
            <SkeletonBlock isDark={isDark} className="h-3.5 w-24 rounded" />
          </div>
          <SkeletonBlock isDark={isDark} className="h-8 w-24 rounded-xl" />
        </div>
      </div>
    </div>
  </div>
);

export const ShowcaseGridSkeleton: React.FC<{ isDark?: boolean; count?: number }> = ({
  isDark = true,
  count = 4,
}) => (
  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6" aria-hidden="true">
    {Array.from({ length: count }).map((_, idx) => (
      <div
        key={idx}
        className={`rounded-2xl border-2 overflow-hidden brand-shadow ${
          isDark ? 'bg-[#10101c]/95 border-white/20' : 'bg-white border-black/15'
        }`}
      >
        <SkeletonBlock isDark={isDark} className="h-44 w-full rounded-none" />
        <div className="p-4 space-y-2.5">
          <SkeletonBlock isDark={isDark} className="h-5 w-3/4 rounded-lg" />
          <SkeletonBlock isDark={isDark} className="h-3.5 w-full rounded" />
          <SkeletonBlock isDark={isDark} className="h-3.5 w-4/5 rounded" />
          <div className="pt-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <SkeletonBlock isDark={isDark} className="w-6 h-6 rounded-full" />
              <SkeletonBlock isDark={isDark} className="h-3 w-20 rounded" />
            </div>
            <SkeletonBlock isDark={isDark} className="w-7 h-7 rounded-full" />
          </div>
        </div>
      </div>
    ))}
  </div>
);

export const ContributorsLeaderboardSkeleton: React.FC<{ isDark?: boolean; rows?: number }> = ({
  isDark = true,
  rows = 5,
}) => (
  <div className={`divide-y ${isDark ? 'divide-white/10' : 'divide-slate-100'}`} aria-hidden="true">
    {Array.from({ length: rows }).map((_, idx) => (
      <div key={idx} className="px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <SkeletonBlock isDark={isDark} className="w-7 h-4 rounded" />
          <SkeletonBlock isDark={isDark} className="w-9 h-9 rounded-full shrink-0" />
          <div className="space-y-1.5 flex-1 max-w-xs">
            <SkeletonBlock isDark={isDark} className="h-3.5 w-36 rounded" />
            <SkeletonBlock isDark={isDark} className="h-2.5 w-24 rounded" />
          </div>
        </div>
        <SkeletonBlock isDark={isDark} className="h-6 w-16 rounded-lg shrink-0" />
      </div>
    ))}
  </div>
);

export const HubMessageStreamSkeleton: React.FC = () => (
  <div className="space-y-4 py-3 px-1" aria-hidden="true">
    {Array.from({ length: 6 }).map((_, idx) => (
      <div key={idx} className="flex items-start gap-3">
        <SkeletonBlock isDark={true} className="w-9 h-9 rounded-full shrink-0" />
        <div className="flex-1 space-y-2 max-w-xl">
          <div className="flex items-center gap-2">
            <SkeletonBlock isDark={true} className="h-3.5 w-28 rounded" />
            <SkeletonBlock isDark={true} className="h-2.5 w-12 rounded" />
          </div>
          <SkeletonBlock
            isDark={true}
            className={`h-4 rounded-lg ${idx % 2 === 0 ? 'w-4/5' : 'w-3/5'}`}
          />
          {idx % 3 === 0 && (
            <SkeletonBlock isDark={true} className="h-32 w-72 max-w-full rounded-xl mt-1" />
          )}
        </div>
      </div>
    ))}
  </div>
);

export const RouteShellSkeleton: React.FC<{ isDark?: boolean }> = ({ isDark = true }) => (
  <div
    className={`min-h-screen w-full transition-colors ${
      isDark ? 'bg-[#080811] text-white' : 'bg-[#FAFAFA] text-black'
    }`}
    aria-busy="true"
    aria-label="Loading Build Buds view"
  >
    {/* Top nav bar skeleton */}
    <div
      className={`h-16 border-b-3 border-black px-4 sm:px-6 lg:px-8 flex items-center justify-between ${
        isDark ? 'bg-[#0b0b16]' : 'bg-white'
      }`}
    >
      <div className="flex items-center gap-4">
        <SkeletonBlock isDark={isDark} className="h-9 w-32 rounded-xl" />
        <div className="hidden lg:flex items-center gap-2">
          <SkeletonBlock isDark={isDark} className="h-8 w-20 rounded-xl" />
          <SkeletonBlock isDark={isDark} className="h-8 w-28 rounded-xl" />
          <SkeletonBlock isDark={isDark} className="h-8 w-24 rounded-xl" />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <SkeletonBlock isDark={isDark} className="hidden md:block h-9 w-44 rounded-xl" />
        <SkeletonBlock isDark={isDark} className="h-9 w-9 rounded-xl" />
        <SkeletonBlock isDark={isDark} className="h-9 w-24 rounded-xl" />
      </div>
    </div>

    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      <FeaturedBannerSkeleton isDark={isDark} />
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        <div className="lg:col-span-8 space-y-4">
          <CommunityFeedCardSkeleton isDark={isDark} />
          <CommunityFeedCardSkeleton isDark={isDark} />
        </div>
        <div className="hidden lg:block lg:col-span-4 space-y-4">
          <SkeletonBlock isDark={isDark} className="h-56 w-full rounded-3xl border-3 border-black" />
          <SkeletonBlock isDark={isDark} className="h-44 w-full rounded-3xl border-3 border-black" />
        </div>
      </div>
    </div>
  </div>
);
