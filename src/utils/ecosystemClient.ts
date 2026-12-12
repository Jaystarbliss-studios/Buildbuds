import {
  auth,
  db,
  collection,
  getDocs,
  query,
  limit,
  signInWithCustomToken,
  ensurePublicUserProfile,
  BuilderProfile,
  User,
} from '../firebase.ts';
import type { PublicPost, ShowcaseSubmission, CloudinaryMediaItem } from '../types/community.ts';
import type {
  IntegrationConnectionSummary,
  IntegrationDiagnosticEvent,
  JaystarblissShowcaseForward,
  OfficialAffiliatedSchool,
  StudentEntitlementCheckResponse,
} from '../types/ecosystem.ts';

async function getBearerHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in to continue.');
  }
  const idToken = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
}

/**
 * Initiates the Jaystarbliss Studios SSO handoff from Build Buds.
 */
export async function startJaystarblissSso(returnTo = '/community'): Promise<{
  authorizeUrl: string;
  redirectUri: string;
}> {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const res = await fetch('/api/sso/jaystarbliss/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnTo, origin }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    authorizeUrl?: string;
    redirectUri?: string;
    error?: string;
  };
  if (!res.ok || !data.authorizeUrl) {
    throw new Error(
      data.error ||
        'Jaystarbliss Studios SSO is not available right now. Please sign in with Google or try again later.'
    );
  }
  return {
    authorizeUrl: data.authorizeUrl,
    redirectUri: data.redirectUri || '',
  };
}

/**
 * Exchanges a single-use Jaystarbliss authorization code on the Build Buds backend and signs
 * into the independent Build Buds Firebase project using the minted Custom Token.
 * Never persists auth tokens in localStorage or URL parameters.
 */
export async function completeJaystarblissSsoExchange(
  code: string,
  state: string,
  nonce?: string
): Promise<{
  user: User;
  profile: BuilderProfile;
  returnTo: string;
  identityStatus: string;
  privateHubAccess: boolean;
}> {
  const res = await fetch('/api/sso/jaystarbliss/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, state, ...(nonce ? { nonce } : {}) }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    customToken?: string;
    returnTo?: string;
    identityLink?: {
      identityStatus?: string;
      privateHubAccess?: boolean;
      schoolName?: string;
    };
    error?: string;
  };

  if (!res.ok || !data.customToken) {
    throw new Error(
      data.error || 'Could not complete Jaystarbliss Studios sign-in. Please try signing in again.'
    );
  }

  const cred = await signInWithCustomToken(auth, data.customToken);
  const profile = await ensurePublicUserProfile(cred.user, {
    ...(data.identityLink?.schoolName ? { schoolName: data.identityLink.schoolName } : {}),
  });

  return {
    user: cred.user,
    profile,
    returnTo:
      data.returnTo && data.returnTo.startsWith('/') && !data.returnTo.startsWith('//')
        ? data.returnTo
        : '/community',
    identityStatus: data.identityLink?.identityStatus || 'registered_student',
    privateHubAccess: Boolean(data.identityLink?.privateHubAccess),
  };
}

/**
 * Queries the Build Buds backend for the caller's fresh live Jaystarbliss Private Hub entitlement.
 */
export async function fetchLiveStudentEntitlementStatus(): Promise<StudentEntitlementCheckResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/entitlement/status', {
    method: 'GET',
    headers,
  });
  const data = (await res.json().catch(() => ({}))) as StudentEntitlementCheckResponse & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Could not verify Private Hub publishing eligibility.');
  }
  return data;
}

/**
 * Publishes or updates a community post via the trusted Build Buds backend (`/api/posts/publish`),
 * which enforces fresh live Jaystarbliss Private Hub entitlement before writing to Firestore.
 */
export async function publishPostViaTrustedBackend(params: {
  existingPostId?: string;
  title: string;
  summary: string;
  body: string;
  categoryId: string;
  categoryName: string;
  tags: string[];
  media: CloudinaryMediaItem[];
  websiteUrl?: string;
  gameUrl?: string;
  githubUrl?: string;
  challengeId?: string;
  challengeTitle?: string;
  desiredStatus: 'draft' | 'published';
}): Promise<PublicPost> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/posts/publish', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as {
    post?: PublicPost;
    error?: string;
  };
  if (!res.ok || !data.post) {
    throw new Error(
      data.error || 'Publishing was blocked. Active Jaystarbliss Private Hub access is required.'
    );
  }
  return data.post;
}

/**
 * Submits a Private Hub creation to the public showcase queue via `/api/showcase/submit`.
 */
export async function submitShowcaseViaTrustedBackend(params: {
  messageId: string;
  channelId: string;
  title: string;
  description: string;
  linkUrl: string;
  linkCategory?: string;
  linkDomain?: string;
  coverImageUrl?: string;
}): Promise<ShowcaseSubmission> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/showcase/submit', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as {
    submission?: ShowcaseSubmission;
    error?: string;
  };
  if (!res.ok || !data.submission) {
    throw new Error(
      data.error || 'Showcase submission failed. Active Jaystarbliss Private Hub access is required.'
    );
  }
  return data.submission;
}

/**
 * Admin Action: Sync official affiliated schools from Jaystarbliss Studios.
 */
export async function adminSyncOfficialSchools(
  mode: 'full' | 'incremental' = 'full'
): Promise<{
  synced: number;
  activeOfficialSchools: number;
  syncedAt: string;
  schools: OfficialAffiliatedSchool[];
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/schools/sync', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    synced?: number;
    activeOfficialSchools?: number;
    syncedAt?: string;
    schools?: OfficialAffiliatedSchool[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Could not synchronize official schools from Jaystarbliss Studios.');
  }
  const syncedSchools = data.schools || [];
  if (syncedSchools.length > 0) {
    primeOfficialSchoolsCache(syncedSchools);
  } else {
    invalidateOfficialSchoolsCache();
  }
  return {
    synced: data.synced || 0,
    activeOfficialSchools: data.activeOfficialSchools || 0,
    syncedAt: data.syncedAt || new Date().toISOString(),
    schools: syncedSchools,
  };
}

/**
 * Admin Action: Forward a published student project to Jaystarbliss Showcase for editorial review.
 */
export async function adminForwardProjectToJaystarbliss(
  projectId: string,
  editorialNote?: string
): Promise<{
  forward: JaystarblissShowcaseForward;
  alreadyForwarded: boolean;
  message: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/forward-showcase', {
    method: 'POST',
    headers,
    body: JSON.stringify({ projectId, editorialNote: editorialNote?.trim() || '' }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    forward?: JaystarblissShowcaseForward;
    alreadyForwarded?: boolean;
    message?: string;
    error?: string;
  };
  if (!res.ok || !data.forward) {
    throw new Error(data.error || 'Could not forward project to Jaystarbliss Showcase.');
  }
  return {
    forward: data.forward,
    alreadyForwarded: Boolean(data.alreadyForwarded),
    message: data.message || 'Project forwarded to Jaystarbliss editorial queue.',
  };
}

/**
 * Admin Action: Refresh editorial statuses for forwarded showcase projects from Jaystarbliss Studios.
 */
export async function adminRefreshForwardStatuses(forwardId?: string): Promise<{
  refreshed: number;
  failed: number;
  syncedAt: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/sync-forward-status', {
    method: 'POST',
    headers,
    body: JSON.stringify(forwardId ? { forwardId } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as {
    refreshed?: number;
    failed?: number;
    syncedAt?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Could not refresh showcase review statuses.');
  }
  return {
    refreshed: data.refreshed || 0,
    failed: data.failed || 0,
    syncedAt: data.syncedAt || new Date().toISOString(),
  };
}

/**
 * Admin Action: Fetch connection health, official school sync state, forwarded showcase list, and diagnostics.
 */
export async function adminFetchEcosystemStatus(): Promise<{
  connection: IntegrationConnectionSummary;
  officialSchools: OfficialAffiliatedSchool[];
  showcaseForwards: JaystarblissShowcaseForward[];
  diagnostics: IntegrationDiagnosticEvent[];
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/ecosystem-status', {
    method: 'GET',
    headers,
  });
  const data = (await res.json().catch(() => ({}))) as {
    connection?: IntegrationConnectionSummary;
    officialSchools?: OfficialAffiliatedSchool[];
    showcaseForwards?: JaystarblissShowcaseForward[];
    diagnostics?: IntegrationDiagnosticEvent[];
    error?: string;
  };
  if (!res.ok || !data.connection) {
    throw new Error(data.error || 'Could not load Jaystarbliss ecosystem diagnostics.');
  }
  return {
    connection: data.connection,
    officialSchools: data.officialSchools || [],
    showcaseForwards: data.showcaseForwards || [],
    diagnostics: data.diagnostics || [],
  };
}

/**
 * Admin Action: Link an existing Build Buds student account to an official Jaystarbliss Studios Student ID.
 */
export async function adminLinkStudentIdentity(params: {
  targetUid: string;
  jaystarblissStudentId: string;
  schoolId?: string;
  schoolName?: string;
  grantPrivateHubAccess?: boolean;
  verifyWithJaystarbliss?: boolean;
  allowManualFallback?: boolean;
  replaceExistingLink?: boolean;
  adminNote?: string;
}): Promise<{
  identityLink: import('../types/ecosystem.ts').JaystarblissIdentityLink;
  verificationMode: 'jaystarbliss_live' | 'admin_manual';
  verificationNote: string;
  message: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/link-student-identity', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'link',
      ...params,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    identityLink?: import('../types/ecosystem.ts').JaystarblissIdentityLink;
    verificationMode?: 'jaystarbliss_live' | 'admin_manual';
    verificationNote?: string;
    message?: string;
    error?: string;
  };
  if (!res.ok || !data.identityLink) {
    throw new Error(
      data.error || 'Could not link existing student account to Jaystarbliss Studios.'
    );
  }
  return {
    identityLink: data.identityLink,
    verificationMode: data.verificationMode || 'admin_manual',
    verificationNote: data.verificationNote || '',
    message: data.message || 'Student account linked to Jaystarbliss Studios.',
  };
}

/**
 * Admin Action: Unlink a Build Buds account from its official Jaystarbliss Studios Student ID.
 */
export async function adminUnlinkStudentIdentity(params: {
  targetUid: string;
  revokePrivateHubAccess?: boolean;
  adminNote?: string;
}): Promise<{
  unlinkedStudentId: string;
  revokedPrivateHubAccess: boolean;
  message: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/link-student-identity', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'unlink',
      ...params,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    unlinkedStudentId?: string;
    revokedPrivateHubAccess?: boolean;
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(
      data.error || 'Could not unlink account from Jaystarbliss Studios.'
    );
  }
  return {
    unlinkedStudentId: data.unlinkedStudentId || '',
    revokedPrivateHubAccess: Boolean(data.revokedPrivateHubAccess),
    message: data.message || 'Unlinked account from Jaystarbliss Studios.',
  };
}

/**
 * Submits a Missing School Review Request to Build Buds backend (`/api/schools/request-review`).
 * Does NOT alter `officialSchools`; queues request in `schoolReviewRequests` for administrator review.
 */
export async function submitMissingSchoolReviewRequest(params: {
  requestedSchoolName: string;
  cityOrLocation?: string;
  studentFullName?: string;
  notes?: string;
}): Promise<{ message: string }> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/schools/request-review', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as {
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Could not submit missing school review request.');
  }
  return {
    message:
      data.message ||
      'Your missing school review request has been sent to administrators.',
  };
}

const OFFICIAL_SCHOOLS_CACHE_KEY = 'buildbuds_official_schools_cache_v1';
const OFFICIAL_SCHOOLS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
let officialSchoolsMemoryCache: OfficialAffiliatedSchool[] | null = null;
let officialSchoolsFetchedAtMs = 0;
let officialSchoolsInFlight: Promise<OfficialAffiliatedSchool[]> | null = null;
const officialSchoolsSubscribers = new Set<(schools: OfficialAffiliatedSchool[]) => void>();

function readOfficialSchoolsFromStorage(): {
  schools: OfficialAffiliatedSchool[];
  fetchedAtMs: number;
} | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(OFFICIAL_SCHOOLS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      schools?: OfficialAffiliatedSchool[];
      fetchedAtMs?: number;
    };
    if (Array.isArray(parsed.schools) && typeof parsed.fetchedAtMs === 'number') {
      return { schools: parsed.schools, fetchedAtMs: parsed.fetchedAtMs };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function writeOfficialSchoolsToStorage(schools: OfficialAffiliatedSchool[], fetchedAtMs: number) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      OFFICIAL_SCHOOLS_CACHE_KEY,
      JSON.stringify({ schools, fetchedAtMs })
    );
  } catch {
    // Ignore storage errors
  }
}

export function primeOfficialSchoolsCache(schools: OfficialAffiliatedSchool[]): void {
  const sorted = [...schools].sort((a, b) => a.name.localeCompare(b.name));
  officialSchoolsMemoryCache = sorted;
  officialSchoolsFetchedAtMs = Date.now();
  writeOfficialSchoolsToStorage(sorted, officialSchoolsFetchedAtMs);
  officialSchoolsSubscribers.forEach((cb) => cb(sorted));
}

export function invalidateOfficialSchoolsCache(): void {
  officialSchoolsFetchedAtMs = 0;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(OFFICIAL_SCHOOLS_CACHE_KEY);
    } catch {
      // Ignore
    }
  }
  void fetchOfficialAffiliatedSchoolsOnce(true);
}

async function fetchOfficialAffiliatedSchoolsOnce(
  forceRefresh = false
): Promise<OfficialAffiliatedSchool[]> {
  const now = Date.now();
  if (
    !forceRefresh &&
    officialSchoolsMemoryCache &&
    now - officialSchoolsFetchedAtMs < OFFICIAL_SCHOOLS_CACHE_TTL_MS
  ) {
    return officialSchoolsMemoryCache;
  }

  if (!forceRefresh && !officialSchoolsMemoryCache) {
    const stored = readOfficialSchoolsFromStorage();
    if (stored && stored.schools.length > 0) {
      officialSchoolsMemoryCache = stored.schools;
      officialSchoolsFetchedAtMs = stored.fetchedAtMs;
      if (now - stored.fetchedAtMs < OFFICIAL_SCHOOLS_CACHE_TTL_MS) {
        return stored.schools;
      }
    }
  }

  if (officialSchoolsInFlight) {
    return officialSchoolsInFlight;
  }

  officialSchoolsInFlight = getDocs(query(collection(db, 'officialSchools'), limit(200)))
    .then((snap) => {
      const list: OfficialAffiliatedSchool[] = [];
      snap.forEach((docSnap) => {
        list.push({ ...(docSnap.data() as OfficialAffiliatedSchool), id: docSnap.id });
      });
      list.sort((a, b) => a.name.localeCompare(b.name));
      officialSchoolsMemoryCache = list;
      officialSchoolsFetchedAtMs = Date.now();
      writeOfficialSchoolsToStorage(list, officialSchoolsFetchedAtMs);
      officialSchoolsSubscribers.forEach((cb) => cb(list));
      return list;
    })
    .catch(() => {
      return officialSchoolsMemoryCache || [];
    })
    .finally(() => {
      officialSchoolsInFlight = null;
    });

  return officialSchoolsInFlight;
}

/**
 * Provides official Jaystarbliss-affiliated schools stored in `officialSchools` via a shared
 * 10-minute TTL cache + single bounded fetch, eliminating duplicate permanent onSnapshot listeners
 * across Hub, Modals, and Admin Center.
 */
export function subscribeToOfficialAffiliatedSchools(
  callback: (schools: OfficialAffiliatedSchool[]) => void
): () => void {
  officialSchoolsSubscribers.add(callback);

  if (officialSchoolsMemoryCache) {
    callback(officialSchoolsMemoryCache);
  } else {
    const stored = readOfficialSchoolsFromStorage();
    if (stored && stored.schools.length > 0) {
      officialSchoolsMemoryCache = stored.schools;
      officialSchoolsFetchedAtMs = stored.fetchedAtMs;
      callback(stored.schools);
    }
  }

  void fetchOfficialAffiliatedSchoolsOnce(false).then((list) => {
    if (officialSchoolsSubscribers.has(callback)) {
      callback(list);
    }
  });

  return () => {
    officialSchoolsSubscribers.delete(callback);
  };
}

