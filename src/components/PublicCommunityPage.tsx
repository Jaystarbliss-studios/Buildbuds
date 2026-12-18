import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Search,
  Plus,
  FolderGit2,
  MessageSquare,
  Bookmark,
  ExternalLink,
  Globe,
  Gamepad2,
  Code2,
  ArrowRight,
  ShieldCheck,
  Bell,
  Flame,
  TrendingUp,
  Layers,
  Menu,
  X,
  ChevronDown,
  Trophy,
  Calendar,
  Users,
  BookOpen,
  Check,
  Filter,
  Pencil,
  Trash2,
  Archive,
  Send,
  FileText,
  Sun,
  Moon,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo.tsx';
import {
  CommunityFeedCardSkeleton,
  FeaturedBannerSkeleton,
} from './SkeletonLoaders.tsx';
import { UserAccountMenu } from './UserAccountMenu.tsx';
import { useTheme } from '../utils/themeContext.tsx';
import {
  db,
  auth,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  collection,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  BuilderProfile,
  User,
  isSuperAdminUser,
} from '../firebase.ts';
import type { PostLinkPreview } from '../types/community.ts';
import {
  PublicPost,
  PublicCategory,
  PublicReactionType,
  PublicReactionDoc,
  PublicCommunityConfig,
  StudentAccessStatus,
  UserNotificationItem,
  ShowcaseSubmission,
  CommunityChallenge,
  ChallengeLifecycleStatus,
  ChallengePublishStatus,
  ChallengeSkillLevel,
  ChallengeResourceLink,
  DEFAULT_PUBLIC_CATEGORIES,
  PUBLIC_REACTION_OPTIONS,
  CHALLENGE_CATEGORY_OPTIONS,
  CHALLENGE_LEARNER_GROUPS,
} from '../types/community.ts';
import { INITIAL_PUBLIC_COMMUNITY_POSTS } from '../data/publicCommunitySeeds.ts';
import {
  getCloudinaryResponsiveUrl,
  computeSinglePostReactionTransition,
  togglePublicPostReaction,
  toggleBookmarkPublicPost,
  seedDefaultCategoriesIfNeeded,
  updatePublicCommunityConfig,
  subscribeToShowcaseSubmissions,
  adminCurateShowcaseSubmission,
  canUserPublishPublicContent,
  doesPostMatchCategoryFilter,
  subscribeToCommunityChallenges,
  saveCommunityChallenge,
  updateCommunityChallengeStatus,
  deleteCommunityChallenge,
  subscribeToMyFollowing,
  followCreator,
  unfollowCreator,
  moderatePublicPostStatus,
} from '../utils/communityService.ts';
import { resolveBuilderAvatarUrl } from '../utils/avatars.ts';
import { PublicPostComposer } from './PublicPostComposer.tsx';
import { PublicPostDetailModal } from './PublicPostDetailModal.tsx';
import { ProjectPreviewHero } from './ProjectPreviewHero.tsx';
import {
  VerifiedAvatarFrame,
  AnimatedEmoteButton,
  useMentionableUsers,
} from './MentionAndEmotes.tsx';
import { triggerHapticFeedback } from '../utils/haptics.ts';
import { MemberProfileModal } from './MemberProfileModal.tsx';
import {
  CommunityContributorsLeaderboard,
  CommunityContributorsPreview,
} from './CommunityContributorsView.tsx';
import { FeedbackCenterModal } from './FeedbackCenterModal.tsx';
import {
  buildPublicMemberProfileSummary,
  type PublicMemberProfileSummary,
} from '../utils/memberProfile.ts';

export type PublicCommunityTab =
  | 'all'
  | 'creations'
  | 'updates'
  | 'challenges'
  | 'contributors'
  | 'saved'
  | 'my-posts'
  | 'review';

interface PublicCommunityPageProps {
  currentUser: User | null;
  builderProfile: BuilderProfile | null;
  studentAccessStatus: StudentAccessStatus;
  isApprovedForHub: boolean;
  isAuthChecking?: boolean;
  isStandaloneApp?: boolean;
  initialTab?: PublicCommunityTab;
  initialPostId?: string | null;
  notifications?: UserNotificationItem[];
  onOpenInbox?: () => void;
  onSelectNotification?: (notif: UserNotificationItem) => void;
  onNavigate: (path: string) => void;
  onRequireAuth: (
    actionDescription: string,
    onAfterAuth?: () => void,
    mode?: 'signin' | 'join'
  ) => void;
  onSignOut: () => void;
  onProfileUpdated: (updated: BuilderProfile) => void;
}

export const PublicCommunityPage: React.FC<PublicCommunityPageProps> = ({
  currentUser,
  builderProfile,
  studentAccessStatus,
  isApprovedForHub,
  isAuthChecking = false,
  isStandaloneApp = false,
  initialTab = 'all',
  initialPostId = null,
  notifications: liftedNotifications,
  onOpenInbox,
  onSelectNotification,
  onNavigate,
  onRequireAuth,
  onSignOut,
  onProfileUpdated,
}) => {
  const { isDark, toggleTheme } = useTheme();

  const [firestorePosts, setFirestorePosts] = useState<PublicPost[]>(() => {
    try {
      const cachedRaw = window.localStorage.getItem('buildbuds_public_posts_cache_v1');
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as PublicPost[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // Ignore cache read error
    }
    return [];
  });
  const [isPostsLoading, setIsPostsLoading] = useState<boolean>(() => {
    try {
      const cachedRaw = window.localStorage.getItem('buildbuds_public_posts_cache_v1');
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as PublicPost[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return false;
        }
      }
    } catch {
      // Ignore
    }
    return true;
  });
  const [resolvedLinkPreviews, setResolvedLinkPreviews] = useState<
    Record<string, PostLinkPreview>
  >(() => {
    try {
      const raw = window.localStorage.getItem('buildbuds_link_preview_cache_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as Record<
          string,
          { expiresAt: number; data: PostLinkPreview }
        >;
        const now = Date.now();
        const hydrated: Record<string, PostLinkPreview> = {};
        Object.entries(parsed || {}).forEach(([url, entry]) => {
          if (entry?.expiresAt > now && entry.data) {
            hydrated[url] = entry.data;
          }
        });
        return hydrated;
      }
    } catch {
      // Ignore cache read error
    }
    return {};
  });
  const [resolvingPreviewPostIds, setResolvingPreviewPostIds] = useState<Record<string, boolean>>(
    {}
  );
  const preloadedImageUrlsRef = useRef<Set<string>>(new Set());
  const requestedPreviewUrlsRef = useRef<Set<string>>(new Set());
  const resolvedLinkPreviewsRef = useRef<Record<string, PostLinkPreview>>(resolvedLinkPreviews);
  resolvedLinkPreviewsRef.current = resolvedLinkPreviews;
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const [categories, setCategories] = useState<PublicCategory[]>(DEFAULT_PUBLIC_CATEGORIES);
  const [publicConfig, setPublicConfig] = useState<PublicCommunityConfig>({
    requireReviewForNewPosts: true,
    featuredBannerHeadline: 'Discover What Young Minds Are Building',
    featuredBannerSubtext:
      'Explore games, websites, creative experiments, and tutorials shared by young builders across schools.',
    updatedBy: '',
    updatedAt: '',
  });

  const [activeTab, setActiveTab] = useState<PublicCommunityTab>(initialTab);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('all');
  const [isCategoryDropdownOpen, setIsCategoryDropdownOpen] = useState(false);
  const categoryDropdownRef = useRef<HTMLDivElement | null>(null);

  const [sortBy, setSortBy] = useState<'latest' | 'popular' | 'featured'>('latest');
  const [searchQuery, setSearchQuery] = useState('');

  const [userReactionsMap, setUserReactionsMap] = useState<Record<string, PublicReactionType[]>>(
    {}
  );
  const [internalNotifications, setInternalNotifications] = useState<UserNotificationItem[]>([]);
  const notifications = liftedNotifications ?? internalNotifications;
  const [followedCreatorUids, setFollowedCreatorUids] = useState<string[]>([]);
  const [isNotifOpen, setIsNotifOpen] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [moderatingPostId, setModeratingPostId] = useState<string | null>(null);

  const [isComposerOpen, setIsComposerOpen] = useState(false);
  const [editingPost, setEditingPost] = useState<PublicPost | null>(null);
  const [selectedPostId, setSelectedPostId] = useState<string | null>(initialPostId);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const [viewingMemberProfile, setViewingMemberProfile] =
    useState<PublicMemberProfileSummary | null>(null);

  // Challenges state (real Firestore collection `communityChallenges`)
  const [challenges, setChallenges] = useState<CommunityChallenge[]>([]);
  const [challengeCategoryFilter, setChallengeCategoryFilter] = useState<string>('all');
  const [challengeGroupFilter, setChallengeGroupFilter] = useState<string>('all');
  const [challengeStatusFilter, setChallengeStatusFilter] = useState<
    'all' | ChallengeLifecycleStatus
  >('all');
  const [selectedChallenge, setSelectedChallenge] = useState<CommunityChallenge | null>(null);

  // Admin Challenge Composer / Manager Modal state
  const [isChallengeModalOpen, setIsChallengeModalOpen] = useState(false);
  const [editingChallenge, setEditingChallenge] = useState<CommunityChallenge | null>(null);
  const [chalTitle, setChalTitle] = useState('');
  const [chalSummary, setChalSummary] = useState('');
  const [chalDescription, setChalDescription] = useState('');
  const [chalCategoryId, setChalCategoryId] = useState<string>(
    CHALLENGE_CATEGORY_OPTIONS[0].id
  );
  const [chalLearnerGroup, setChalLearnerGroup] = useState<string>(CHALLENGE_LEARNER_GROUPS[0]);
  const [chalSkillLevel, setChalSkillLevel] = useState<ChallengeSkillLevel>('All Levels');
  const [chalProgramme, setChalProgramme] = useState('');
  const [chalInstructions, setChalInstructions] = useState('');
  const [chalStartDate, setChalStartDate] = useState('');
  const [chalDeadline, setChalDeadline] = useState('');
  const [chalLifecycleStatus, setChalLifecycleStatus] =
    useState<ChallengeLifecycleStatus>('active');
  const [chalResources, setChalResources] = useState<ChallengeResourceLink[]>([]);
  const [newResourceLabel, setNewResourceLabel] = useState('');
  const [newResourceUrl, setNewResourceUrl] = useState('');
  const [challengeFormError, setChallengeFormError] = useState<string | null>(null);
  const [isSavingChallenge, setIsSavingChallenge] = useState(false);

  // Admin Category & Public Settings Manager Modal
  const [isAdminCategoryModalOpen, setIsAdminCategoryModalOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [newCatEmoji, setNewCatEmoji] = useState('🚀');
  const [newCatDesc, setNewCatDesc] = useState('');

  // Admin Showcase Curation Modal state
  const [isAdminCurationModalOpen, setIsAdminCurationModalOpen] = useState(false);
  const [showcaseSubmissions, setShowcaseSubmissions] = useState<ShowcaseSubmission[]>([]);
  const [curatingSubmission, setCuratingSubmission] = useState<ShowcaseSubmission | null>(null);
  const [curateTitle, setCurateTitle] = useState('');
  const [curateSummary, setCurateSummary] = useState('');
  const [curateCategory, setCurateCategory] = useState('project-showcases');
  const [isSubmittingCuration, setIsSubmittingCuration] = useState(false);
  const [curationError, setCurationError] = useState<string | null>(null);
  const [isFeedbackModalOpen, setIsFeedbackModalOpen] = useState(false);

  const isAdmin = isSuperAdminUser(currentUser, builderProfile);
  const isModeratorOrAdmin = isAdmin || builderProfile?.role === 'moderator';
  const directoryUsers = useMentionableUsers();
  const verifiedUserIds = useMemo(() => {
    const s = new Set<string>();
    directoryUsers.forEach((u) => {
      if (u.isVerifiedStudent || u.role === 'admin' || u.role === 'moderator') {
        s.add(u.uid);
      }
    });
    if (currentUser && (isApprovedForHub || isModeratorOrAdmin)) {
      s.add(currentUser.uid);
    }
    return s;
  }, [directoryUsers, currentUser, isApprovedForHub, isModeratorOrAdmin]);
  const canPublish = canUserPublishPublicContent({
    isAuthenticated: Boolean(currentUser),
    isApprovedForHub,
    isAdmin,
    publishingDisabled: Boolean((builderProfile as any)?.publishingDisabled),
  });
  const bookmarkedIds = builderProfile?.bookmarkedPostIds || [];

  // Close category dropdown on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (
        categoryDropdownRef.current &&
        !categoryDropdownRef.current.contains(e.target as Node)
      ) {
        setIsCategoryDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Subscribe to showcase submissions for administrators
  useEffect(() => {
    if (!isAdmin) return;
    const unsub = subscribeToShowcaseSubmissions((subs) => {
      setShowcaseSubmissions(subs);
    });
    return () => unsub();
  }, [isAdmin]);

  // Subscribe to communityChallenges
  useEffect(() => {
    const unsub = subscribeToCommunityChallenges((list) => {
      setChallenges(list);
    }, isAdmin);
    return () => unsub();
  }, [isAdmin]);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setSelectedPostId(initialPostId);
  }, [initialPostId]);

  const reactingPostIdsRef = React.useRef<Set<string>>(new Set());

  // Subscribe to publicPosts (bounded to latest 40) and load rarely-changing categories & public_config once with 10-min cache
  useEffect(() => {
    seedDefaultCategoriesIfNeeded();
    let cancelled = false;

    // Never keep the community feed stuck on skeletons if Firestore's Listen stream is slow/resetting
    const loadingFallbackTimer = window.setTimeout(() => {
      if (!cancelled) setIsPostsLoading(false);
    }, 2000);

    const postsQuery = query(
      collection(db, 'publicPosts'),
      where('status', '==', 'published'),
      limit(40)
    );
    const unsubPosts = onSnapshot(
      postsQuery,
      (snap) => {
        window.clearTimeout(loadingFallbackTimer);
        const list: PublicPost[] = [];
        snap.forEach((docSnap) => {
          const p = docSnap.data() as PublicPost;
          list.push({ ...p, id: docSnap.id });
        });
        list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
        const topSlice = list.slice(0, 20);
        setFirestorePosts(topSlice);
        setIsPostsLoading(false);
        try {
          window.localStorage.setItem('buildbuds_public_posts_cache_v1', JSON.stringify(topSlice));
        } catch {
          // Ignore cache write error
        }
      },
      () => {
        window.clearTimeout(loadingFallbackTimer);
        setIsPostsLoading(false);
      }
    );

    const CACHE_TTL_MS = 10 * 60 * 1000;
    let catsFresh = false;
    let configFresh = false;
    try {
      const catsRaw = window.localStorage.getItem('buildbuds_public_cats_cache');
      const catsAt = Number(window.localStorage.getItem('buildbuds_public_cats_cache_at') || 0);
      if (catsRaw && catsAt > 0 && Date.now() - catsAt < CACHE_TTL_MS) {
        const parsed = JSON.parse(catsRaw) as PublicCategory[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          setCategories(parsed);
          catsFresh = true;
        }
      }
      const cfgRaw = window.localStorage.getItem('buildbuds_public_cfg_cache');
      const cfgAt = Number(window.localStorage.getItem('buildbuds_public_cfg_cache_at') || 0);
      if (cfgRaw && cfgAt > 0 && Date.now() - cfgAt < CACHE_TTL_MS) {
        const parsedCfg = JSON.parse(cfgRaw) as Partial<PublicCommunityConfig>;
        if (parsedCfg && typeof parsedCfg === 'object') {
          setPublicConfig((prev) => ({ ...prev, ...parsedCfg }));
          configFresh = true;
        }
      }
    } catch {
      // Ignore storage errors
    }

    if (!catsFresh) {
      getDocs(query(collection(db, 'publicCategories'), limit(25)))
        .then((snap) => {
          if (cancelled) return;
          if (snap.empty) {
            setCategories(DEFAULT_PUBLIC_CATEGORIES);
            return;
          }
          const list: PublicCategory[] = [];
          snap.forEach((docSnap) => {
            list.push({ ...(docSnap.data() as PublicCategory), id: docSnap.id });
          });
          list.sort((a, b) => (a.order || 99) - (b.order || 99));
          setCategories(list);
          try {
            window.localStorage.setItem('buildbuds_public_cats_cache', JSON.stringify(list));
            window.localStorage.setItem('buildbuds_public_cats_cache_at', String(Date.now()));
          } catch {
            // Ignore
          }
        })
        .catch(() => {
          if (!cancelled) setCategories(DEFAULT_PUBLIC_CATEGORIES);
        });
    }

    if (!configFresh) {
      getDoc(doc(db, 'community_settings', 'public_config'))
        .then((snap) => {
          if (cancelled || !snap.exists()) return;
          const data = snap.data() as Partial<PublicCommunityConfig>;
          setPublicConfig((prev) => ({ ...prev, ...data }));
          try {
            window.localStorage.setItem('buildbuds_public_cfg_cache', JSON.stringify(data));
            window.localStorage.setItem('buildbuds_public_cfg_cache_at', String(Date.now()));
          } catch {
            // Ignore
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      window.clearTimeout(loadingFallbackTimer);
      unsubPosts();
    };
  }, []);

  // Subscribe to signed-in user's notifications only when not already lifted from App
  useEffect(() => {
    if (liftedNotifications !== undefined) return;
    if (!currentUser) {
      setInternalNotifications([]);
      return;
    }
    const q = query(
      collection(db, 'userNotifications', currentUser.uid, 'items'),
      orderBy('createdAt', 'desc'),
      limit(15)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const items: UserNotificationItem[] = [];
        snap.forEach((d) => items.push({ ...(d.data() as UserNotificationItem), id: d.id }));
        setInternalNotifications(items);
      },
      () => {}
    );
    return () => unsub();
  }, [currentUser?.uid, liftedNotifications]);

  // Subscribe to creators the current user is following
  useEffect(() => {
    if (!currentUser) {
      setFollowedCreatorUids([]);
      return;
    }
    return subscribeToMyFollowing(currentUser.uid, (uids) => {
      setFollowedCreatorUids(uids);
    });
  }, [currentUser?.uid]);

  // Merge Firestore posts with initial seed posts and any cached/resolved link preview images
  const allMergedPosts = useMemo(() => {
    const map = new Map<string, PublicPost>();
    for (const p of firestorePosts) {
      map.set(p.id, p);
    }
    for (const seed of INITIAL_PUBLIC_COMMUNITY_POSTS) {
      if (!map.has(seed.id)) {
        map.set(seed.id, seed);
      }
    }
    return Array.from(map.values()).map((post) => {
      const candidateUrl = (post.gameUrl || post.websiteUrl || post.linkPreview?.url || '').trim();
      const cachedPreview = candidateUrl ? resolvedLinkPreviews[candidateUrl] : undefined;
      if (!post.linkPreview?.image && cachedPreview?.image) {
        return {
          ...post,
          linkPreview: {
            ...cachedPreview,
            ...(post.linkPreview || {}),
            image: cachedPreview.image,
            imageSource: cachedPreview.imageSource,
          },
        };
      }
      return post;
    });
  }, [firestorePosts, resolvedLinkPreviews]);

  // Load current user's reactions from localStorage cache + lightweight one-time fetch for top visible posts
  // (avoids opening 30 concurrent onSnapshot listeners on every page load)
  useEffect(() => {
    if (!currentUser || allMergedPosts.length === 0) {
      setUserReactionsMap({});
      return;
    }

    const storageKey = `buildbuds_post_reactions_${currentUser.uid}`;
    let cachedMap: Record<string, PublicReactionType[]> = {};
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        cachedMap = JSON.parse(raw) as Record<string, PublicReactionType[]>;
        setUserReactionsMap(cachedMap);
      }
    } catch {
      // Ignore parse errors
    }

    let cancelled = false;
    const postsToCheck = allMergedPosts
      .filter((p) => !p.id.startsWith('seed-'))
      .slice(0, 8)
      .filter((p) => cachedMap[p.id] === undefined);

    if (postsToCheck.length > 0) {
      Promise.all(
        postsToCheck.map(async (post) => {
          try {
            const snap = await getDoc(
              doc(db, 'publicPosts', post.id, 'reactions', currentUser.uid)
            );
            const types = snap.exists()
              ? ((snap.data() as PublicReactionDoc).types || []).slice(0, 1)
              : [];
            return { postId: post.id, types };
          } catch {
            return null;
          }
        })
      ).then((results) => {
        if (cancelled) return;
        setUserReactionsMap((prev) => {
          const next = { ...prev };
          for (const res of results) {
            if (res) {
              next[res.postId] = res.types;
            }
          }
          try {
            window.localStorage.setItem(storageKey, JSON.stringify(next));
          } catch {
            // Ignore
          }
          return next;
        });
      });
    }

    return () => {
      cancelled = true;
    };
  }, [currentUser?.uid, allMergedPosts.length]);

  const pendingReviewPosts = useMemo(
    () => allMergedPosts.filter((p) => p.status === 'pending_review'),
    [allMergedPosts]
  );

  const visiblePosts = useMemo(() => {
    return allMergedPosts.filter((post) => {
      const isMyPost = Boolean(currentUser && post.authorId === currentUser.uid);
      if (activeTab === 'review') {
        if (!isModeratorOrAdmin) return false;
        if (post.status !== 'pending_review') return false;
      } else if (post.status !== 'published') {
        if (!isMyPost && !isModeratorOrAdmin) return false;
        if (post.status === 'removed' && !isModeratorOrAdmin) return false;
      }

      // If the user explicitly selected a category in the Category Filter Dropdown,
      // match directly against that category across all posts so no category ever falsely returns empty
      if (selectedCategoryId !== 'all') {
        if (!doesPostMatchCategoryFilter(post, selectedCategoryId)) {
          return false;
        }
      } else {
        if (activeTab === 'creations') {
          const creationCats = [
            'games',
            'websites',
            'project-showcases',
            'creative-experiments',
          ];
          if (
            !creationCats.some((c) => doesPostMatchCategoryFilter(post, c))
          ) {
            return false;
          }
        } else if (activeTab === 'updates') {
          const updateCats = [
            'announcements',
            'tutorials-learning',
            'technology-discoveries',
            'community-questions',
          ];
          if (
            !updateCats.some((c) => doesPostMatchCategoryFilter(post, c))
          ) {
            return false;
          }
        }
      }

      if (activeTab === 'saved') {
        if (!bookmarkedIds.includes(post.id)) return false;
      } else if (activeTab === 'my-posts') {
        if (!isMyPost) return false;
      }

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const hay = [
          post.title,
          post.summary,
          post.body,
          post.categoryName,
          post.authorName,
          ...(post.tags || []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [
    allMergedPosts,
    currentUser,
    isModeratorOrAdmin,
    activeTab,
    selectedCategoryId,
    searchQuery,
    bookmarkedIds,
  ]);

  const sortedPosts = useMemo(() => {
    const copy = [...visiblePosts];
    if (sortBy === 'popular') {
      copy.sort(
        (a, b) =>
          (b.totalReactions || 0) * 2 +
          (b.commentCount || 0) * 3 -
          ((a.totalReactions || 0) * 2 + (a.commentCount || 0) * 3)
      );
    } else if (sortBy === 'featured') {
      copy.sort((a, b) => {
        if (a.isFeatured && !b.isFeatured) return -1;
        if (!a.isFeatured && b.isFeatured) return 1;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
    } else {
      copy.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }
    return copy;
  }, [visiblePosts, sortBy]);

  // Filtered Challenges for the dedicated Challenges View
  const filteredChallenges = useMemo(() => {
    return challenges.filter((c) => {
      if (!isAdmin && c.publishStatus !== 'published') return false;
      if (
        challengeCategoryFilter !== 'all' &&
        c.categoryId !== challengeCategoryFilter &&
        c.category !== challengeCategoryFilter
      ) {
        return false;
      }
      if (
        challengeGroupFilter !== 'all' &&
        c.learnerGroup !== challengeGroupFilter &&
        c.skillLevel !== challengeGroupFilter
      ) {
        return false;
      }
      if (
        challengeStatusFilter !== 'all' &&
        c.challengeStatus !== challengeStatusFilter
      ) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const hay = [
          c.title,
          c.summary,
          c.description,
          c.category,
          c.learnerGroup,
          c.programme || '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    challenges,
    isAdmin,
    challengeCategoryFilter,
    challengeGroupFilter,
    challengeStatusFilter,
    searchQuery,
  ]);

  const featuredBannerPost = useMemo(() => {
    const published = allMergedPosts.filter((p) => p.status === 'published');
    if (publicConfig.featuredPostId) {
      const explicit = published.find((p) => p.id === publicConfig.featuredPostId);
      if (explicit) return explicit;
    }
    return published.find((p) => p.isFeatured) || published[0] || null;
  }, [allMergedPosts, publicConfig.featuredPostId]);

  // Prioritize fast image & link preview loading across ALL visible posts:
  // 1. Immediately warm/preload browser image cache for top visible preview images
  // 2. For signed-in viewers, resolve ALL missing OG/Twitter preview images via a bounded worker queue
  //    (top cards first, generous 15s timeout so slow sites load on their own time without starving the browser)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const orderedPosts: PublicPost[] = [];
    const seenIds = new Set<string>();
    if (featuredBannerPost) {
      orderedPosts.push(featuredBannerPost);
      seenIds.add(featuredBannerPost.id);
    }
    for (const p of sortedPosts) {
      if (!seenIds.has(p.id)) {
        orderedPosts.push(p);
        seenIds.add(p.id);
      }
    }
    if (orderedPosts.length === 0) return;

    const warmImageUrl = (src?: string, highPriority = false) => {
      if (!src || !src.startsWith('https://') || preloadedImageUrlsRef.current.has(src)) return;
      preloadedImageUrlsRef.current.add(src);
      try {
        const preloadLink = document.createElement('link');
        preloadLink.rel = 'preload';
        preloadLink.as = 'image';
        if (highPriority) {
          preloadLink.setAttribute('fetchpriority', 'high');
        }
        preloadLink.href = src;
        document.head.appendChild(preloadLink);
      } catch {
        // Ignore head append errors
      }
      const img = new window.Image();
      img.decoding = 'async';
      img.src = src;
    };

    orderedPosts.slice(0, 12).forEach((post, idx) => {
      const rawUploaded = post.media?.[0]?.secureUrl;
      const candidateSrc = rawUploaded
        ? getCloudinaryResponsiveUrl(rawUploaded, 'feed')
        : post.linkPreview?.image || '';
      warmImageUrl(candidateSrc, idx < 4);
    });

    const user = auth.currentUser;
    if (!user) return;

    const missingPreviewPosts = orderedPosts.filter((p) => {
      const hasUploaded = Boolean(p.media?.[0]?.secureUrl);
      const hasPreviewImg = Boolean(p.linkPreview?.image);
      const liveUrl = (p.gameUrl || p.websiteUrl || '').trim();
      return (
        !hasUploaded &&
        !hasPreviewImg &&
        liveUrl.startsWith('https://') &&
        !resolvedLinkPreviewsRef.current[liveUrl] &&
        !requestedPreviewUrlsRef.current.has(liveUrl)
      );
    });

    if (missingPreviewPosts.length === 0) return;

    missingPreviewPosts.forEach((p) => {
      const url = (p.gameUrl || p.websiteUrl || '').trim();
      if (url) requestedPreviewUrlsRef.current.add(url);
    });
    setResolvingPreviewPostIds((prev) => {
      const next = { ...prev };
      missingPreviewPosts.forEach((p) => {
        next[p.id] = true;
      });
      return next;
    });

    user
      .getIdToken()
      .then((token) => {
        if (!isMountedRef.current) return;
        const queue = [...missingPreviewPosts];
        const workerCount = Math.min(4, queue.length);

        const processNext = async (): Promise<void> => {
          while (queue.length > 0 && isMountedRef.current) {
            const p = queue.shift();
            if (!p) break;
            const url = (p.gameUrl || p.websiteUrl || '').trim();
            const controller = new AbortController();
            const timeoutId = window.setTimeout(() => controller.abort(), 15000);

            try {
              const res = await fetch('/api/link-preview', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({ url }),
                signal: controller.signal,
              });
              if (res.ok) {
                const data = (await res.json()) as PostLinkPreview;
                if (isMountedRef.current && data && data.url) {
                  if (data.image) {
                    warmImageUrl(data.image, true);
                  }
                  setResolvedLinkPreviews((prev) => {
                    const merged = { ...prev, [url]: data };
                    try {
                      const existingRaw = window.localStorage.getItem(
                        'buildbuds_link_preview_cache_v1'
                      );
                      const existing = existingRaw
                        ? (JSON.parse(existingRaw) as Record<
                            string,
                            { expiresAt: number; data: PostLinkPreview }
                          >)
                        : {};
                      existing[url] = {
                        // Cache rich image previews for 24h; cache empty results briefly (2m) so slow hosts can retry
                        expiresAt:
                          Date.now() + (data.image ? 24 * 60 * 60 * 1000 : 2 * 60 * 1000),
                        data,
                      };
                      window.localStorage.setItem(
                        'buildbuds_link_preview_cache_v1',
                        JSON.stringify(existing)
                      );
                    } catch {
                      // Ignore cache errors
                    }
                    return merged;
                  });
                }
              }
            } catch {
              // Non-fatal preview enrichment fallback
            } finally {
              window.clearTimeout(timeoutId);
              if (isMountedRef.current) {
                setResolvingPreviewPostIds((prev) => {
                  if (!prev[p.id]) return prev;
                  const next = { ...prev };
                  delete next[p.id];
                  return next;
                });
              }
            }
          }
        };

        for (let i = 0; i < workerCount; i++) {
          void processNext();
        }
      })
      .catch(() => {
        if (isMountedRef.current) {
          setResolvingPreviewPostIds((prev) => {
            const next = { ...prev };
            missingPreviewPosts.forEach((p) => {
              delete next[p.id];
            });
            return next;
          });
        }
      });
  }, [featuredBannerPost, sortedPosts, currentUser?.uid]);

  const trendingTags = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const p of allMergedPosts) {
      if (p.status !== 'published') continue;
      for (const tag of p.tags || []) {
        counts[tag] = (counts[tag] || 0) + 1;
      }
    }
    return Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([tag, count]) => ({ tag, count }));
  }, [allMergedPosts]);

  const selectedDetailPost = useMemo(() => {
    if (!selectedPostId) return null;
    return allMergedPosts.find((p) => p.id === selectedPostId) || null;
  }, [allMergedPosts, selectedPostId]);

  const unreadNotifCount = notifications.filter((n) => !n.read).length;

  const handleOpenPostDetail = (postId: string) => {
    setSelectedPostId(postId);
    window.history.pushState({}, '', `/community/posts/${postId}`);
  };

  const handleClosePostDetail = () => {
    setSelectedPostId(null);
    if (window.location.pathname.startsWith('/community/posts/')) {
      window.history.pushState({}, '', '/community');
    }
  };

  const handleOpenMemberProfile = (info: {
    uid: string;
    displayName: string;
    avatarUrl?: string;
    role?: string;
  }) => {
    const dirMatch = directoryUsers.find((u) => u.uid === info.uid);
    const selfMatch =
      currentUser && builderProfile && currentUser.uid === info.uid ? builderProfile : null;
    setViewingMemberProfile(
      buildPublicMemberProfileSummary({
        uid: info.uid,
        displayName: selfMatch?.displayName || dirMatch?.displayName || info.displayName,
        avatarUrl: selfMatch?.avatarUrl || dirMatch?.avatarUrl || info.avatarUrl,
        avatarColor: selfMatch?.avatarColor || dirMatch?.avatarColor,
        role: selfMatch?.role || dirMatch?.role || info.role,
        isVerifiedStudent:
          Boolean(dirMatch?.isVerifiedStudent) || verifiedUserIds.has(info.uid),
        schoolName: selfMatch?.schoolName || dirMatch?.schoolName,
        gradeLevel: selfMatch?.gradeLevel,
        primaryInterest: selfMatch?.primaryInterest,
        createdAt: selfMatch?.createdAt,
        isApprovedStudent: selfMatch?.isApprovedStudent,
        studentAccessStatus: selfMatch?.studentAccessStatus,
        accountType: selfMatch?.accountType,
      })
    );
  };

  const handleCreatePostClick = () => {
    if (!canPublish) return;
    setEditingPost(null);
    setIsComposerOpen(true);
  };

  const handleQuickReact = async (postId: string, type: PublicReactionType) => {
    if (!currentUser || !builderProfile) {
      onRequireAuth('react to community posts');
      return;
    }
    if (reactingPostIdsRef.current.has(postId)) {
      return;
    }
    triggerHapticFeedback('light');
    reactingPostIdsRef.current.add(postId);

    const targetPost = allMergedPosts.find((p) => p.id === postId);
    const existingTypes = userReactionsMap[postId] || [];
    if (targetPost) {
      const optimistic = computeSinglePostReactionTransition(
        targetPost.reactionCounts,
        existingTypes,
        type
      );
      setUserReactionsMap((prev) => {
        const next = { ...prev, [postId]: optimistic.updatedTypes };
        try {
          window.localStorage.setItem(
            `buildbuds_post_reactions_${currentUser.uid}`,
            JSON.stringify(next)
          );
        } catch {
          // Ignore
        }
        return next;
      });
      setFirestorePosts((prev) => {
        const existsInList = prev.some((p) => p.id === postId);
        if (existsInList) {
          return prev.map((p) =>
            p.id === postId
              ? {
                  ...p,
                  reactionCounts: optimistic.reactionCounts,
                  totalReactions: optimistic.totalReactions,
                }
              : p
          );
        }
        return [
          ...prev,
          {
            ...targetPost,
            reactionCounts: optimistic.reactionCounts,
            totalReactions: optimistic.totalReactions,
          },
        ];
      });
    }

    try {
      const res = await togglePublicPostReaction(postId, type);
      setUserReactionsMap((prev) => {
        const next = { ...prev, [postId]: res.updatedTypes };
        try {
          window.localStorage.setItem(
            `buildbuds_post_reactions_${currentUser.uid}`,
            JSON.stringify(next)
          );
        } catch {
          // Ignore
        }
        return next;
      });
    } catch {
      // Optimistic state already applied
    } finally {
      reactingPostIdsRef.current.delete(postId);
    }
  };

  const handleToggleBookmark = async (postId: string) => {
    if (!currentUser || !builderProfile) {
      onRequireAuth('save and bookmark posts');
      return;
    }
    const currentlyBookmarked = bookmarkedIds.includes(postId);
    const nextIds = currentlyBookmarked
      ? bookmarkedIds.filter((id) => id !== postId)
      : [...bookmarkedIds, postId];

    onProfileUpdated({
      ...builderProfile,
      bookmarkedPostIds: nextIds,
    });

    try {
      await toggleBookmarkPublicPost(currentUser.uid, postId, currentlyBookmarked);
    } catch {
      // Ignore
    }
  };

  const handleMarkNotificationRead = async (notif: UserNotificationItem) => {
    if (onSelectNotification) {
      setIsNotifOpen(false);
      onSelectNotification(notif);
      return;
    }
    if (!currentUser) return;
    try {
      await updateDoc(doc(db, 'userNotifications', currentUser.uid, 'items', notif.id), {
        read: true,
      });
    } catch {
      // Ignore
    }
    if (notif.actionUrl) {
      setIsNotifOpen(false);
      onNavigate(notif.actionUrl);
    }
  };

  const handleToggleFollowCreator = async (
    creatorUid: string,
    creatorName: string,
    currentlyFollowing: boolean
  ) => {
    if (!currentUser || !builderProfile) {
      onRequireAuth(`follow ${creatorName}`);
      return;
    }
    if (currentlyFollowing) {
      await unfollowCreator(creatorUid);
    } else {
      await followCreator({
        creatorUid,
        creatorName,
        followerProfile: builderProfile,
      });
    }
  };

  const handleModeratorDecision = async (
    post: PublicPost,
    decision: 'published' | 'hidden'
  ) => {
    if (!isModeratorOrAdmin) return;
    setModeratingPostId(post.id);
    try {
      await moderatePublicPostStatus({ post, newStatus: decision });
    } catch (err) {
      console.warn('Moderator decision error:', err);
    } finally {
      setModeratingPostId(null);
    }
  };

  // Admin Challenge Composer helpers
  const openNewChallengeModal = () => {
    setEditingChallenge(null);
    setChalTitle('');
    setChalSummary('');
    setChalDescription('');
    setChalCategoryId(CHALLENGE_CATEGORY_OPTIONS[0].id);
    setChalLearnerGroup(CHALLENGE_LEARNER_GROUPS[0]);
    setChalSkillLevel('All Levels');
    setChalProgramme('');
    setChalInstructions('');
    setChalStartDate(new Date().toISOString().slice(0, 10));
    setChalDeadline('');
    setChalLifecycleStatus('active');
    setChalResources([]);
    setNewResourceLabel('');
    setNewResourceUrl('');
    setChallengeFormError(null);
    setIsChallengeModalOpen(true);
  };

  const openEditChallengeModal = (challenge: CommunityChallenge) => {
    setEditingChallenge(challenge);
    setChalTitle(challenge.title);
    setChalSummary(challenge.summary);
    setChalDescription(challenge.description);
    setChalCategoryId(challenge.categoryId || CHALLENGE_CATEGORY_OPTIONS[0].id);
    setChalLearnerGroup(challenge.learnerGroup || CHALLENGE_LEARNER_GROUPS[0]);
    setChalSkillLevel(challenge.skillLevel || 'All Levels');
    setChalProgramme(challenge.programme || '');
    setChalInstructions(challenge.instructions || '');
    setChalStartDate(challenge.startDate || '');
    setChalDeadline(challenge.deadline || '');
    setChalLifecycleStatus(challenge.challengeStatus || 'active');
    setChalResources(challenge.resources || []);
    setNewResourceLabel('');
    setNewResourceUrl('');
    setChallengeFormError(null);
    setIsChallengeModalOpen(true);
  };

  const handleAddChallengeResource = () => {
    if (!newResourceLabel.trim() || !newResourceUrl.trim()) return;
    setChalResources((prev) => [
      ...prev,
      { title: newResourceLabel.trim(), url: newResourceUrl.trim() },
    ]);
    setNewResourceLabel('');
    setNewResourceUrl('');
  };

  const handleSaveChallenge = async (publishStatus: ChallengePublishStatus) => {
    if (!isAdmin) return;
    setChallengeFormError(null);
    setIsSavingChallenge(true);
    try {
      const catOpt =
        CHALLENGE_CATEGORY_OPTIONS.find((c) => c.id === chalCategoryId) ||
        CHALLENGE_CATEGORY_OPTIONS[0];
      await saveCommunityChallenge({
        existingChallengeId: editingChallenge?.id,
        title: chalTitle,
        summary: chalSummary,
        description: chalDescription,
        category: catOpt.label,
        categoryId: catOpt.id,
        learnerGroup: chalLearnerGroup,
        skillLevel: chalSkillLevel,
        programme: chalProgramme,
        instructions: chalInstructions,
        resources: chalResources,
        startDate: chalStartDate,
        deadline: chalDeadline,
        challengeStatus: chalLifecycleStatus,
        publishStatus,
        accentColor: '#FFF025',
      });
      setIsChallengeModalOpen(false);
      setEditingChallenge(null);
    } catch (err) {
      setChallengeFormError(
        err instanceof Error ? err.message : 'Failed to save challenge.'
      );
    } finally {
      setIsSavingChallenge(false);
    }
  };

  const handleDeleteChallenge = async (challengeId: string) => {
    if (!isAdmin) return;
    try {
      await deleteCommunityChallenge(challengeId);
      if (selectedChallenge?.id === challengeId) {
        setSelectedChallenge(null);
      }
    } catch (err) {
      console.warn('Failed to delete challenge:', err);
    }
  };

  const handleAdminAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || !newCatName.trim()) return;
    const slug = newCatName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const catDoc: PublicCategory = {
      id: slug || `cat-${Date.now()}`,
      name: newCatName.trim(),
      slug: slug || `cat-${Date.now()}`,
      emoji: newCatEmoji.trim() || '🚀',
      description: newCatDesc.trim() || `Community posts in ${newCatName.trim()}`,
      order: categories.length + 1,
      isActive: true,
      updatedAt: new Date().toISOString(),
    };
    await setDoc(doc(db, 'publicCategories', catDoc.id), catDoc);
    setNewCatName('');
    setNewCatDesc('');
  };

  const handleAdminToggleCategoryActive = async (cat: PublicCategory) => {
    if (!isAdmin) return;
    await setDoc(
      doc(db, 'publicCategories', cat.id),
      {
        ...cat,
        isActive: !cat.isActive,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  };

  const handleStartCuratingSubmission = (sub: ShowcaseSubmission) => {
    setCurationError(null);
    setCuratingSubmission(sub);
    setCurateTitle(sub.title || `${sub.creatorName}'s Creation`);
    setCurateSummary(sub.description || '');
    setCurateCategory(
      sub.linkCategory === 'games' || sub.linkCategory === 'game'
        ? 'games'
        : sub.linkCategory === 'websites' || sub.linkCategory === 'website'
        ? 'websites'
        : 'project-showcases'
    );
  };

  const handleExecuteCuration = async (approved: boolean) => {
    if (!curatingSubmission) return;
    setIsSubmittingCuration(true);
    setCurationError(null);
    try {
      const cat = categories.find((c) => c.id === curateCategory) || categories[0];
      await adminCurateShowcaseSubmission(curatingSubmission.id, {
        title: curateTitle.trim() || curatingSubmission.title,
        summary: curateSummary.trim() || curateTitle.trim(),
        body: curateSummary.trim() || curateTitle.trim(),
        categoryId: curateCategory,
        categoryName: cat?.name || 'Project Showcases',
        tags: [curatingSubmission.linkCategory || 'Showcase', 'Student Builder'],
        status: approved ? 'approved' : 'rejected',
        adminNotes: approved
          ? 'Curated and published to public showcase.'
          : 'Submission not selected for public showcase at this time.',
      });
      setCuratingSubmission(null);
    } catch (err) {
      setCurationError(
        err instanceof Error ? err.message : 'Failed to update showcase submission.'
      );
    } finally {
      setIsSubmittingCuration(false);
    }
  };

  const activeCategories = categories.filter((c) => c.isActive);
  const selectedCategoryObj = activeCategories.find((c) => c.id === selectedCategoryId);

  const bannerHeadlineText =
    publicConfig.featuredBannerHeadline &&
    publicConfig.featuredBannerHeadline.toLowerCase() !==
      'discover what young minds are building.'
      ? publicConfig.featuredBannerHeadline
      : 'Discover What Young Minds Are Building';

  return (
    <div
      className={`min-h-screen font-sans flex flex-col transition-colors duration-300 ${
        isDark ? 'bg-[#080811] text-white' : 'bg-[#FAFAFA] text-black'
      }`}
    >
      {/* Public Community Navigation Header */}
      <header
        className={`sticky top-0 z-40 backdrop-blur-md border-b-3 border-black transition-colors duration-300 ${
          isDark ? 'bg-[#0b0b16]/95 text-white' : 'bg-white/95 text-black'
        }`}
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-3">
          {/* Left: Brand Logo + Compact Primary Navigation */}
          <div className="flex items-center gap-3 lg:gap-5 min-w-0">
            <button
              type="button"
              onClick={() => {
                if (isStandaloneApp) {
                  setActiveTab('all');
                  setSelectedCategoryId('all');
                  onNavigate('/community');
                  return;
                }
                onNavigate('/home');
              }}
              title={isStandaloneApp ? 'Build Buds Community Home' : 'Visit Build Buds Website Home'}
              className="focus:outline-none cursor-pointer text-left shrink-0"
            >
              <BrandLogo size="sm" />
            </button>

            <nav
              className="hidden lg:flex items-center gap-1.5"
              aria-label="Public Community Navigation"
            >
              <button
                type="button"
                onClick={() => {
                  setActiveTab('all');
                  setSelectedCategoryId('all');
                  onNavigate('/community');
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer border-2 transition-all ${
                  activeTab === 'all'
                    ? 'bg-[#FFF025] text-black border-black brand-shadow-sm'
                    : isDark
                    ? 'border-transparent text-slate-200 hover:bg-white/10'
                    : 'border-transparent text-slate-800 hover:bg-slate-100'
                }`}
              >
                All Feed
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('creations');
                  setSelectedCategoryId('all');
                  onNavigate('/community/creations');
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer border-2 transition-all ${
                  activeTab === 'creations'
                    ? 'bg-[#FFF025] text-black border-black brand-shadow-sm'
                    : isDark
                    ? 'border-transparent text-slate-200 hover:bg-white/10'
                    : 'border-transparent text-slate-800 hover:bg-slate-100'
                }`}
              >
                Explore Creations
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('updates');
                  setSelectedCategoryId('all');
                  onNavigate('/community/updates');
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer border-2 transition-all ${
                  activeTab === 'updates'
                    ? 'bg-[#FFF025] text-black border-black brand-shadow-sm'
                    : isDark
                    ? 'border-transparent text-slate-200 hover:bg-white/10'
                    : 'border-transparent text-slate-800 hover:bg-slate-100'
                }`}
              >
                Latest Updates
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('challenges');
                  onNavigate('/community/challenges');
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer border-2 transition-all flex items-center gap-1.5 ${
                  activeTab === 'challenges'
                    ? 'bg-[#FFF025] text-black border-black brand-shadow-sm'
                    : isDark
                    ? 'border-transparent text-slate-200 hover:bg-white/10'
                    : 'border-transparent text-slate-800 hover:bg-slate-100'
                }`}
              >
                <Trophy className="w-3.5 h-3.5 text-[#C15D00] shrink-0" />
                <span>Challenges</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveTab('contributors');
                  onNavigate('/community/contributors');
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer border-2 transition-all flex items-center gap-1.5 ${
                  activeTab === 'contributors'
                    ? 'bg-[#FFF025] text-black border-black brand-shadow-sm'
                    : isDark
                    ? 'border-transparent text-slate-200 hover:bg-white/10'
                    : 'border-transparent text-slate-800 hover:bg-slate-100'
                }`}
              >
                <Users className="w-3.5 h-3.5 text-[#B11469] shrink-0" />
                <span>Contributors</span>
              </button>

              {isModeratorOrAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('review');
                    onNavigate('/community?tab=review');
                  }}
                  className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer border-2 transition-all flex items-center gap-1.5 ${
                    activeTab === 'review'
                      ? 'bg-[#FFF025] text-black border-black brand-shadow-sm'
                      : isDark
                      ? 'border-transparent text-emerald-300 hover:bg-white/10'
                      : 'border-transparent text-emerald-800 hover:bg-emerald-50'
                  }`}
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>Review Queue</span>
                  {pendingReviewPosts.length > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-[#B11469] text-white text-[10px] font-black">
                      {pendingReviewPosts.length}
                    </span>
                  )}
                </button>
              )}
            </nav>
          </div>

          {/* Right: Search + Inbox Bell + Plus Button (Role-Gated) + UserAccountMenu */}
          <div className="flex items-center gap-2 shrink-0">
            <div className="relative hidden md:block">
              <Search
                className={`w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none ${
                  isDark ? 'text-slate-400' : 'text-slate-500'
                }`}
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  activeTab === 'challenges' ? 'Search challenges...' : 'Search creations...'
                }
                className={`pl-8 pr-3 py-1.5 text-xs font-semibold rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] w-40 lg:w-52 transition-all ${
                  isDark
                    ? 'bg-[#171726] text-white placeholder:text-slate-400 focus:bg-[#1f1f33]'
                    : 'bg-slate-50 text-black placeholder:text-slate-400 focus:bg-white'
                }`}
              />
            </div>

            {currentUser && onOpenInbox && (
              <button
                type="button"
                onClick={onOpenInbox}
                title="Open Inbox Center"
                aria-label="Open Inbox Center"
                className={`relative w-9 h-9 rounded-xl border-2 border-black flex items-center justify-center cursor-pointer transition-colors shrink-0 ${
                  isDark
                    ? 'bg-[#171726] hover:bg-[#232338] text-white'
                    : 'bg-white hover:bg-slate-100 text-black'
                }`}
              >
                <Bell className="w-4 h-4" />
                {unreadNotifCount > 0 && (
                  <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#B11469] text-white text-[10px] font-black border border-black flex items-center justify-center">
                    {unreadNotifCount > 9 ? '9+' : unreadNotifCount}
                  </span>
                )}
              </button>
            )}

            {/* Role-Based Publishing Permission: Clean icon-only "+" button for Approved Student Hub Members & Admins */}
            {canPublish && (
              <button
                type="button"
                onClick={handleCreatePostClick}
                title="Share Creation / Post"
                aria-label="Share Creation / Post"
                className="w-9 h-9 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black flex items-center justify-center brand-shadow-sm cursor-pointer transition-transform hover:-translate-y-0.5 shrink-0"
              >
                <Plus className="w-4 h-4 stroke-[2.75]" />
              </button>
            )}

            {/* User Account / Profile Menu placed at extreme right (includes Notifications & Dark Mode) */}
            <UserAccountMenu
              currentUser={currentUser}
              builderProfile={builderProfile}
              studentAccessStatus={studentAccessStatus}
              isApprovedForHub={isApprovedForHub}
              isAuthChecking={isAuthChecking}
              notifications={notifications}
              onSelectNotification={handleMarkNotificationRead}
              onOpenInbox={onOpenInbox}
              onSignInClick={() =>
                onRequireAuth('sign in to your Build Buds account', undefined, 'signin')
              }
              onJoinClick={() =>
                onRequireAuth(
                  'create your Build Buds account to explore creations, react, and comment',
                  undefined,
                  'join'
                )
              }
              onSignOut={onSignOut}
              onNavigate={onNavigate}
              onOpenCurationModal={() => setIsAdminCurationModalOpen(true)}
              onOpenCategoriesModal={() => setIsAdminCategoryModalOpen(true)}
              onOpenChallengesModal={() => {
                setActiveTab('challenges');
                onNavigate('/community/challenges');
                openNewChallengeModal();
              }}
            />

            <button
              type="button"
              onClick={() => setIsMobileNavOpen(!isMobileNavOpen)}
              className={`lg:hidden p-2 rounded-xl border-2 border-black cursor-pointer ${
                isDark ? 'bg-[#171726] text-white' : 'bg-white text-black'
              }`}
              aria-label="Toggle mobile menu"
            >
              {isMobileNavOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {/* Mobile Drawer */}
        {isMobileNavOpen && (
          <div
            className={`lg:hidden border-t-2 border-black px-4 py-4 space-y-2 ${
              isDark ? 'bg-[#12121e] text-white' : 'bg-white text-black'
            }`}
          >
            <div className="grid grid-cols-2 gap-2">
              {!isStandaloneApp && (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileNavOpen(false);
                    onNavigate('/home');
                  }}
                  className={`py-2 px-3 rounded-xl border-2 border-black text-xs font-black text-left ${
                    isDark ? 'bg-[#1a1a2e] text-white' : 'bg-white text-black'
                  }`}
                >
                  Website Home
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setActiveTab('all');
                  setSelectedCategoryId('all');
                  onNavigate('/community');
                }}
                className={`py-2 px-3 rounded-xl border-2 border-black text-xs font-black text-left ${
                  activeTab === 'all'
                    ? 'bg-[#FFF025] text-black'
                    : isDark
                    ? 'bg-[#1a1a2e] text-white'
                    : 'bg-white text-black'
                }`}
              >
                Community Feed
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setActiveTab('creations');
                  setSelectedCategoryId('all');
                  onNavigate('/community/creations');
                }}
                className={`py-2 px-3 rounded-xl border-2 border-black text-xs font-black text-left ${
                  activeTab === 'creations'
                    ? 'bg-[#FFF025] text-black'
                    : isDark
                    ? 'bg-[#1a1a2e] text-white'
                    : 'bg-white text-black'
                }`}
              >
                Explore Creations
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setActiveTab('updates');
                  setSelectedCategoryId('all');
                  onNavigate('/community/updates');
                }}
                className={`py-2 px-3 rounded-xl border-2 border-black text-xs font-black text-left ${
                  activeTab === 'updates'
                    ? 'bg-[#FFF025] text-black'
                    : isDark
                    ? 'bg-[#1a1a2e] text-white'
                    : 'bg-white text-black'
                }`}
              >
                Latest Updates
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setActiveTab('challenges');
                  onNavigate('/community/challenges');
                }}
                className={`py-2 px-3 rounded-xl border-2 border-black text-xs font-black text-left ${
                  activeTab === 'challenges'
                    ? 'bg-[#FFF025] text-black'
                    : isDark
                    ? 'bg-[#1a1a2e] text-white'
                    : 'bg-white text-black'
                }`}
              >
                Challenges
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setActiveTab('contributors');
                  onNavigate('/community/contributors');
                }}
                className={`py-2 px-3 rounded-xl border-2 border-black text-xs font-black text-left ${
                  activeTab === 'contributors'
                    ? 'bg-[#FFF025] text-black'
                    : isDark
                    ? 'bg-[#1a1a2e] text-white'
                    : 'bg-white text-black'
                }`}
              >
                Contributors
              </button>
              {canPublish && (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileNavOpen(false);
                    handleCreatePostClick();
                  }}
                  className="py-2 px-3 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black text-left"
                >
                  + Share Creation
                </button>
              )}
              {isModeratorOrAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileNavOpen(false);
                    setActiveTab('review');
                    onNavigate('/community?tab=review');
                  }}
                  className="py-2 px-3 rounded-xl border-2 border-black bg-emerald-400 text-black text-xs font-black text-left"
                >
                  🛡️ Review Queue ({pendingReviewPosts.length})
                </button>
              )}
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileNavOpen(false);
                    onNavigate('/admin/student-access');
                  }}
                  className="py-2 px-3 rounded-xl border-2 border-black bg-[#B11469] text-white text-xs font-black text-left col-span-2"
                >
                  🛡️ Manage Student Access Requests
                </button>
              )}
            </div>
          </div>
        )}
      </header>

      {/* Main Content Container */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-10">
        {activeTab === 'challenges' ? (
          /* ============================================================================
             DEDICATED COMMUNITY CHALLENGES SECTION
             ============================================================================ */
          <section aria-label="Community Challenges" className="space-y-8">
            {/* Challenges Header Banner */}
            <div
              className={`rounded-3xl border-3 border-black brand-shadow overflow-hidden ${
                isDark ? 'bg-[#121222]' : 'bg-[#FFFDF5]'
              }`}
            >
              <div className="bg-[#FFF025] border-b-3 border-black px-6 sm:px-8 py-6 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1.5 text-xs font-black uppercase tracking-wider text-black">
                    <Trophy className="w-4 h-4 text-[#B11469]" />
                    <span>Build Buds Creative Missions & Challenges</span>
                  </div>
                  <h1 className="font-chewy text-3xl sm:text-4xl text-black">
                    Take On a Real Building Challenge
                  </h1>
                  <p className="text-xs sm:text-sm font-bold text-black/80 max-w-2xl">
                    Explore creative coding, web design, game development, and STEM challenges
                    crafted by the Build Buds mentor team.
                  </p>
                </div>

                {isAdmin && (
                  <button
                    type="button"
                    onClick={openNewChallengeModal}
                    className="inline-flex items-center gap-2 px-5 py-3 rounded-2xl border-2 border-black bg-black hover:bg-slate-900 text-[#FFF025] text-xs sm:text-sm font-black cursor-pointer brand-shadow-sm"
                  >
                    <Plus className="w-4 h-4 stroke-[2.5]" />
                    <span>+ Create New Challenge</span>
                  </button>
                )}
              </div>

              {/* Challenge Filter Dropdowns Bar */}
              <div
                className={`p-5 sm:px-8 flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${
                  isDark ? 'bg-[#121222] text-white' : 'bg-[#FFFDF5] text-black'
                }`}
              >
                <div className="relative flex-1 max-w-md">
                  <Search
                    className={`w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 ${
                      isDark ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search challenges by topic, tool, or programme..."
                    className={`w-full pl-10 pr-4 py-2.5 text-xs sm:text-sm font-semibold rounded-2xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                      isDark
                        ? 'bg-[#1b1b2f] text-white placeholder:text-slate-400'
                        : 'bg-white text-black placeholder:text-slate-400'
                    }`}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  {/* Category Filter Dropdown */}
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`text-[11px] font-black uppercase tracking-wider ${
                        isDark ? 'text-slate-300' : 'text-slate-600'
                      }`}
                    >
                      Category:
                    </span>
                    <select
                      aria-label="Filter challenges by category"
                      value={challengeCategoryFilter}
                      onChange={(e) => setChallengeCategoryFilter(e.target.value)}
                      className={`px-3 py-2 rounded-xl border-2 border-black text-xs font-black cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                        isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                      }`}
                    >
                      <option value="all">All Categories</option>
                      {CHALLENGE_CATEGORY_OPTIONS.map((cat) => (
                        <option key={cat.id} value={cat.id}>
                          {cat.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Learner Group / Skill Filter Dropdown */}
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`text-[11px] font-black uppercase tracking-wider ${
                        isDark ? 'text-slate-300' : 'text-slate-600'
                      }`}
                    >
                      Group:
                    </span>
                    <select
                      aria-label="Filter challenges by learner group"
                      value={challengeGroupFilter}
                      onChange={(e) => setChallengeGroupFilter(e.target.value)}
                      className={`px-3 py-2 rounded-xl border-2 border-black text-xs font-black cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                        isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                      }`}
                    >
                      <option value="all">All Builders & Levels</option>
                      {CHALLENGE_LEARNER_GROUPS.map((grp) => (
                        <option key={grp} value={grp}>
                          {grp}
                        </option>
                      ))}
                      <option value="Beginner">Skill: Beginner</option>
                      <option value="Intermediate">Skill: Intermediate</option>
                      <option value="Advanced">Skill: Advanced</option>
                    </select>
                  </div>

                  {/* Lifecycle Status Filter Dropdown */}
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`text-[11px] font-black uppercase tracking-wider ${
                        isDark ? 'text-slate-300' : 'text-slate-600'
                      }`}
                    >
                      Status:
                    </span>
                    <select
                      aria-label="Filter challenges by status"
                      value={challengeStatusFilter}
                      onChange={(e) =>
                        setChallengeStatusFilter(
                          e.target.value as 'all' | ChallengeLifecycleStatus
                        )
                      }
                      className={`px-3 py-2 rounded-xl border-2 border-black text-xs font-black cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                        isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                      }`}
                    >
                      <option value="all">All Statuses</option>
                      <option value="active">🟢 Active</option>
                      <option value="upcoming">🕒 Upcoming</option>
                      <option value="completed">🏁 Completed</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            {/* Challenges Grid or Authentic Empty State */}
            {filteredChallenges.length === 0 ? (
              <div
                className={`p-10 sm:p-14 rounded-3xl border-3 border-black brand-shadow text-center space-y-4 max-w-2xl mx-auto ${
                  isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                }`}
              >
                <div className="w-16 h-16 rounded-2xl border-2 border-black bg-[#FFF025] text-black flex items-center justify-center mx-auto brand-shadow-sm">
                  <Trophy className="w-8 h-8" />
                </div>
                <h2 className="font-chewy text-2xl sm:text-3xl">
                  {challenges.filter((c) => c.publishStatus === 'published').length === 0
                    ? 'New Community Challenges Coming Soon'
                    : 'No Challenges Match Your Current Filters'}
                </h2>
                <p
                  className={`text-sm font-medium max-w-md mx-auto leading-relaxed ${
                    isDark ? 'text-slate-300' : 'text-slate-600'
                  }`}
                >
                  {challenges.filter((c) => c.publishStatus === 'published').length === 0
                    ? 'Our mentors are preparing the next official Build Buds challenge. Check back soon or explore student creations in the meantime!'
                    : 'Try resetting your category, learner group, or status filters to see all available challenges.'}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  {challenges.filter((c) => c.publishStatus === 'published').length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setChallengeCategoryFilter('all');
                        setChallengeGroupFilter('all');
                        setChallengeStatusFilter('all');
                        setSearchQuery('');
                      }}
                      className="px-5 py-2.5 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black brand-shadow-sm cursor-pointer"
                    >
                      Reset Challenge Filters
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('creations');
                      onNavigate('/community/creations');
                    }}
                    className={`px-5 py-2.5 rounded-xl border-2 border-black text-xs font-black cursor-pointer ${
                      isDark
                        ? 'bg-[#1b1b2f] hover:bg-white/10 text-white'
                        : 'bg-slate-100 hover:bg-slate-200 text-black'
                    }`}
                  >
                    Explore Student Creations
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={openNewChallengeModal}
                      className="px-5 py-2.5 rounded-xl border-2 border-black bg-[#B11469] text-white text-xs font-black brand-shadow-sm cursor-pointer"
                    >
                      + Publish First Challenge
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {filteredChallenges.map((chal) => {
                  const statusBadge =
                    chal.challengeStatus === 'active'
                      ? { label: 'Active Challenge', bg: 'bg-emerald-400 text-black' }
                      : chal.challengeStatus === 'upcoming'
                      ? { label: 'Upcoming', bg: 'bg-[#FFF025] text-black' }
                      : { label: 'Completed', bg: 'bg-slate-300 text-black' };

                  return (
                    <article
                      key={chal.id}
                      className={`rounded-2xl border-3 border-black brand-shadow p-4 sm:p-5 flex flex-col justify-between gap-3 transition-transform hover:-translate-y-0.5 ${
                        isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                      }`}
                    >
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`px-2.5 py-0.5 rounded-lg border-2 border-black text-[11px] font-black uppercase ${statusBadge.bg}`}
                            >
                              {statusBadge.label}
                            </span>
                            <span className="px-2.5 py-0.5 rounded-lg border-2 border-black bg-[#B11469] text-white text-[11px] font-black">
                              {chal.category}
                            </span>
                            {chal.publishStatus !== 'published' && (
                              <span className="px-2 py-0.5 rounded-lg border-2 border-black bg-amber-300 text-black text-[10px] font-black uppercase">
                                {chal.publishStatus}
                              </span>
                            )}
                          </div>

                          {isAdmin && (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => openEditChallengeModal(chal)}
                                title="Edit challenge"
                                className={`p-1.5 rounded-xl border-2 border-black cursor-pointer ${
                                  isDark
                                    ? 'bg-[#1b1b2f] hover:bg-[#FFF025] hover:text-black text-white'
                                    : 'bg-slate-100 hover:bg-[#FFF025] text-black'
                                }`}
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteChallenge(chal.id)}
                                title="Delete challenge"
                                className="p-1.5 rounded-xl border-2 border-black bg-rose-100 hover:bg-rose-600 text-rose-700 hover:text-white cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>

                        <div>
                          <h3
                            onClick={() => setSelectedChallenge(chal)}
                            className="font-chewy text-xl sm:text-2xl cursor-pointer hover:text-[#FFF025] transition-colors leading-snug"
                          >
                            {chal.title}
                          </h3>
                          <p
                            className={`mt-1 text-xs sm:text-sm font-medium leading-relaxed line-clamp-2 ${
                              isDark ? 'text-slate-300' : 'text-slate-700'
                            }`}
                          >
                            {chal.summary || chal.description}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                          <span
                            className={`px-2 py-0.5 rounded-md border border-black/30 ${
                              isDark ? 'bg-white/10 text-slate-200' : 'bg-slate-100 text-slate-800'
                            }`}
                          >
                            👥 {chal.learnerGroup}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-md border border-black/30 ${
                              isDark ? 'bg-white/10 text-slate-200' : 'bg-slate-100 text-slate-800'
                            }`}
                          >
                            ⚡ {chal.skillLevel}
                          </span>
                          {chal.programme && (
                            <span
                              className={`px-2 py-0.5 rounded-md border border-black/30 ${
                                isDark
                                  ? 'bg-white/10 text-slate-200'
                                  : 'bg-slate-100 text-slate-800'
                              }`}
                            >
                              🎓 {chal.programme}
                            </span>
                          )}
                        </div>
                      </div>

                      <div
                        className={`pt-2.5 border-t-2 flex flex-wrap items-center justify-between gap-2.5 ${
                          isDark ? 'border-white/10' : 'border-black/10'
                        }`}
                      >
                        <div
                          className={`flex items-center gap-1.5 text-[11px] font-bold ${
                            isDark ? 'text-slate-300' : 'text-slate-600'
                          }`}
                        >
                          <Calendar className="w-3.5 h-3.5 text-[#C15D00]" />
                          <span>
                            {chal.deadline
                              ? `Deadline: ${new Date(chal.deadline).toLocaleDateString()}`
                              : 'Open-ended Mission'}
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() => setSelectedChallenge(chal)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black brand-shadow-sm cursor-pointer"
                        >
                          <span>View Challenge</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : activeTab === 'contributors' ? (
          <section aria-label="Community Contributors Leaderboard">
            <CommunityContributorsLeaderboard
              isDark={isDark}
              onSelectContributor={(uid) => {
                const match = directoryUsers.find((u) => u.uid === uid);
                handleOpenMemberProfile({
                  uid,
                  displayName: match?.displayName || 'Community Builder',
                  avatarUrl: match?.avatarUrl,
                  role: match?.role,
                });
              }}
              onOpenFeedbackModal={() => {
                if (!currentUser || !builderProfile) {
                  onRequireAuth('submit a feature suggestion or feedback');
                  return;
                }
                setIsFeedbackModalOpen(true);
              }}
            />
          </section>
        ) : (
          /* ============================================================================
             STANDARD COMMUNITY DISCOVERY VIEW (FEATURED BANNER + DROPDOWN FILTER + FEED)
             ============================================================================ */
          <>
            {/* SECTION 1 — TOP FEATURED COMMUNITY CONTENT BANNER */}
            <section aria-label="Featured Community Content">
              <div
                className={`rounded-2xl border-3 border-black brand-shadow overflow-hidden ${
                  isDark ? 'bg-[#121222]' : 'bg-[#FFFDF5]'
                }`}
              >
                <div className="bg-[#FFF025] border-b-3 border-black px-4 sm:px-5 py-2.5 flex flex-col md:flex-row md:items-center justify-between gap-2">
                  <div>
                    <div className="inline-flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-black/80">
                      <FolderGit2 className="w-3 h-3" />
                      <span>Build Buds Public Community Showcase</span>
                    </div>
                    <h1 className="font-chewy text-xl sm:text-2xl text-black mt-0.5 leading-tight">
                      {bannerHeadlineText}
                    </h1>
                  </div>

                  {/* Role-Based Publishing Permission + Admin Access Requests Shortcut */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => onNavigate('/admin/student-access')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border-2 border-black bg-[#B11469] hover:bg-[#920f56] text-white text-xs font-black cursor-pointer brand-shadow-sm whitespace-nowrap"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 stroke-[2.5]" />
                        <span>Manage Access Requests</span>
                      </button>
                    )}
                    {canPublish && (
                      <button
                        type="button"
                        onClick={handleCreatePostClick}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border-2 border-black bg-black hover:bg-slate-900 text-[#FFF025] text-xs font-black cursor-pointer whitespace-nowrap"
                      >
                        <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
                        <span>Publish Your Creation</span>
                      </button>
                    )}
                  </div>
                </div>

                {isPostsLoading ? (
                  <div className="p-3.5 sm:p-4">
                    <FeaturedBannerSkeleton isDark={isDark} />
                  </div>
                ) : featuredBannerPost && (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 p-3.5 sm:p-4 items-center">
                    {/* Featured Visual Preview (Prioritizes Eager Image Load) */}
                    <div className="lg:col-span-5">
                      {featuredBannerPost.media?.[0]?.secureUrl ||
                      featuredBannerPost.linkPreview?.image ||
                      featuredBannerPost.websiteUrl ||
                      featuredBannerPost.gameUrl ? (
                        <div className="rounded-xl border-2 border-black overflow-hidden">
                          <ProjectPreviewHero
                            post={featuredBannerPost}
                            variant="feed"
                            prioritizeImage={true}
                            isResolvingPreview={Boolean(
                              resolvingPreviewPostIds[featuredBannerPost.id]
                            )}
                            onClick={() => handleOpenPostDetail(featuredBannerPost.id)}
                          />
                        </div>
                      ) : (
                        <div
                          onClick={() => handleOpenPostDetail(featuredBannerPost.id)}
                          className="h-40 sm:h-44 rounded-xl border-2 border-black bg-gradient-to-br from-[#B11469] to-[#7a0c47] text-white p-4 flex flex-col justify-between cursor-pointer group"
                        >
                          <span className="inline-flex items-center self-start px-2.5 py-0.5 rounded-lg border border-black bg-[#FFF025] text-black text-[10px] font-black uppercase tracking-wider">
                            {featuredBannerPost.categoryName}
                          </span>
                          <div className="font-chewy text-lg leading-snug text-white line-clamp-2 group-hover:text-[#FFF025] transition-colors">
                            {featuredBannerPost.title}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Featured Details */}
                    <div className="lg:col-span-7 space-y-2">
                      <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-wider">
                        <span className={isDark ? 'text-[#FFF025]' : 'text-[#B11469]'}>
                          Featured Highlight
                        </span>
                        <span className="opacity-40">·</span>
                        <span className={isDark ? 'text-slate-300' : 'text-slate-700'}>
                          {featuredBannerPost.categoryName}
                        </span>
                      </div>

                      <h2
                        onClick={() => handleOpenPostDetail(featuredBannerPost.id)}
                        className={`font-chewy text-xl sm:text-2xl cursor-pointer leading-tight transition-colors ${
                          isDark
                            ? 'text-white hover:text-[#FFF025]'
                            : 'text-black hover:text-[#B11469]'
                        }`}
                      >
                        {featuredBannerPost.title}
                      </h2>

                      <p
                        className={`text-xs sm:text-sm font-medium leading-relaxed line-clamp-2 ${
                          isDark ? 'text-slate-300' : 'text-slate-700'
                        }`}
                      >
                        {featuredBannerPost.summary || featuredBannerPost.body}
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenMemberProfile({
                              uid: featuredBannerPost.authorId,
                              displayName: featuredBannerPost.authorName,
                              avatarUrl: featuredBannerPost.authorAvatar,
                              role: featuredBannerPost.authorRole,
                            });
                          }}
                          title={`View ${featuredBannerPost.authorName}'s profile`}
                          className="flex items-center gap-2 text-left group cursor-pointer rounded-lg p-1 -m-1 hover:bg-black/5 transition-colors"
                        >
                          <VerifiedAvatarFrame
                            src={resolveBuilderAvatarUrl(
                              featuredBannerPost.authorAvatar,
                              featuredBannerPost.authorId
                            )}
                            alt={featuredBannerPost.authorName}
                            isVerified={
                              featuredBannerPost.authorRole === 'admin' ||
                              featuredBannerPost.authorRole === 'moderator' ||
                              verifiedUserIds.has(featuredBannerPost.authorId)
                            }
                            sizeClass="w-7 h-7"
                            ringPaddingClass="p-[2px]"
                          />
                          <div>
                            <div
                              className={`text-xs font-black group-hover:underline ${
                                featuredBannerPost.authorRole === 'admin' ||
                                featuredBannerPost.authorRole === 'moderator' ||
                                verifiedUserIds.has(featuredBannerPost.authorId)
                                  ? 'verified-student-name-gradient'
                                  : isDark
                                  ? 'text-white'
                                  : 'text-black'
                              }`}
                            >
                              {featuredBannerPost.authorName}
                            </div>
                            <div
                              className={`text-[10px] ${
                                isDark ? 'text-slate-400' : 'text-slate-600'
                              }`}
                            >
                              {new Date(featuredBannerPost.createdAt).toLocaleDateString()}
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleOpenPostDetail(featuredBannerPost.id)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black brand-shadow-sm cursor-pointer"
                        >
                          <span>Read Post</span>
                          <ArrowRight className="w-3.5 h-3.5 stroke-[2.5]" />
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* SECTION 2 — REFINED CATEGORY FILTER DROPDOWN, SEARCH & SORT */}
            <section aria-label="Category Filter and Search">
              <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 flex-1">
                  {/* Refined Custom Category Filter Dropdown (Replaces Horizontal Category Bar) */}
                  <div className="relative" ref={categoryDropdownRef}>
                    <button
                      type="button"
                      onClick={() => setIsCategoryDropdownOpen((prev) => !prev)}
                      aria-haspopup="listbox"
                      aria-expanded={isCategoryDropdownOpen}
                      className={`w-full sm:w-auto min-w-[220px] h-10 flex items-center justify-between gap-3 px-3.5 rounded-xl border-2 border-black text-xs sm:text-sm font-black cursor-pointer brand-shadow-sm transition-colors whitespace-nowrap ${
                        selectedCategoryId !== 'all'
                          ? 'bg-[#FFF025] text-black'
                          : isDark
                          ? 'bg-[#171726] hover:bg-[#1f1f33] text-white'
                          : 'bg-white hover:bg-slate-50 text-black'
                      }`}
                    >
                      <span className="flex items-center gap-2 truncate">
                        <Filter className="w-4 h-4 shrink-0" />
                        <span className="truncate">
                          {selectedCategoryObj
                            ? `${selectedCategoryObj.emoji} ${selectedCategoryObj.name}`
                            : 'All Categories'}
                        </span>
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 shrink-0 transition-transform ${
                          isCategoryDropdownOpen ? 'rotate-180' : ''
                        }`}
                      />
                    </button>

                    {isCategoryDropdownOpen && (
                      <div
                        role="listbox"
                        aria-label="Filter by category"
                        className={`absolute left-0 mt-2 w-72 sm:w-80 rounded-2xl border-3 border-black brand-shadow z-30 overflow-hidden ${
                          isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                        }`}
                      >
                        <div className="px-4 py-2.5 bg-[#FFF025] border-b-2 border-black flex items-center justify-between text-black">
                          <span className="text-[11px] font-black uppercase tracking-wider">
                            Filter by Category
                          </span>
                          {selectedCategoryId !== 'all' && (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCategoryId('all');
                                setIsCategoryDropdownOpen(false);
                              }}
                              className="text-[11px] font-black underline cursor-pointer"
                            >
                              Reset
                            </button>
                          )}
                        </div>

                        <div className="max-h-80 overflow-y-auto p-1.5 space-y-1">
                          <button
                            type="button"
                            role="option"
                            aria-selected={selectedCategoryId === 'all'}
                            onClick={() => {
                              setSelectedCategoryId('all');
                              setIsCategoryDropdownOpen(false);
                            }}
                            className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-black cursor-pointer transition-colors ${
                              selectedCategoryId === 'all'
                                ? 'bg-[#FFF025] text-black border-2 border-black'
                                : isDark
                                ? 'hover:bg-white/10 text-white'
                                : 'hover:bg-slate-100 text-black'
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <Layers className="w-3.5 h-3.5" />
                              <span>All Categories</span>
                            </span>
                            {selectedCategoryId === 'all' && <Check className="w-4 h-4" />}
                          </button>

                          {activeCategories.map((cat) => {
                            const isSelected = selectedCategoryId === cat.id;
                            return (
                              <button
                                key={cat.id}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                onClick={() => {
                                  setSelectedCategoryId(cat.id);
                                  setIsCategoryDropdownOpen(false);
                                }}
                                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-black cursor-pointer transition-colors text-left ${
                                  isSelected
                                    ? 'bg-[#FFF025] text-black border-2 border-black'
                                    : isDark
                                    ? 'hover:bg-white/10 text-white'
                                    : 'hover:bg-slate-100 text-black'
                                }`}
                              >
                                <span className="flex items-center gap-2 truncate">
                                  <span>{cat.emoji}</span>
                                  <span className="truncate">{cat.name}</span>
                                </span>
                                {isSelected && <Check className="w-4 h-4 shrink-0" />}
                              </button>
                            );
                          })}
                        </div>

                        {isAdmin && (
                          <div
                            className={`p-2 border-t-2 border-black ${
                              isDark ? 'bg-[#17172b]' : 'bg-slate-50'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setIsCategoryDropdownOpen(false);
                                setIsAdminCategoryModalOpen(true);
                              }}
                              className="w-full py-2 px-3 rounded-xl border-2 border-dashed border-black bg-[#FFF025] text-black text-xs font-black cursor-pointer"
                            >
                              + Manage Categories
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Search Input */}
                  <div className="relative flex-1 max-w-xl">
                    <Search
                      className={`w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 ${
                        isDark ? 'text-slate-400' : 'text-slate-500'
                      }`}
                    />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search projects, games, tutorials, tags, or creators..."
                      className={`w-full h-10 pl-10 pr-4 text-sm font-semibold rounded-xl border-2 border-black focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                        isDark
                          ? 'bg-[#171726] text-white placeholder:text-slate-400'
                          : 'bg-white text-black placeholder:text-slate-400'
                      }`}
                    />
                  </div>
                </div>

                {/* Sort & View Controls */}
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {(['latest', 'popular', 'featured'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setSortBy(mode)}
                      className={`h-10 px-3.5 rounded-xl border-2 border-black text-xs font-black capitalize cursor-pointer transition-all whitespace-nowrap shrink-0 ${
                        sortBy === mode
                          ? 'bg-[#FFF025] text-black brand-shadow-sm'
                          : isDark
                          ? 'bg-[#171726] hover:bg-white/10 text-slate-200'
                          : 'bg-white hover:bg-slate-100 text-slate-700'
                      }`}
                    >
                      {mode === 'latest' && '🕒 Latest'}
                      {mode === 'popular' && '🔥 Popular'}
                      {mode === 'featured' && '⭐ Featured'}
                    </button>
                  ))}

                  {currentUser && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          setActiveTab(activeTab === 'saved' ? 'all' : 'saved')
                        }
                        className={`h-10 px-3.5 rounded-xl border-2 border-black text-xs font-black cursor-pointer whitespace-nowrap shrink-0 ${
                          activeTab === 'saved'
                            ? 'bg-[#B11469] text-white'
                            : isDark
                            ? 'bg-[#171726] hover:bg-white/10 text-white'
                            : 'bg-white hover:bg-slate-100 text-black'
                        }`}
                      >
                        Saved ({bookmarkedIds.length})
                      </button>

                      {canPublish && (
                        <button
                          type="button"
                          onClick={() =>
                            setActiveTab(activeTab === 'my-posts' ? 'all' : 'my-posts')
                          }
                          className={`h-10 px-3.5 rounded-xl border-2 border-black text-xs font-black cursor-pointer whitespace-nowrap shrink-0 ${
                            activeTab === 'my-posts'
                              ? 'bg-[#FFF025] text-black'
                              : isDark
                              ? 'bg-[#171726] hover:bg-white/10 text-white'
                              : 'bg-white hover:bg-slate-100 text-black'
                          }`}
                        >
                          My Posts
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </section>

            {/* SECTION 3 & SECTION 4 — CENTRAL FEED + RIGHT DISCOVERY SIDEBAR */}
            {isModeratorOrAdmin && pendingReviewPosts.length > 0 && activeTab !== 'review' && (
              <div className="p-4 rounded-2xl border-3 border-black bg-[#FFF025] text-black flex flex-wrap items-center justify-between gap-3 brand-shadow-sm">
                <div className="flex items-center gap-2.5 text-xs sm:text-sm font-black">
                  <ShieldCheck className="w-5 h-5 text-[#B11469] shrink-0" />
                  <span>
                    {pendingReviewPosts.length} new student post
                    {pendingReviewPosts.length === 1 ? ' awaits' : 's await'} Moderator approval before publishing.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('review')}
                  className="px-4 py-2 rounded-xl border-2 border-black bg-black text-[#FFF025] text-xs font-black cursor-pointer"
                >
                  Open Review Queue →
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
              {/* Central Community Discovery Feed (8 Columns on Desktop) */}
              <section className="lg:col-span-8 space-y-3.5" aria-label="Community Feed">
                {isPostsLoading ? (
                  <div className="space-y-3.5">
                    <CommunityFeedCardSkeleton isDark={isDark} />
                    <CommunityFeedCardSkeleton isDark={isDark} />
                    <CommunityFeedCardSkeleton isDark={isDark} />
                  </div>
                ) : sortedPosts.length === 0 ? (
                  <div
                    className={`p-8 rounded-2xl border-3 border-black text-center space-y-3 ${
                      isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                    }`}
                  >
                    <div className="font-chewy text-xl">
                      No posts match this filter yet
                    </div>
                    <p
                      className={`text-xs sm:text-sm max-w-md mx-auto ${
                        isDark ? 'text-slate-300' : 'text-slate-600'
                      }`}
                    >
                      Try clearing your search or selecting &ldquo;All Categories&rdquo; from the
                      dropdown filter to explore all published creations.
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-2.5">
                      {(selectedCategoryId !== 'all' || searchQuery.trim() !== '') && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedCategoryId('all');
                            setSearchQuery('');
                            setActiveTab('all');
                          }}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black brand-shadow-sm cursor-pointer"
                        >
                          <span>Show All Categories</span>
                        </button>
                      )}

                      {canPublish && (
                        <button
                          type="button"
                          onClick={handleCreatePostClick}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border-2 border-black bg-black text-[#FFF025] text-xs font-black brand-shadow-sm cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Create First Post</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  sortedPosts.map((post, postIdx) => {
                    const postMedia = (post.media || []).filter(
                      (m) => m.secureUrl && !brokenImages[m.secureUrl]
                    );
                    const myPostReactions = userReactionsMap[post.id] || [];
                    const isPostBookmarked = bookmarkedIds.includes(post.id);

                    return (
                      <article
                        key={post.id}
                        className={`rounded-2xl border-3 border-black brand-shadow overflow-hidden transition-transform hover:-translate-y-0.5 ${
                          isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                        }`}
                      >
                        {/* Cover Image / Link Preview Hero (4-tier priority, eager for top cards) */}
                        <ProjectPreviewHero
                          post={{
                            ...post,
                            media: postMedia,
                          }}
                          variant="feed"
                          prioritizeImage={postIdx < 4}
                          isResolvingPreview={Boolean(resolvingPreviewPostIds[post.id])}
                          onClick={() => handleOpenPostDetail(post.id)}
                        />

                        <div className="p-3.5 sm:p-4 space-y-2.5">
                          {/* Category, Status & Bookmark Row */}
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 flex-wrap text-[11px] font-black uppercase tracking-wider">
                              <span className="px-2 py-0.5 rounded-md border border-black bg-[#FFF025] text-black">
                                {post.categoryName}
                              </span>
                              {post.isFeatured && (
                                <span className={isDark ? 'text-[#ff75bc]' : 'text-[#B11469]'}>
                                  · Featured
                                </span>
                              )}
                              {post.status !== 'published' && (
                                <span className="text-amber-500">
                                  · {post.status}
                                </span>
                              )}
                            </div>

                            <button
                              type="button"
                              onClick={() => handleToggleBookmark(post.id)}
                              aria-label={isPostBookmarked ? 'Remove bookmark' : 'Bookmark post'}
                              className={`p-1.5 rounded-lg border border-black cursor-pointer transition-colors shrink-0 ${
                                isPostBookmarked
                                  ? 'bg-[#FFF025] text-black'
                                  : isDark
                                  ? 'bg-[#1b1b2f] hover:bg-white/10 text-slate-200'
                                  : 'bg-white hover:bg-slate-100 text-slate-700'
                              }`}
                            >
                              <Bookmark
                                className={`w-3.5 h-3.5 ${isPostBookmarked ? 'fill-black' : ''}`}
                              />
                            </button>
                          </div>

                          {/* Title & Compact Excerpt */}
                          <div>
                            <h3
                              onClick={() => handleOpenPostDetail(post.id)}
                              className={`font-chewy text-lg sm:text-xl cursor-pointer leading-snug transition-colors ${
                                isDark
                                  ? 'text-white hover:text-[#FFF025]'
                                  : 'text-black hover:text-[#B11469]'
                              }`}
                            >
                              {post.title}
                            </h3>
                            <p
                              className={`mt-1 text-xs sm:text-sm font-medium leading-snug line-clamp-2 ${
                                isDark ? 'text-slate-300' : 'text-slate-700'
                              }`}
                            >
                              {post.summary || post.body}
                            </p>
                          </div>

                          {/* Quick External Creation Links */}
                          {(post.gameUrl || post.websiteUrl || post.githubUrl) && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {post.gameUrl && (
                                <a
                                  href={post.gameUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-black bg-[#FFF025] text-black text-[11px] font-black whitespace-nowrap"
                                >
                                  <Gamepad2 className="w-3 h-3" />
                                  <span>Play Game</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                              )}
                              {post.websiteUrl && (
                                <a
                                  href={post.websiteUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-black bg-[#B11469] text-white text-[11px] font-black whitespace-nowrap"
                                >
                                  <Globe className="w-3 h-3" />
                                  <span>Live Website</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                              )}
                              {post.githubUrl && (
                                <a
                                  href={post.githubUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-black text-[11px] font-black whitespace-nowrap ${
                                    isDark
                                      ? 'bg-[#1b1b2f] text-white'
                                      : 'bg-slate-100 text-black'
                                  }`}
                                >
                                  <Code2 className="w-3 h-3" />
                                  <span>Source</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                              )}
                            </div>
                          )}

                          {/* Tags (Compact) */}
                          {post.tags && post.tags.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              {post.tags.slice(0, 4).map((tag) => (
                                <button
                                  key={tag}
                                  type="button"
                                  onClick={() => setSearchQuery(tag)}
                                  className={`px-1.5 py-0.5 rounded border text-[10px] font-bold cursor-pointer transition-colors ${
                                    isDark
                                      ? 'border-white/15 bg-white/5 hover:bg-[#FFF025] hover:text-black text-slate-300'
                                      : 'border-black/20 bg-slate-50 hover:bg-[#FFF025]/40 text-slate-700'
                                  }`}
                                >
                                  #{tag}
                                </button>
                              ))}
                            </div>
                          )}

                          {/* Compact Footer: Creator Info + WhatsApp-Style Reactions + Comments + Read CTA */}
                          <div
                            className={`pt-2.5 border-t flex flex-wrap items-center justify-between gap-2.5 ${
                              isDark ? 'border-white/10' : 'border-black/10'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenMemberProfile({
                                  uid: post.authorId,
                                  displayName: post.authorName,
                                  avatarUrl: post.authorAvatar,
                                  role: post.authorRole,
                                });
                              }}
                              title={`View ${post.authorName}'s profile`}
                              className="flex items-center gap-2 text-left group cursor-pointer rounded-lg p-1 -m-1 hover:bg-black/5 transition-colors"
                            >
                              <VerifiedAvatarFrame
                                src={resolveBuilderAvatarUrl(post.authorAvatar, post.authorId)}
                                alt={post.authorName}
                                isVerified={
                                  post.authorRole === 'admin' ||
                                  post.authorRole === 'moderator' ||
                                  verifiedUserIds.has(post.authorId)
                                }
                                sizeClass="w-7 h-7"
                                ringPaddingClass="p-[2px]"
                              />
                              <div>
                                <div
                                  className={`text-[11px] font-black leading-tight group-hover:underline ${
                                    post.authorRole === 'admin' ||
                                    post.authorRole === 'moderator' ||
                                    verifiedUserIds.has(post.authorId)
                                      ? 'verified-student-name-gradient'
                                      : isDark
                                      ? 'text-white'
                                      : 'text-black'
                                  }`}
                                >
                                  {post.authorName}
                                </div>
                                <div
                                  className={`text-[10px] ${
                                    isDark ? 'text-slate-400' : 'text-slate-500'
                                  }`}
                                >
                                  {new Date(post.createdAt).toLocaleDateString()}
                                </div>
                              </div>
                            </button>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {PUBLIC_REACTION_OPTIONS.slice(0, 3).map((opt) => {
                                const count = post.reactionCounts?.[opt.type] || 0;
                                const active = myPostReactions.includes(opt.type);
                                return (
                                  <AnimatedEmoteButton
                                    key={opt.type}
                                    emote={opt.type}
                                    count={count}
                                    active={active}
                                    title={opt.label}
                                    size="sm"
                                    variant={isDark ? 'dark' : 'light'}
                                    onClick={() => handleQuickReact(post.id, opt.type)}
                                  />
                                );
                              })}

                              <button
                                type="button"
                                onClick={() => handleOpenPostDetail(post.id)}
                                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-black text-[11px] font-black cursor-pointer whitespace-nowrap ${
                                  isDark
                                    ? 'bg-[#1b1b2f] hover:bg-white/10 text-white'
                                    : 'bg-white hover:bg-slate-100 text-black'
                                }`}
                              >
                                <MessageSquare className="w-3 h-3 text-[#B11469]" />
                                <span>{post.commentCount || 0}</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => handleOpenPostDetail(post.id)}
                                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg border border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-[11px] font-black cursor-pointer whitespace-nowrap"
                              >
                                <span>Read Post</span>
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            </div>
                          </div>

                          {/* One-Click Moderator Approval Controls on Pending Posts */}
                          {isModeratorOrAdmin && post.status === 'pending_review' && (
                            <div className="pt-2.5 mt-2 border-t border-black/15 dark:border-white/15 flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] font-black text-amber-500">
                                ⏳ Pending Moderator Review
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={moderatingPostId === post.id}
                                  onClick={() => handleModeratorDecision(post, 'hidden')}
                                  className="px-3 py-1 rounded-lg border border-black bg-rose-100 hover:bg-rose-200 text-rose-800 text-[11px] font-black cursor-pointer disabled:opacity-50"
                                >
                                  Reject
                                </button>
                                <button
                                  type="button"
                                  disabled={moderatingPostId === post.id}
                                  onClick={() => handleModeratorDecision(post, 'published')}
                                  className="px-3.5 py-1 rounded-lg border border-black bg-emerald-400 hover:bg-emerald-300 text-black text-[11px] font-black cursor-pointer disabled:opacity-50"
                                >
                                  {moderatingPostId === post.id ? 'Updating...' : 'Approve & Publish'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </article>
                    );
                  })
                )}
              </section>

              {/* SECTION 4 — RIGHT-HAND DISCOVERY SIDEBAR (4 Columns on Desktop)
                  Note: Yellow Student Hub side box removed per specification; pink bottom CTA banner retained. */}
              <aside className="lg:col-span-4 space-y-5" aria-label="Community Discovery Sidebar">
                {/* Community Contributors Compact Top-5 Leaderboard Preview */}
                <CommunityContributorsPreview
                  isDark={isDark}
                  onViewFullLeaderboard={() => {
                    setActiveTab('contributors');
                    onNavigate('/community/contributors');
                  }}
                  onSelectContributor={(uid) => {
                    const match = directoryUsers.find((u) => u.uid === uid);
                    handleOpenMemberProfile({
                      uid,
                      displayName: match?.displayName || 'Community Builder',
                      avatarUrl: match?.avatarUrl,
                      role: match?.role,
                    });
                  }}
                />

                {/* Trending Topics & Tags */}
                <div
                  className={`p-5 rounded-3xl border-3 border-black brand-shadow space-y-3.5 ${
                    isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <TrendingUp className="w-5 h-5 text-[#B11469]" />
                    <h2 className="font-chewy text-xl">Trending Topics & Tags</h2>
                  </div>
                  {trendingTags.length === 0 ? (
                    <p className={`text-xs ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>
                      Tags will appear as posts are published.
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {trendingTags.map((item) => (
                        <button
                          key={item.tag}
                          type="button"
                          onClick={() => setSearchQuery(item.tag)}
                          className={`px-2.5 py-1 rounded-xl border-2 border-black text-xs font-black cursor-pointer transition-colors ${
                            isDark
                              ? 'bg-[#1b1b2f] hover:bg-[#FFF025] hover:text-black text-white'
                              : 'bg-slate-50 hover:bg-[#FFF025] text-black'
                          }`}
                        >
                          #{item.tag}{' '}
                          <span
                            className={`text-[10px] ml-0.5 ${
                              isDark ? 'text-slate-400' : 'text-slate-600'
                            }`}
                          >
                            ({item.count})
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Recently Published Projects & Announcements */}
                <div
                  className={`p-5 rounded-3xl border-3 border-black brand-shadow space-y-3.5 ${
                    isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Flame className="w-5 h-5 text-[#C15D00]" />
                    <h2 className="font-chewy text-xl">Recent Community Highlights</h2>
                  </div>
                  <div className="space-y-2.5">
                    {allMergedPosts
                      .filter((p) => p.status === 'published')
                      .slice(0, 4)
                      .map((p) => (
                        <div
                          key={p.id}
                          onClick={() => handleOpenPostDetail(p.id)}
                          className={`p-3 rounded-2xl border-2 cursor-pointer transition-all ${
                            isDark
                              ? 'border-white/15 hover:border-[#FFF025] bg-[#1b1b2f]'
                              : 'border-black/15 hover:border-black bg-slate-50 hover:bg-[#FFFDF5]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-[10px] font-black uppercase tracking-wider">
                            <span className={isDark ? 'text-[#FFF025]' : 'text-[#B11469]'}>
                              {p.categoryName}
                            </span>
                            <span className={isDark ? 'text-slate-400' : 'text-slate-500'}>
                              by {p.authorName}
                            </span>
                          </div>
                          <div className="text-xs font-black line-clamp-2 mt-1">
                            {p.title}
                          </div>
                        </div>
                      ))}
                  </div>
                </div>

                {/* Challenges Quick Card */}
                <div
                  className={`p-6 rounded-3xl border-3 border-black brand-shadow space-y-3 ${
                    isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Trophy className="w-5 h-5 text-[#C15D00]" />
                    <h2 className="font-chewy text-xl">Creative Challenges</h2>
                  </div>
                  <p
                    className={`text-xs font-medium leading-relaxed ${
                      isDark ? 'text-slate-300' : 'text-slate-600'
                    }`}
                  >
                    Take on themed coding, game design, and web building missions with fellow
                    young creators.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('challenges');
                      onNavigate('/community/challenges');
                    }}
                    className="w-full py-2.5 px-4 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black flex items-center justify-center gap-2 cursor-pointer brand-shadow-sm"
                  >
                    <span>Explore Challenges</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </aside>
            </div>
          </>
        )}

        {/* SECTION 5 — STUDENT HUB CALL-TO-ACTION BANNER (PINK BANNER RETAINED) */}
        <section aria-label="Student Hub Call To Action" className="pt-4">
          <div className="rounded-3xl border-3 border-black bg-[#B11469] text-white p-8 sm:p-10 brand-shadow flex flex-col lg:flex-row items-center justify-between gap-6">
            <div className="space-y-2 max-w-2xl">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black uppercase">
                <ShieldCheck className="w-4 h-4" />
                <span>Verified Student Community</span>
              </div>
              <h2 className="font-chewy text-3xl sm:text-4xl text-white">
                Are you a Jaystarbliss Studios student?
              </h2>
              <p className="text-sm sm:text-base text-white/90 font-medium leading-relaxed">
                Verified students can unlock the full Build Buds Student Hub to chat in real time,
                join project channels and collaborate with other builders.
              </p>
            </div>

            <button
              type="button"
              onClick={() =>
                onNavigate(isApprovedForHub ? '/hub' : '/student-access')
              }
              className="px-6 py-4 rounded-2xl border-3 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black font-black text-sm sm:text-base brand-shadow shrink-0 flex items-center gap-2 cursor-pointer transition-transform hover:-translate-y-0.5"
            >
              <span>
                {isApprovedForHub ? 'Enter Student Hub' : 'Request Student Hub Access'}
              </span>
              <ArrowRight className="w-5 h-5 stroke-[2.5]" />
            </button>
          </div>
        </section>
      </main>

      {/* Post Composer Modal (Only for Approved Students & Admins) */}
      {builderProfile && canPublish && (
        <PublicPostComposer
          isOpen={isComposerOpen}
          onClose={() => {
            setIsComposerOpen(false);
            setEditingPost(null);
          }}
          authorProfile={builderProfile}
          categories={categories}
          editingPost={editingPost}
          requireReview={publicConfig.requireReviewForNewPosts}
          onSaved={(saved) => {
            setSelectedPostId(saved.id);
          }}
        />
      )}

      {/* Post Detail Modal */}
      <PublicPostDetailModal
        post={selectedDetailPost}
        currentUser={currentUser}
        builderProfile={builderProfile}
        userReactions={selectedDetailPost ? userReactionsMap[selectedDetailPost.id] || [] : []}
        isBookmarked={
          selectedDetailPost ? bookmarkedIds.includes(selectedDetailPost.id) : false
        }
        isFollowingAuthor={
          selectedDetailPost ? followedCreatorUids.includes(selectedDetailPost.authorId) : false
        }
        onToggleFollowAuthor={handleToggleFollowCreator}
        onClose={handleClosePostDetail}
        onRequireAuth={(desc) => onRequireAuth(desc)}
        onToggleBookmark={handleToggleBookmark}
        onEditPost={
          canPublish
            ? (postToEdit) => {
                setSelectedPostId(null);
                setEditingPost(postToEdit);
                setIsComposerOpen(true);
              }
            : undefined
        }
        onPostDeleted={() => handleClosePostDetail()}
        onSelectMemberProfile={handleOpenMemberProfile}
      />

      {/* Challenge Detail Modal */}
      {selectedChallenge && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="challenge-detail-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto"
        >
          <div
            className={`relative w-full max-w-3xl rounded-3xl border-3 border-black brand-shadow my-6 max-h-[90vh] overflow-y-auto p-6 sm:p-8 space-y-6 ${
              isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
            }`}
          >
            <div
              className={`flex items-start justify-between gap-4 border-b-2 pb-4 ${
                isDark ? 'border-white/15' : 'border-black/15'
              }`}
            >
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-3 py-1 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black uppercase">
                    {selectedChallenge.category}
                  </span>
                  <span className="px-3 py-1 rounded-xl border-2 border-black bg-[#B11469] text-white text-xs font-black uppercase">
                    {selectedChallenge.challengeStatus}
                  </span>
                </div>
                <h2 id="challenge-detail-title" className="font-chewy text-3xl sm:text-4xl">
                  {selectedChallenge.title}
                </h2>
              </div>

              <button
                type="button"
                onClick={() => setSelectedChallenge(null)}
                className={`p-2 rounded-xl border-2 border-black cursor-pointer ${
                  isDark
                    ? 'bg-[#1b1b2f] hover:bg-[#FFF025] hover:text-black text-white'
                    : 'bg-white hover:bg-[#FFF025] text-black'
                }`}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs font-bold">
              <span
                className={`px-3 py-1.5 rounded-xl border-2 border-black ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                }`}
              >
                👥 Group: {selectedChallenge.learnerGroup}
              </span>
              <span
                className={`px-3 py-1.5 rounded-xl border-2 border-black ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                }`}
              >
                ⚡ Level: {selectedChallenge.skillLevel}
              </span>
              {selectedChallenge.programme && (
                <span
                  className={`px-3 py-1.5 rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                  }`}
                >
                  🎓 Programme: {selectedChallenge.programme}
                </span>
              )}
              {selectedChallenge.deadline && (
                <span className="px-3 py-1.5 rounded-xl border-2 border-black bg-[#FFF025] text-black">
                  📅 Deadline: {new Date(selectedChallenge.deadline).toLocaleDateString()}
                </span>
              )}
            </div>

            <div className="space-y-4">
              <div>
                <h3 className="font-chewy text-xl mb-1">Challenge Brief</h3>
                <p
                  className={`text-sm sm:text-base whitespace-pre-line leading-relaxed font-medium ${
                    isDark ? 'text-slate-200' : 'text-slate-800'
                  }`}
                >
                  {selectedChallenge.description}
                </p>
              </div>

              {selectedChallenge.instructions && (
                <div
                  className={`p-5 rounded-2xl border-2 border-black space-y-2 ${
                    isDark ? 'bg-[#1b1b2f]' : 'bg-[#FFFDF5]'
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-[#C15D00]">
                    <FileText className="w-4 h-4" />
                    <span>Participation & Submission Instructions</span>
                  </div>
                  <p
                    className={`text-sm whitespace-pre-line leading-relaxed font-medium ${
                      isDark ? 'text-slate-200' : 'text-slate-800'
                    }`}
                  >
                    {selectedChallenge.instructions}
                  </p>
                </div>
              )}

              {selectedChallenge.resources && selectedChallenge.resources.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-black uppercase tracking-wider flex items-center gap-1.5">
                    <BookOpen className="w-4 h-4 text-[#B11469]" />
                    <span>Starter Resources & Reference Links</span>
                  </div>
                  <div className="flex flex-wrap gap-2.5">
                    {selectedChallenge.resources.map((res, i) => (
                      <a
                        key={`${res.url}-${i}`}
                        href={res.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black brand-shadow-sm"
                      >
                        <span>{res.title}</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    ))}
                  </div>
                </div>
              )}

              {/* Challenge Leaderboard (Top 20 Contestants) */}
              <div className="space-y-3 pt-4 border-t-2 border-black/10">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-black uppercase tracking-wider flex items-center gap-1.5 text-[#C15D00]">
                    <Trophy className="w-4 h-4 text-[#C15D00]" />
                    <span>Challenge Leaderboard (Top 20 Contestants)</span>
                  </div>
                  <span className={`text-[11px] font-bold ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>
                    Ranked by platform reactions &amp; stars
                  </span>
                </div>

                {(() => {
                  const challengePosts = firestorePosts
                    .filter((p) => p.challengeId === selectedChallenge.id && p.status === 'published')
                    .sort((a, b) => (b.totalReactions || 0) - (a.totalReactions || 0))
                    .slice(0, 20);

                  if (challengePosts.length === 0) {
                    return (
                      <div className={`p-4 rounded-xl border-2 border-dashed text-center text-xs font-bold ${
                        isDark ? 'bg-[#1b1b2f] border-white/20 text-slate-400' : 'bg-slate-50 border-black/20 text-slate-600'
                      }`}>
                        No submissions registered for this challenge yet. Be the first to submit!
                      </div>
                    );
                  }

                  return (
                    <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                      {challengePosts.map((entry, index) => (
                        <div
                          key={entry.id}
                          className={`p-3 rounded-xl border-2 border-black flex items-center justify-between gap-3 ${
                            index === 0
                              ? 'bg-[#FFF025] text-black font-black'
                              : isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <span className={`w-6 h-6 rounded-lg border-2 border-black flex items-center justify-center text-xs font-black shrink-0 ${
                              index === 0 ? 'bg-black text-[#FFF025]' : 'bg-slate-200 text-black'
                            }`}>
                              #{index + 1}
                            </span>
                            <div className="min-w-0">
                              <div className="text-xs font-black truncate">{entry.title}</div>
                              <div className="text-[10px] opacity-75 truncate">By {entry.authorName} • {entry.categoryName}</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1 text-xs font-black shrink-0">
                            <span>⭐ {entry.totalReactions || 0}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>
            </div>

            <div
              className={`pt-4 border-t-2 flex flex-wrap items-center justify-between gap-3 ${
                isDark ? 'border-white/15' : 'border-black/15'
              }`}
            >
              {isAdmin ? (
                <button
                  type="button"
                  onClick={() => {
                    const target = selectedChallenge;
                    setSelectedChallenge(null);
                    openEditChallengeModal(target);
                  }}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Edit Challenge</span>
                </button>
              ) : (
                <div />
              )}

              <div className="flex items-center gap-2.5">
                {canPublish && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedChallenge(null);
                      handleCreatePostClick();
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black brand-shadow-sm cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Submit Creation for Challenge</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedChallenge(null)}
                  className={`px-4 py-2.5 rounded-xl border-2 border-black text-xs font-black cursor-pointer ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                  }`}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ADMIN CHALLENGE COMPOSER & MANAGEMENT MODAL */}
      {isAdmin && isChallengeModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-challenge-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto"
        >
          <div
            className={`w-full max-w-2xl rounded-3xl border-3 border-black brand-shadow p-6 sm:p-8 space-y-5 my-8 max-h-[92vh] overflow-y-auto ${
              isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
            }`}
          >
            <div className="flex items-center justify-between border-b-2 border-black pb-3">
              <div>
                <span className="inline-block px-2.5 py-0.5 rounded-lg border-2 border-black bg-[#FFF025] text-black text-[10px] font-black uppercase">
                  Admin Challenge CMS
                </span>
                <h3 id="admin-challenge-modal-title" className="font-chewy text-2xl sm:text-3xl mt-1">
                  {editingChallenge ? 'Edit Community Challenge' : 'Create Community Challenge'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsChallengeModalOpen(false)}
                className={`p-2 rounded-xl border-2 border-black cursor-pointer ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                }`}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {challengeFormError && (
              <div className="p-3 rounded-xl border-2 border-rose-600 bg-rose-50 text-rose-900 text-xs font-bold">
                {challengeFormError}
              </div>
            )}

            <div className="space-y-4 text-xs">
              <div>
                <label className="block font-black uppercase tracking-wider mb-1">
                  Challenge Title *
                </label>
                <input
                  type="text"
                  value={chalTitle}
                  onChange={(e) => setChalTitle(e.target.value)}
                  placeholder="e.g. Build an Interactive Clean-Energy Mini Game"
                  className={`w-full px-3.5 py-2.5 text-sm font-semibold rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-black uppercase tracking-wider mb-1">
                    Category *
                  </label>
                  <select
                    value={chalCategoryId}
                    onChange={(e) => setChalCategoryId(e.target.value)}
                    className={`w-full px-3 py-2.5 rounded-xl border-2 border-black font-bold ${
                      isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                    }`}
                  >
                    {CHALLENGE_CATEGORY_OPTIONS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-black uppercase tracking-wider mb-1">
                    Learner Group *
                  </label>
                  <select
                    value={chalLearnerGroup}
                    onChange={(e) => setChalLearnerGroup(e.target.value)}
                    className={`w-full px-3 py-2.5 rounded-xl border-2 border-black font-bold ${
                      isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                    }`}
                  >
                    {CHALLENGE_LEARNER_GROUPS.map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-black uppercase tracking-wider mb-1">
                    Skill Level *
                  </label>
                  <select
                    value={chalSkillLevel}
                    onChange={(e) =>
                      setChalSkillLevel(e.target.value as ChallengeSkillLevel)
                    }
                    className={`w-full px-3 py-2.5 rounded-xl border-2 border-black font-bold ${
                      isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                    }`}
                  >
                    <option value="All Levels">All Levels</option>
                    <option value="Beginner">Beginner</option>
                    <option value="Intermediate">Intermediate</option>
                    <option value="Advanced">Advanced</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-black uppercase tracking-wider mb-1">
                    Lifecycle Status
                  </label>
                  <select
                    value={chalLifecycleStatus}
                    onChange={(e) =>
                      setChalLifecycleStatus(e.target.value as ChallengeLifecycleStatus)
                    }
                    className={`w-full px-3 py-2.5 rounded-xl border-2 border-black font-bold ${
                      isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                    }`}
                  >
                    <option value="active">Active</option>
                    <option value="upcoming">Upcoming</option>
                    <option value="completed">Completed</option>
                  </select>
                </div>

                <div>
                  <label className="block font-black uppercase tracking-wider mb-1">
                    Start Date
                  </label>
                  <input
                    type="date"
                    value={chalStartDate}
                    onChange={(e) => setChalStartDate(e.target.value)}
                    className={`w-full px-3 py-2 rounded-xl border-2 border-black font-bold ${
                      isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                    }`}
                  />
                </div>

                <div>
                  <label className="block font-black uppercase tracking-wider mb-1">
                    Deadline
                  </label>
                  <input
                    type="date"
                    value={chalDeadline}
                    onChange={(e) => setChalDeadline(e.target.value)}
                    className={`w-full px-3 py-2 rounded-xl border-2 border-black font-bold ${
                      isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                    }`}
                  />
                </div>
              </div>

              <div>
                <label className="block font-black uppercase tracking-wider mb-1">
                  Class / Programme (Optional)
                </label>
                <input
                  type="text"
                  value={chalProgramme}
                  onChange={(e) => setChalProgramme(e.target.value)}
                  placeholder="e.g. Jaystarbliss Saturday Coding Club / Web & Game Track"
                  className={`w-full px-3.5 py-2 rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              <div>
                <label className="block font-black uppercase tracking-wider mb-1">
                  Short Summary (Shown on Challenge Card)
                </label>
                <input
                  type="text"
                  value={chalSummary}
                  onChange={(e) => setChalSummary(e.target.value)}
                  placeholder="One or two sentences summarizing the mission..."
                  className={`w-full px-3.5 py-2 rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              <div>
                <label className="block font-black uppercase tracking-wider mb-1">
                  Full Challenge Description *
                </label>
                <textarea
                  rows={4}
                  value={chalDescription}
                  onChange={(e) => setChalDescription(e.target.value)}
                  placeholder="Describe the goal, creative prompt, and what builders will learn..."
                  className={`w-full px-3.5 py-2.5 rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              <div>
                <label className="block font-black uppercase tracking-wider mb-1">
                  Submission Instructions & Requirements
                </label>
                <textarea
                  rows={3}
                  value={chalInstructions}
                  onChange={(e) => setChalInstructions(e.target.value)}
                  placeholder="How should students build and submit their project? What should they include?"
                  className={`w-full px-3.5 py-2.5 rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              {/* Resource Links Builder */}
              <div
                className={`p-4 rounded-2xl border-2 border-black space-y-3 ${
                  isDark ? 'bg-[#1b1b2f]' : 'bg-slate-50'
                }`}
              >
                <div className="font-black uppercase tracking-wider">
                  Helpful Resource Links ({chalResources.length})
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
                  <input
                    type="text"
                    value={newResourceLabel}
                    onChange={(e) => setNewResourceLabel(e.target.value)}
                    placeholder="Resource Label (e.g. Starter Template)"
                    className={`sm:col-span-2 px-3 py-2 rounded-xl border-2 border-black ${
                      isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                    }`}
                  />
                  <input
                    type="url"
                    value={newResourceUrl}
                    onChange={(e) => setNewResourceUrl(e.target.value)}
                    placeholder="https://..."
                    className={`sm:col-span-2 px-3 py-2 rounded-xl border-2 border-black ${
                      isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={handleAddChallengeResource}
                    className="px-3 py-2 rounded-xl border-2 border-black bg-[#FFF025] text-black font-black cursor-pointer"
                  >
                    + Add Link
                  </button>
                </div>

                {chalResources.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {chalResources.map((r, idx) => (
                      <span
                        key={`${r.url}-${idx}`}
                        className="inline-flex items-center gap-2 px-3 py-1 rounded-xl border-2 border-black bg-[#FFF025] text-black font-bold"
                      >
                        <span>{r.title}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setChalResources((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="text-black hover:text-rose-700 font-black cursor-pointer"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="pt-3 border-t-2 border-black flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isSavingChallenge}
                  onClick={() => handleSaveChallenge('draft')}
                  className={`inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border-2 border-black text-xs font-black cursor-pointer ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Save as Draft</span>
                </button>
                {editingChallenge && (
                  <button
                    type="button"
                    disabled={isSavingChallenge}
                    onClick={() => handleSaveChallenge('archived')}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border-2 border-black bg-amber-200 text-black text-xs font-black cursor-pointer"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    <span>Archive</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={isSavingChallenge}
                onClick={() => handleSaveChallenge('published')}
                className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs sm:text-sm font-black brand-shadow-sm cursor-pointer"
              >
                <Send className="w-4 h-4" />
                <span>
                  {isSavingChallenge
                    ? 'Saving...'
                    : editingChallenge
                    ? 'Update & Publish Challenge'
                    : 'Publish Challenge'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin Category & Publishing Settings Modal */}
      {isAdmin && isAdminCategoryModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto"
        >
          <div
            className={`w-full max-w-xl rounded-3xl border-3 border-black brand-shadow p-6 sm:p-8 space-y-6 my-8 ${
              isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
            }`}
          >
            <div className="flex items-center justify-between border-b-2 border-black pb-3">
              <h3 className="font-chewy text-2xl">
                Admin: Public Categories & Publishing Mode
              </h3>
              <button
                type="button"
                onClick={() => setIsAdminCategoryModalOpen(false)}
                className={`p-1.5 rounded-xl border-2 border-black cursor-pointer ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                }`}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Publishing Review Toggle */}
            <div
              className={`p-4 rounded-2xl border-2 border-black flex items-center justify-between gap-4 ${
                isDark ? 'bg-[#1b1b2f]' : 'bg-slate-50'
              }`}
            >
              <div>
                <div className="text-xs font-black uppercase">
                  Require Admin Review for New Public Posts
                </div>
                <p className={`text-xs mt-0.5 ${isDark ? 'text-slate-300' : 'text-slate-600'}`}>
                  When enabled, new posts from non-admin approved students enter
                  &ldquo;pending_review&rdquo; until approved.
                </p>
              </div>
              <input
                type="checkbox"
                checked={publicConfig.requireReviewForNewPosts}
                onChange={(e) =>
                  updatePublicCommunityConfig({
                    requireReviewForNewPosts: e.target.checked,
                  })
                }
                className="w-5 h-5 accent-black cursor-pointer"
              />
            </div>

            {/* Existing Categories */}
            <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
              {categories.map((cat) => (
                <div
                  key={cat.id}
                  className={`p-3 rounded-xl border-2 border-black flex items-center justify-between gap-2 ${
                    isDark ? 'bg-[#1b1b2f]' : 'bg-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-lg">{cat.emoji}</span>
                    <div>
                      <div className="text-xs font-black">{cat.name}</div>
                      <div className={`text-[11px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                        {cat.description}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAdminToggleCategoryActive(cat)}
                    className={`px-3 py-1 rounded-lg border-2 border-black text-xs font-black cursor-pointer ${
                      cat.isActive ? 'bg-emerald-300 text-black' : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {cat.isActive ? 'Active' : 'Hidden'}
                  </button>
                </div>
              ))}
            </div>

            {/* Add New Category */}
            <form
              onSubmit={handleAdminAddCategory}
              className="space-y-3 pt-3 border-t-2 border-black"
            >
              <div className="text-xs font-black uppercase">Add New Category</div>
              <div className="grid grid-cols-4 gap-2">
                <input
                  type="text"
                  value={newCatEmoji}
                  onChange={(e) => setNewCatEmoji(e.target.value)}
                  placeholder="Emoji"
                  className={`px-3 py-2 text-sm rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
                <input
                  type="text"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="Category Name"
                  className={`col-span-3 px-3 py-2 text-sm rounded-xl border-2 border-black ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>
              <input
                type="text"
                value={newCatDesc}
                onChange={(e) => setNewCatDesc(e.target.value)}
                placeholder="Short category description..."
                className={`w-full px-3 py-2 text-sm rounded-xl border-2 border-black ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                }`}
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-xl border-2 border-black bg-[#FFF025] text-black text-xs font-black cursor-pointer"
              >
                + Add Category
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ADMIN SHOWCASE SUBMISSIONS & CURATION MANAGEMENT MODAL */}
      {isAdminCurationModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Manage Public Posts and Showcase Curation"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            className={`w-full max-w-3xl rounded-3xl border-3 border-black brand-shadow p-6 space-y-4 max-h-[90vh] flex flex-col ${
              isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
            }`}
          >
            <div className="flex items-center justify-between border-b-2 border-black pb-3">
              <div>
                <span className="text-[10px] font-black uppercase text-[#B11469] tracking-wider">
                  Admin Control
                </span>
                <h3 className="font-chewy text-2xl">
                  Manage Public Posts & Showcase Curation
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsAdminCurationModalOpen(false)}
                className={`p-1 rounded-lg border-2 border-black cursor-pointer ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                }`}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-6 pr-1">
              <div>
                <h4 className="font-black text-sm mb-2 flex items-center gap-2">
                  <span>Student Showcase Submissions</span>
                  <span className="px-2 py-0.5 rounded-full bg-[#FFF025] text-black border border-black text-xs font-bold">
                    {showcaseSubmissions.filter((s) => s.status === 'pending').length} Pending
                  </span>
                </h4>
                {showcaseSubmissions.length === 0 ? (
                  <div className="p-8 border-2 border-dashed border-slate-400 rounded-2xl text-center text-xs text-slate-400 font-medium">
                    No private student showcase submissions yet. When students click &ldquo;Request
                    Public Showcase&rdquo; in the channels, they appear here.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {showcaseSubmissions.map((sub) => (
                      <div
                        key={sub.id}
                        className={`p-4 rounded-2xl border-2 border-black flex flex-col sm:flex-row items-start justify-between gap-4 ${
                          isDark ? 'bg-[#1b1b2f]' : 'bg-slate-50'
                        }`}
                      >
                        <div className="space-y-1.5 min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-xs">{sub.creatorName}</span>
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded border border-black bg-[#FFF025] text-black uppercase">
                              {sub.linkCategory || 'project'}
                            </span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                sub.status === 'approved'
                                  ? 'bg-emerald-200 text-emerald-900'
                                  : sub.status === 'rejected'
                                  ? 'bg-rose-200 text-rose-900'
                                  : 'bg-amber-200 text-amber-900'
                              }`}
                            >
                              {sub.status}
                            </span>
                          </div>
                          <h5 className="font-bold text-sm">{sub.title}</h5>
                          {sub.description && (
                            <p
                              className={`text-xs line-clamp-2 ${
                                isDark ? 'text-slate-300' : 'text-slate-600'
                              }`}
                            >
                              {sub.description}
                            </p>
                          )}
                          <a
                            href={sub.linkUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs text-sky-500 hover:underline flex items-center gap-1 font-mono break-all"
                          >
                            <span>{sub.linkUrl}</span>
                            <ExternalLink className="w-3 h-3 shrink-0" />
                          </a>
                        </div>
                        <div className="shrink-0 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleStartCuratingSubmission(sub)}
                            className="px-3 py-1.5 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black text-xs font-black cursor-pointer"
                          >
                            Curate & Feature
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* CURATION DIALOG FOR A SINGLE SUBMISSION */}
      {curatingSubmission && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Curate Showcase Submission"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            className={`w-full max-w-lg rounded-3xl border-3 border-black brand-shadow p-6 space-y-4 ${
              isDark ? 'bg-[#121222] text-white' : 'bg-white text-black'
            }`}
          >
            <div className="flex items-center justify-between border-b-2 border-black pb-3">
              <div>
                <span className="text-[10px] font-black uppercase text-[#B11469]">
                  Showcase Curation
                </span>
                <h3 className="font-chewy text-2xl mt-0.5">Publish to Public Showcase</h3>
              </div>
              <button
                type="button"
                onClick={() => setCuratingSubmission(null)}
                className={`p-1 rounded-lg border-2 border-black cursor-pointer ${
                  isDark ? 'bg-[#1b1b2f] text-white' : 'bg-slate-100 text-black'
                }`}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {curationError && (
              <div className="p-3 rounded-xl border-2 border-rose-500 bg-rose-50 text-rose-800 text-xs font-bold">
                {curationError}
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-bold mb-1">Public Title</label>
                <input
                  type="text"
                  value={curateTitle}
                  onChange={(e) => setCurateTitle(e.target.value)}
                  className={`w-full px-3 py-2 rounded-xl border-2 border-black font-medium focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              <div>
                <label className="block font-bold mb-1">Public Summary / Description</label>
                <textarea
                  rows={3}
                  value={curateSummary}
                  onChange={(e) => setCurateSummary(e.target.value)}
                  className={`w-full px-3 py-2 rounded-xl border-2 border-black font-medium focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                />
              </div>

              <div>
                <label className="block font-bold mb-1">Category</label>
                <select
                  value={curateCategory}
                  onChange={(e) => setCurateCategory(e.target.value)}
                  className={`w-full px-3 py-2 rounded-xl border-2 border-black font-medium focus:outline-none focus:ring-2 focus:ring-[#FFF025] ${
                    isDark ? 'bg-[#1b1b2f] text-white' : 'bg-white text-black'
                  }`}
                >
                  <option value="games">🎮 Games</option>
                  <option value="websites">🌐 Websites</option>
                  <option value="project-showcases">🚀 Project Showcases</option>
                  <option value="creative-experiments">🎨 Creative Experiments</option>
                </select>
              </div>
            </div>

            <div className="pt-2 flex items-center justify-end gap-2 border-t-2 border-black">
              <button
                type="button"
                disabled={isSubmittingCuration}
                onClick={() => handleExecuteCuration(false)}
                className="px-4 py-2 rounded-xl border-2 border-black bg-rose-100 hover:bg-rose-200 text-rose-800 font-bold text-xs cursor-pointer"
              >
                Reject
              </button>
              <button
                type="button"
                disabled={isSubmittingCuration}
                onClick={() => handleExecuteCuration(true)}
                className="px-5 py-2 rounded-xl border-2 border-black bg-[#FFF025] hover:bg-[#ffe500] text-black font-black text-xs cursor-pointer brand-shadow-sm"
              >
                {isSubmittingCuration ? 'Publishing...' : 'Approve & Publish to Showcase'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clickable Member Profile Modal */}
      <MemberProfileModal
        member={viewingMemberProfile}
        onClose={() => setViewingMemberProfile(null)}
        currentUserUid={currentUser?.uid}
        isFollowing={
          viewingMemberProfile
            ? followedCreatorUids.includes(viewingMemberProfile.uid)
            : false
        }
        onToggleFollow={handleToggleFollowCreator}
        publicPostsCount={
          viewingMemberProfile
            ? allMergedPosts.filter(
                (p) =>
                  p.authorId === viewingMemberProfile.uid &&
                  p.status === 'published'
              ).length
            : undefined
        }
        variant={isDark ? 'dark' : 'light'}
      />

      <FeedbackCenterModal
        isOpen={isFeedbackModalOpen}
        onClose={() => setIsFeedbackModalOpen(false)}
        authorProfile={builderProfile}
        onOpenAuthModal={(mode) =>
          onRequireAuth('submit feature suggestions', undefined, mode === 'signup' ? 'join' : 'signin')
        }
        variant={isDark ? 'dark' : 'light'}
      />
    </div>
  );
};
