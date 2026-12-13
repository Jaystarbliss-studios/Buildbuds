import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  EmailAuthProvider,
  signInWithPopup,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  updatePassword,
  linkWithCredential,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  User,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  addDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  runTransaction,
  writeBatch,
  increment,
  arrayUnion,
  arrayRemove,
} from 'firebase/firestore';
import firebaseAppletConfig from '../firebase-applet-config.json';
import { getDefaultPresetAvatar } from './utils/avatars.ts';
import type {
  CommunityMembership,
  StudentAccessRequest,
  StudentAccessStatus,
} from './types/community.ts';
import type { JaystarblissIdentityLink } from './types/ecosystem.ts';

// Support optional public VITE_FIREBASE_* client overrides and fall back to checked-in public firebase-applet-config.json
const env = (import.meta as unknown as { env: Record<string, string | undefined> }).env || {};

const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY || firebaseAppletConfig.apiKey,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || firebaseAppletConfig.authDomain,
  projectId: env.VITE_FIREBASE_PROJECT_ID || firebaseAppletConfig.projectId,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || firebaseAppletConfig.storageBucket,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || firebaseAppletConfig.messagingSenderId,
  appId: env.VITE_FIREBASE_APP_ID || firebaseAppletConfig.appId,
};

const firestoreDatabaseId =
  env.VITE_FIREBASE_DATABASE_ID || firebaseAppletConfig.firestoreDatabaseId;

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

// Explicitly enforce browser local persistence so returning users stay signed in across sessions
setPersistence(auth, browserLocalPersistence).catch((err) => {
  console.warn('Auth persistence setup warning:', err);
});

function createFirestoreInstance() {
  const isBrowser = typeof window !== 'undefined';
  if (isBrowser) {
    try {
      return initializeFirestore(
        app,
        {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
          experimentalForceLongPolling: true,
          ignoreUndefinedProperties: true,
        },
        firestoreDatabaseId
      );
    } catch {
      // Fall back to memoryLocalCache in private/restricted browsers or if IndexedDB is unavailable
    }
  }
  try {
    return initializeFirestore(
      app,
      {
        localCache: memoryLocalCache(),
        ...(isBrowser ? { experimentalForceLongPolling: true } : {}),
        ignoreUndefinedProperties: true,
      },
      firestoreDatabaseId
    );
  } catch {
    // Fallback if already initialized
  }
  return getFirestore(app, firestoreDatabaseId);
}

export const db = createFirestoreInstance();

function withFirestoreTimeout<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Firestore request timed out'));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export {
  EmailAuthProvider,
  signInWithPopup,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  updatePassword,
  linkWithCredential,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  addDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  runTransaction,
  writeBatch,
  increment,
  arrayUnion,
  arrayRemove,
};
export type { User };

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  };
}

export function isFirestoreQuotaError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error || '');
  const code = (error as { code?: string } | null)?.code || '';
  return (
    code === 'resource-exhausted' ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded') ||
    msg.includes('resource-exhausted')
  );
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  if (isFirestoreQuotaError(error)) {
    console.warn('Firestore quota warning:', JSON.stringify(errInfo));
  } else {
    console.error('Firestore Error: ', JSON.stringify(errInfo));
  }
  throw new Error(JSON.stringify(errInfo));
}

export const ADMIN_EMAIL = 'johnrufai242@gmail.com';
export const AVATAR_COLORS = ['#FFF025', '#B11469', '#C15D00'];

export type UserAccountStatus = 'active' | 'suspended' | 'banned';

export interface BuilderProfile {
  uid: string;
  displayName: string;
  schoolName: string;
  gradeLevel: string;
  primaryInterest: string;
  avatarUrl?: string;
  avatarColor: string;
  role: 'member' | 'moderator' | 'admin';
  status?: UserAccountStatus;
  accountType?: 'public' | 'student';
  studentAccessStatus?: string;
  isApprovedStudent?: boolean;
  publishingDisabled?: boolean;
  bookmarkedPostIds?: string[];
  acceptedGuidelines: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface CommunityGlobalSettings {
  cooldownSeconds: number;
  disableCooldown: boolean;
  banLinks: boolean;
  enableLinkPreviews: boolean;
  globalChatLocked: boolean;
  updatedBy?: string;
  updatedAt?: string;
}

export interface CommunityChannelConfig {
  id: string;
  name: string;
  category: 'INFORMATION' | 'CREATOR SHOWCASES' | 'SOCIAL';
  emoji: string;
  description: string;
  defaultCreationCategory?: 'game' | 'website' | 'video' | 'novel' | 'other';
  isCustom: boolean;
  isLocked: boolean;
  banLinks: boolean;
  enableLinkPreviews: boolean;
  cooldownSeconds: number; // -1 means use global default
  allowMemberMessages: boolean;
  allowMemberGroups: boolean;
  allowMemberInvites: boolean;
  moderatorIds: string[];
  kickedUserIds: string[];
  updatedAt?: string;
}

export interface CommunitySubGroup {
  id: string;
  channelId: string;
  name: string;
  description: string;
  isPrivate: boolean;
  createdBy: string;
  memberIds: string[];
  createdAt?: string;
  updatedAt?: string;
}

export function isSuperAdminUser(user?: User | null, profile?: BuilderProfile | null): boolean {
  if (user?.email && user.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
    return true;
  }
  if (profile?.role === 'admin') {
    return true;
  }
  return false;
}

function normalizeIsoTimestamp(val: unknown, fallbackIso: string): string {
  if (typeof val === 'string' && val.trim().length > 0) {
    return val;
  }
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    try {
      return (val as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return fallbackIso;
    }
  }
  return fallbackIso;
}

/**
 * Determines whether a user is an approved Student Hub member based on their admin/moderator role,
 * an approved `communityMemberships/{uid}` record, an approved `studentAccessRequests/{uid}` record,
 * or an existing verified student profile (`isApprovedStudent === true`, `studentAccessStatus === 'approved'`,
 * or `accountType === 'student'`, unless explicitly revoked/suspended/rejected).
 * Brand-new accounts default to `accountType: 'public'` and `isApprovedStudent: false` until approved by an admin.
 */
export function isApprovedStudentMember(params: {
  user?: User | null;
  profile?: BuilderProfile | null;
  membership?: CommunityMembership | null;
  studentRequest?: StudentAccessRequest | null;
  identityLink?: JaystarblissIdentityLink | null;
}): boolean {
  const { user, profile, membership, studentRequest, identityLink } = params;
  if (!user && !profile) return false;
  if (isSuperAdminUser(user, profile)) return true;

  if (profile?.status === 'banned' || profile?.status === 'suspended') {
    return false;
  }

  if (profile?.role === 'admin' || profile?.role === 'moderator') {
    return true;
  }

  // Fail closed immediately on any explicit revocation or suspension across membership, identity link, or request
  if (
    membership?.status === 'suspended' ||
    membership?.status === 'revoked' ||
    identityLink?.identityStatus === 'suspended_or_revoked' ||
    studentRequest?.status === 'suspended'
  ) {
    return false;
  }

  // Authoritative grant #1: Active Jaystarbliss Studios Private Hub identity link
  if (
    identityLink &&
    identityLink.identityStatus === 'active_private_hub' &&
    identityLink.privateHubAccess === true &&
    identityLink.explicitPrivateHubGrant !== false
  ) {
    return true;
  }

  // Authoritative grant #2: Admin-approved Private Student Hub membership (`communityMemberships/{uid}`)
  if (membership?.status === 'approved') {
    return true;
  }

  // Authoritative grant #3: Admin-approved student access request (`studentAccessRequests/{uid}`)
  if (studentRequest?.status === 'approved') {
    return true;
  }

  // If a Jaystarbliss identity link exists without Private Hub access (e.g. `registered_student` or `identity_verified`)
  // and no explicit admin-approved membership/request was granted above, deny Private Hub access.
  if (identityLink) {
    return false;
  }

  if (
    studentRequest?.status === 'pending' ||
    studentRequest?.status === 'rejected' ||
    studentRequest?.status === 'more_information_required'
  ) {
    return false;
  }

  // Explicitly revoked or rejected on profile document
  if (
    profile?.isApprovedStudent === false ||
    profile?.studentAccessStatus === 'rejected' ||
    profile?.studentAccessStatus === 'revoked'
  ) {
    return false;
  }

  // Existing admin-approved student profile flags (protected against client self-modification by firestore.rules)
  if (
    profile?.isApprovedStudent === true ||
    profile?.studentAccessStatus === 'approved' ||
    profile?.accountType === 'student'
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether a desired username / displayName is unique across all registered Build Buds users.
 * Case-insensitive comparison, excluding `excludeUid` (the user's own UID when editing or re-signing in).
 */
export async function checkUsernameAvailability(
  desiredName: string,
  excludeUid?: string
): Promise<{
  available: boolean;
  normalizedName: string;
  conflictName?: string;
  suggestion: string;
}> {
  const clean = desiredName.trim().replace(/\s+/g, ' ');
  const targetLower = clean.toLowerCase();
  const baseForSuggestion = clean || 'Builder';

  try {
    // Fast-path 1: Check exact displayName match first (1-2 reads instead of scanning 300 docs)
    const exactSnap = await withFirestoreTimeout(
      getDocs(query(collection(db, 'users'), where('displayName', '==', clean), limit(3))),
      4000
    );
    let exactConflictName: string | undefined;
    exactSnap.docs.forEach((docSnap) => {
      const uid = docSnap.data().uid || docSnap.id;
      if (excludeUid && uid === excludeUid) return;
      const existingName = String(docSnap.data().displayName || '').trim().replace(/\s+/g, ' ');
      if (existingName && existingName.toLowerCase() === targetLower) {
        exactConflictName = existingName;
      }
    });

    // Fast-path 2: Reuse fresh local directory cache (< 5 min) for case-insensitive uniqueness checks
    let cachedUsers: Array<{ uid?: string; displayName?: string }> | null = null;
    if (typeof window !== 'undefined') {
      try {
        const cachedAt = Number(window.localStorage.getItem('buildbuds_hub_users_cache_at') || 0);
        if (cachedAt > 0 && Date.now() - cachedAt < 5 * 60 * 1000) {
          const raw = window.localStorage.getItem('buildbuds_hub_users_cache');
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
              cachedUsers = parsed;
            }
          }
        }
      } catch {
        // Ignore storage errors
      }
    }

    const takenLowerSet = new Set<string>();
    let conflictName: string | undefined = exactConflictName;
    if (exactConflictName) {
      takenLowerSet.add(exactConflictName.toLowerCase());
    }

    if (cachedUsers) {
      cachedUsers.forEach((u) => {
        if (excludeUid && u.uid === excludeUid) return;
        const existingName = String(u.displayName || '').trim().replace(/\s+/g, ' ');
        if (!existingName) return;
        const lower = existingName.toLowerCase();
        takenLowerSet.add(lower);
        if (lower === targetLower && !conflictName) {
          conflictName = existingName;
        }
      });
    } else if (!conflictName) {
      // Bounded fallback scan (120 docs instead of 300) when local cache is cold
      const snap = await withFirestoreTimeout(getDocs(query(collection(db, 'users'), limit(120))));
      snap.docs.forEach((docSnap) => {
        const uid = docSnap.data().uid || docSnap.id;
        if (excludeUid && uid === excludeUid) return;
        const existingName = String(docSnap.data().displayName || '').trim().replace(/\s+/g, ' ');
        if (!existingName) return;
        const lower = existingName.toLowerCase();
        takenLowerSet.add(lower);
        if (lower === targetLower) {
          conflictName = existingName;
        }
      });
    }

    if (!takenLowerSet.has(targetLower)) {
      return {
        available: true,
        normalizedName: clean,
        suggestion: clean,
      };
    }

    // Generate a guaranteed unique suggestion
    let suffix = 2;
    let candidate = `${baseForSuggestion}_${suffix}`;
    while (takenLowerSet.has(candidate.toLowerCase()) && suffix < 999) {
      suffix += 1;
      candidate = `${baseForSuggestion}_${suffix}`;
    }

    return {
      available: false,
      normalizedName: clean,
      conflictName,
      suggestion: candidate,
    };
  } catch {
    return {
      available: true,
      normalizedName: clean,
      suggestion: clean,
    };
  }
}

/**
 * Builds a complete in-memory BuilderProfile from a Firebase User and optional overrides,
 * guaranteeing that a signed-in user always has a valid profile state even while Firestore syncs.
 * Note: New non-admin accounts always default to `accountType: 'public'` until approved by an admin.
 */
export function buildFallbackBuilderProfile(
  user: User,
  overrides?: Partial<BuilderProfile>
): BuilderProfile {
  const isAdmin = user.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase();
  const colorIndex = (user.uid ? user.uid.charCodeAt(0) : 0) % AVATAR_COLORS.length;
  const presetAvatar = getDefaultPresetAvatar(user.uid || 'default');
  const nowIso = new Date().toISOString();
  const cleanSchool = overrides?.schoolName?.trim() || '';
  const effectiveRole = isAdmin ? 'admin' : overrides?.role || 'member';

  const isExplicitlyApproved =
    isAdmin ||
    effectiveRole === 'moderator' ||
    effectiveRole === 'admin' ||
    overrides?.isApprovedStudent === true ||
    overrides?.studentAccessStatus === 'approved' ||
    (overrides?.accountType === 'student' && overrides?.isApprovedStudent !== false);

  const inferredAccountType: 'public' | 'student' = isExplicitlyApproved ? 'student' : 'public';

  return {
    uid: user.uid,
    displayName:
      overrides?.displayName?.trim() ||
      user.displayName ||
      (user.email ? user.email.split('@')[0] : 'Creator'),
    schoolName: cleanSchool,
    gradeLevel: overrides?.gradeLevel || '',
    primaryInterest: overrides?.primaryInterest || 'Creative Projects',
    avatarUrl: overrides?.avatarUrl || user.photoURL || presetAvatar.id,
    avatarColor: overrides?.avatarColor || AVATAR_COLORS[colorIndex],
    role: effectiveRole,
    status: overrides?.status || 'active',
    accountType: inferredAccountType,
    ...(typeof overrides?.isApprovedStudent === 'boolean'
      ? { isApprovedStudent: overrides.isApprovedStudent }
      : isExplicitlyApproved
        ? { isApprovedStudent: true }
        : {}),
    ...(overrides?.studentAccessStatus
      ? { studentAccessStatus: overrides.studentAccessStatus }
      : isExplicitlyApproved
        ? { studentAccessStatus: 'approved' }
        : {}),
    publishingDisabled: overrides?.publishingDisabled ?? false,
    bookmarkedPostIds: Array.isArray(overrides?.bookmarkedPostIds)
      ? overrides.bookmarkedPostIds
      : [],
    acceptedGuidelines: overrides?.acceptedGuidelines ?? true,
    createdAt: normalizeIsoTimestamp(overrides?.createdAt, nowIso),
    updatedAt: normalizeIsoTimestamp(overrides?.updatedAt, nowIso),
  };
}

const PROFILE_CACHE_PREFIX = 'buildbuds_cached_profile_';

export function saveCachedBuilderProfile(uid: string, profile: BuilderProfile): void {
  if (!uid || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${PROFILE_CACHE_PREFIX}${uid}`, JSON.stringify(profile));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadCachedBuilderProfile(uid: string): BuilderProfile | null {
  if (!uid || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${PROFILE_CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BuilderProfile;
    if (parsed && parsed.uid === uid && parsed.displayName) {
      return parsed;
    }
  } catch {
    // Ignore parse errors
  }
  return null;
}

// Check if a user already has a registered BuilderProfile in the database without creating one
export async function checkExistingBuilderProfile(user: User): Promise<BuilderProfile | null> {
  const userRef = doc(db, 'users', user.uid);
  try {
    const snap = await withFirestoreTimeout(getDoc(userRef));
    if (snap.exists()) {
      const raw = snap.data() as Partial<BuilderProfile>;
      const isAdminEmail = user.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase();
      const isApprovedExisting =
        isAdminEmail ||
        raw.role === 'moderator' ||
        raw.role === 'admin' ||
        raw.isApprovedStudent === true ||
        raw.studentAccessStatus === 'approved' ||
        (raw.accountType === 'student' && raw.isApprovedStudent !== false);

      const inferredType: 'public' | 'student' = isApprovedExisting ? 'student' : 'public';

      const normalized = buildFallbackBuilderProfile(user, {
        ...raw,
        role: isAdminEmail ? 'admin' : raw.role || 'member',
        status: raw.status || 'active',
        accountType: inferredType,
        isApprovedStudent:
          typeof raw.isApprovedStudent === 'boolean'
            ? raw.isApprovedStudent
            : isApprovedExisting
              ? true
              : undefined,
        studentAccessStatus: raw.studentAccessStatus,
        acceptedGuidelines: raw.acceptedGuidelines ?? true,
      });

      if (isAdminEmail && raw.role !== 'admin') {
        try {
          await setDoc(userRef, normalized, { merge: true });
        } catch {
          // Non-blocking if merge fails
        }
      }
      saveCachedBuilderProfile(user.uid, normalized);
      return normalized;
    }
    return null;
  } catch (err) {
    console.warn('Could not read existing user profile, checking local cache:', err);
    const cached = loadCachedBuilderProfile(user.uid);
    if (cached) {
      return cached;
    }
    // Fail closed to public role when neither Firestore nor cache is readable
    return buildFallbackBuilderProfile(user, {
      accountType: 'public',
      isApprovedStudent: false,
    });
  }
}

/**
 * Caches the user's BuilderProfile without performing client-side privilege writes
 * or auto-promoting from historical `/messages`. Authoritative Private Hub access comes
 * strictly from server-managed `jaystarblissIdentityLinks/{uid}` or admin records.
 */
export async function verifyAndRestoreStudentHubAccess(
  user: User,
  profile: BuilderProfile
): Promise<BuilderProfile> {
  saveCachedBuilderProfile(user.uid, profile);
  return profile;
}

/**
 * Ensures a basic public user profile exists in `users/{uid}` after Google sign-in.
 * Enforces unique usernames across all accounts and strictly locks client writes so
 * non-admins can never self-promote privilege or verification fields.
 */
export async function ensurePublicUserProfile(
  user: User,
  overrides?: Partial<BuilderProfile>,
  options?: { strictUniqueName?: boolean }
): Promise<BuilderProfile> {
  const userDocRef = doc(db, 'users', user.uid);
  const existingSnap = await withFirestoreTimeout(getDoc(userDocRef)).catch(() => null);
  const rawExisting =
    existingSnap && existingSnap.exists()
      ? (existingSnap.data() as Partial<BuilderProfile>)
      : null;

  let existing: BuilderProfile | null = null;
  if (rawExisting) {
    const isAdminEmail = user.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase();
    const isApprovedExisting =
      isAdminEmail ||
      rawExisting.role === 'moderator' ||
      rawExisting.role === 'admin' ||
      rawExisting.isApprovedStudent === true ||
      rawExisting.studentAccessStatus === 'approved' ||
      (rawExisting.accountType === 'student' && rawExisting.isApprovedStudent !== false);
    const inferredType: 'public' | 'student' = isApprovedExisting ? 'student' : 'public';

    existing = buildFallbackBuilderProfile(user, {
      ...rawExisting,
      role: isAdminEmail ? 'admin' : rawExisting.role || 'member',
      status: rawExisting.status || 'active',
      accountType: inferredType,
      isApprovedStudent:
        typeof rawExisting.isApprovedStudent === 'boolean'
          ? rawExisting.isApprovedStudent
          : isApprovedExisting
            ? true
            : undefined,
      studentAccessStatus: rawExisting.studentAccessStatus,
      acceptedGuidelines: rawExisting.acceptedGuidelines ?? true,
    });
  } else if (!existingSnap) {
    // Firestore read timed out or failed transiently — fall back to local cached profile
    existing = loadCachedBuilderProfile(user.uid);
  }

  if (existing) {
    if (overrides && Object.keys(overrides).length > 0) {
      let resolvedDisplayName = existing.displayName;
      if (
        overrides.displayName &&
        overrides.displayName.trim() &&
        overrides.displayName.trim().toLowerCase() !== existing.displayName.trim().toLowerCase()
      ) {
        const check = await checkUsernameAvailability(overrides.displayName, user.uid);
        if (!check.available) {
          if (options?.strictUniqueName) {
            throw new Error(
              `The username "${check.normalizedName}" is already taken by another Build Buds member. Please choose a unique username (for example: "${check.suggestion}").`
            );
          }
          resolvedDisplayName = check.suggestion;
        } else {
          resolvedDisplayName = check.normalizedName;
        }
      }

      const isAdminCaller = isSuperAdminUser(user, existing);
      const {
        role: _ignoredRole,
        status: _ignoredStatus,
        publishingDisabled: _ignoredPub,
        accountType: _ignoredAcct,
        isApprovedStudent: _ignoredApproved,
        studentAccessStatus: _ignoredAccessStatus,
        ...safeOverrides
      } = overrides as Partial<BuilderProfile> & Record<string, unknown>;
      delete (safeOverrides as Record<string, unknown>).schoolNameVerified;

      const updatedExisting = buildFallbackBuilderProfile(user, {
        ...existing,
        ...safeOverrides,
        displayName: resolvedDisplayName,
        role: isAdminCaller ? overrides.role || existing.role : existing.role,
        status: isAdminCaller ? overrides.status || existing.status : existing.status,
        accountType: isAdminCaller ? overrides.accountType || existing.accountType : existing.accountType,
        isApprovedStudent: isAdminCaller
          ? overrides.isApprovedStudent ?? existing.isApprovedStudent
          : existing.isApprovedStudent,
        studentAccessStatus: isAdminCaller
          ? overrides.studentAccessStatus || existing.studentAccessStatus
          : existing.studentAccessStatus,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      });

      const firestoreWritePayload: Record<string, unknown> = {
        ...safeOverrides,
        uid: user.uid,
        displayName: resolvedDisplayName,
        updatedAt: updatedExisting.updatedAt,
      };
      if (isAdminCaller) {
        if (overrides.role) firestoreWritePayload.role = overrides.role;
        if (overrides.status) firestoreWritePayload.status = overrides.status;
        if (overrides.accountType) firestoreWritePayload.accountType = overrides.accountType;
        if (typeof overrides.isApprovedStudent === 'boolean') {
          firestoreWritePayload.isApprovedStudent = overrides.isApprovedStudent;
        }
        if (overrides.studentAccessStatus) {
          firestoreWritePayload.studentAccessStatus = overrides.studentAccessStatus;
        }
      } else if (rawExisting) {
        // Keep server-managed privilege fields untouched unless they are missing from Firestore
        delete firestoreWritePayload.role;
        delete firestoreWritePayload.status;
        delete firestoreWritePayload.publishingDisabled;
        delete firestoreWritePayload.accountType;
        delete firestoreWritePayload.isApprovedStudent;
        delete firestoreWritePayload.studentAccessStatus;
        delete firestoreWritePayload.schoolNameVerified;
      }

      saveCachedBuilderProfile(user.uid, updatedExisting);
      try {
        await withFirestoreTimeout(
          setDoc(userDocRef, firestoreWritePayload, { merge: true }),
          6000
        );
      } catch (err) {
        console.warn('Could not merge profile updates to Firestore:', err);
      }
      return updatedExisting;
    }
    saveCachedBuilderProfile(user.uid, existing);
    return existing;
  }

  // Brand-new account: verify username uniqueness
  const rawDesiredName =
    overrides?.displayName?.trim() ||
    user.displayName?.trim() ||
    (user.email ? user.email.split('@')[0] : 'Creator');
  const nameCheck = await checkUsernameAvailability(rawDesiredName, user.uid);
  if (!nameCheck.available && options?.strictUniqueName) {
    throw new Error(
      `The username "${nameCheck.normalizedName}" is already taken by another Build Buds member. Please choose a unique username (for example: "${nameCheck.suggestion}").`
    );
  }
  const uniqueDisplayName = nameCheck.available ? nameCheck.normalizedName : nameCheck.suggestion;

  const userRef = doc(db, 'users', user.uid);
  const privateRef = doc(db, 'users_private', user.uid);
  const isAdmin = user.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase();
  const newProfile = buildFallbackBuilderProfile(user, {
    ...overrides,
    displayName: uniqueDisplayName,
    role: isAdmin ? 'admin' : 'member',
    accountType: isAdmin ? 'student' : 'public',
    isApprovedStudent: isAdmin ? true : false,
    studentAccessStatus: isAdmin ? 'approved' : 'not_requested',
  });

  saveCachedBuilderProfile(user.uid, newProfile);
  try {
    await setDoc(userRef, {
      ...newProfile,
      schoolNameVerified: isAdmin ? true : false,
    });
  } catch (err) {
    console.warn('Could not write new user profile to Firestore, using in-memory profile:', err);
  }

  if (user.email) {
    try {
      await setDoc(
        privateRef,
        {
          uid: user.uid,
          email: user.email,
          createdAt: newProfile.createdAt || new Date().toISOString(),
        },
        { merge: true }
      );
    } catch {
      // Non-fatal
    }
  }

  return newProfile;
}

// Explicitly register or update a user profile in the database during Sign Up (enforces strict unique username)
export async function registerBuilderProfile(
  user: User,
  overrides?: Partial<BuilderProfile>
): Promise<BuilderProfile> {
  return ensurePublicUserProfile(
    user,
    {
      primaryInterest: 'Games & Simulations',
      ...overrides,
    },
    { strictUniqueName: true }
  );
}

export async function ensureBuilderProfile(
  user: User,
  overrides?: Partial<BuilderProfile>,
  options?: { strictUniqueName?: boolean }
): Promise<BuilderProfile> {
  return ensurePublicUserProfile(user, overrides, options);
}

/**
 * Checks the user's current Student Hub membership and access request status.
 */
export async function getStudentAccessState(
  user: User,
  profile?: BuilderProfile | null
): Promise<{
  isApprovedForHub: boolean;
  accessStatus: StudentAccessStatus;
  membership: CommunityMembership | null;
  request: StudentAccessRequest | null;
}> {
  if (isSuperAdminUser(user, profile)) {
    return {
      isApprovedForHub: true,
      accessStatus: 'approved',
      membership: {
        uid: user.uid,
        email: user.email || ADMIN_EMAIL,
        displayName: profile?.displayName || user.displayName || 'Admin',
        status: 'approved',
        approvedBy: user.uid,
        approvedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      request: null,
    };
  }

  let membership: CommunityMembership | null = null;
  let request: StudentAccessRequest | null = null;
  let identityLink: JaystarblissIdentityLink | null = null;
  let resolvedProfile: BuilderProfile | null = profile || null;

  try {
    const linkSnap = await withFirestoreTimeout(
      getDoc(doc(db, 'jaystarblissIdentityLinks', user.uid))
    );
    if (linkSnap.exists()) {
      identityLink = linkSnap.data() as JaystarblissIdentityLink;
    }
  } catch {
    // Ignore permission errors if doc doesn't exist
  }

  try {
    const membershipSnap = await withFirestoreTimeout(
      getDoc(doc(db, 'communityMemberships', user.uid))
    );
    if (membershipSnap.exists()) {
      membership = membershipSnap.data() as CommunityMembership;
    }
  } catch {
    // Ignore permission errors if doc doesn't exist
  }

  try {
    const reqSnap = await withFirestoreTimeout(
      getDoc(doc(db, 'studentAccessRequests', user.uid))
    );
    if (reqSnap.exists()) {
      request = reqSnap.data() as StudentAccessRequest;
    }
  } catch {
    // Ignore
  }

  if (!resolvedProfile) {
    resolvedProfile = await checkExistingBuilderProfile(user);
  }

  const approved = isApprovedStudentMember({
    user,
    profile: resolvedProfile,
    membership,
    studentRequest: request,
    identityLink,
  });

  if (approved) {
    return {
      isApprovedForHub: true,
      accessStatus: 'approved',
      membership,
      request,
    };
  }

  if (
    identityLink?.identityStatus === 'suspended_or_revoked' ||
    membership?.status === 'suspended' ||
    membership?.status === 'revoked' ||
    request?.status === 'suspended'
  ) {
    return {
      isApprovedForHub: false,
      accessStatus: 'suspended',
      membership,
      request,
    };
  }

  if (request) {
    return {
      isApprovedForHub: false,
      accessStatus: request.status,
      membership,
      request,
    };
  }

  return {
    isApprovedForHub: false,
    accessStatus: 'not_requested',
    membership: null,
    request: null,
  };
}
