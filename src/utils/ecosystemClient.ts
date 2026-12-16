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

export class SsoIdentityLinkRequiredError extends Error {
  code = 'IDENTITY_LINK_REQUIRED';
  linkingUrl: string;
  jaystarblissStudentId?: string;
  constructor(message: string, linkingUrl = '/student-access', jaystarblissStudentId?: string) {
    super(message);
    this.name = 'SsoIdentityLinkRequiredError';
    this.linkingUrl = linkingUrl;
    this.jaystarblissStudentId = jaystarblissStudentId;
  }
}

/**
 * Exchanges a single-use Jaystarbliss authorization code on the Build Buds backend and signs
 * into the independent Build Buds Firebase project using the minted Custom Token.
 * Never persists auth tokens in localStorage or URL parameters.
 * Requires an approved ACTIVE 1-to-1 identity link (throws SsoIdentityLinkRequiredError otherwise).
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
    code?: string;
    linkingUrl?: string;
    jaystarblissStudentId?: string;
    identityLink?: {
      identityStatus?: string;
      privateHubAccess?: boolean;
      schoolName?: string;
    };
    error?: string;
  };

  if (data.code === 'IDENTITY_LINK_REQUIRED') {
    throw new SsoIdentityLinkRequiredError(
      data.error ||
        'Your Jaystarbliss Studios student account is not yet linked to a Build Buds account. Please ask an administrator to complete identity linking first.',
      data.linkingUrl || '/student-access',
      data.jaystarblissStudentId
    );
  }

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
 * Initiates reverse SSO (Build Buds -> Jaystarbliss Studios) for an authenticated Build Buds user
 * who holds an ACTIVE approved identity link. Tokens and secrets are never placed in URLs.
 */
export async function launchJaystarblissPortalSso(returnTo = '/dashboard'): Promise<{
  handoffUrl: string;
  expiresAt?: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/sso/jaystarbliss/portal-handoff', {
    method: 'POST',
    headers,
    body: JSON.stringify({ returnTo }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    handoffUrl?: string;
    expiresAt?: string;
    code?: string;
    error?: string;
  };
  if (data.code === 'IDENTITY_LINK_REQUIRED') {
    throw new SsoIdentityLinkRequiredError(
      data.error ||
        'An active Jaystarbliss Studios identity link is required before opening the Jaystarbliss Portal via SSO.'
    );
  }
  if (!res.ok || !data.handoffUrl) {
    throw new Error(
      data.error || 'Could not initiate Jaystarbliss Studios portal sign-in right now.'
    );
  }
  return {
    handoffUrl: data.handoffUrl,
    expiresAt: data.expiresAt,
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
  linkPreview?: import('../types/community.ts').PostLinkPreview;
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
 * Admin Action: Fetch connection health, official school sync state, identity link requests,
 * forwarded showcase list, and diagnostics.
 */
export async function adminFetchEcosystemStatus(): Promise<{
  connection: IntegrationConnectionSummary;
  officialSchools: OfficialAffiliatedSchool[];
  showcaseForwards: JaystarblissShowcaseForward[];
  identityLinkRequests: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest[];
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
    identityLinkRequests?: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest[];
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
    identityLinkRequests: data.identityLinkRequests || [],
    diagnostics: data.diagnostics || [],
  };
}

/**
 * Admin Action: Search official Jaystarbliss Studios student records via server-side proxy.
 */
export async function adminSearchJaystarblissStudents(params: {
  query: string;
  searchBy?: 'auto' | 'student_id' | 'name' | 'email' | 'school';
  schoolId?: string;
}): Promise<import('../types/ecosystem.ts').JaystarblissStudentSearchResponse> {
  const headers = await getBearerHeaders();
  const qs = new URLSearchParams();
  qs.set('q', params.query.trim());
  if (params.searchBy && params.searchBy !== 'auto') qs.set('searchBy', params.searchBy);
  if (params.schoolId?.trim()) qs.set('schoolId', params.schoolId.trim());
  const res = await fetch(`/api/admin/search-jaystarbliss-students?${qs.toString()}`, {
    method: 'GET',
    headers,
  });
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error(
      'Student directory search endpoint returned an unexpected non-JSON response. Please refresh or contact an administrator.'
    );
  }
  const data = (await res.json().catch(() => null)) as
    | (Partial<import('../types/ecosystem.ts').JaystarblissStudentSearchResponse> & {
        error?: string;
      })
    | null;
  if (!res.ok || !data) {
    throw new Error(
      data?.error ||
        data?.warningMessage ||
        'Could not search official Jaystarbliss student records.'
    );
  }
  return {
    results: Array.isArray(data.results) ? data.results : [],
    requiresAdditionalVerification: Boolean(data.requiresAdditionalVerification),
    warningMessage: typeof data.warningMessage === 'string' ? data.warningMessage : undefined,
    source: data.source === 'jaystarbliss_live' ? 'jaystarbliss_live' : 'not_configured',
  };
}

/**
 * Admin Action: Submit a two-sided student identity-link request to Jaystarbliss Studios.
 * Never activates locally; Jaystarbliss Super Admin approval triggers atomic activation via webhook.
 */
export async function adminRequestStudentIdentityLink(params: {
  buildBudsUid: string;
  jaystarblissStudentId: string;
  jaystarblissStudentName?: string;
  jaystarblissEmailMasked?: string;
  schoolId?: string;
  schoolName?: string;
  adminNote?: string;
}): Promise<{
  request: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest;
  duplicate?: boolean;
  message: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/link-student-identity', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'request_link',
      ...params,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    request?: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest;
    duplicate?: boolean;
    message?: string;
    error?: string;
  };
  if (!res.ok || !data.request) {
    throw new Error(
      data.error || 'Could not submit identity link request to Jaystarbliss Studios.'
    );
  }
  return {
    request: data.request,
    duplicate: Boolean(data.duplicate),
    message:
      data.message ||
      'Identity-link request submitted and is awaiting Jaystarbliss Super Admin approval.',
  };
}

/**
 * Admin Action: Idempotently retry a SYNC_FAILED or pending identity-link/unlink request.
 */
export async function adminRetryIdentityLinkRequest(requestId: string): Promise<{
  request: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest;
  message: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/link-student-identity', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'retry_sync',
      requestId,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    request?: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest;
    message?: string;
    error?: string;
  };
  if (!res.ok || !data.request) {
    throw new Error(data.error || 'Could not retry identity link request.');
  }
  return {
    request: data.request,
    message: data.message || 'Identity link request re-synced with Jaystarbliss Studios.',
  };
}

/**
 * Admin Action: Submit an authoritative unlink/revocation request to Jaystarbliss Studios.
 * Never directly deletes an active mapping locally to bypass Jaystarbliss.
 */
export async function adminRequestStudentIdentityUnlink(params: {
  buildBudsUid: string;
  reason?: string;
}): Promise<{
  request: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest;
  revoked: boolean;
  message: string;
}> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/admin/link-student-identity', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'request_unlink',
      buildBudsUid: params.buildBudsUid,
      reason: params.reason,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    request?: import('../types/ecosystem.ts').JaystarblissIdentityLinkRequest;
    revoked?: boolean;
    message?: string;
    error?: string;
  };
  if (!res.ok || !data.request) {
    throw new Error(
      data.error || 'Could not submit authoritative unlink request to Jaystarbliss Studios.'
    );
  }
  return {
    request: data.request,
    revoked: Boolean(data.revoked),
    message:
      data.message || 'Unlink request submitted to Jaystarbliss Studios for confirmation.',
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

