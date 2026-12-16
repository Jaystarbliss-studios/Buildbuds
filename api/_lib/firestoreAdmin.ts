import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import bundledAppletConfig from '../../firebase-applet-config.json' with { type: 'json' };

interface ServiceAccountJson {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

let cachedAccessToken: CachedToken | null = null;
let cachedAppletConfig: { projectId?: string; firestoreDatabaseId?: string } | null = null;

function readAppletConfig(): { projectId?: string; firestoreDatabaseId?: string } {
  if (cachedAppletConfig) return cachedAppletConfig;
  if (bundledAppletConfig && (bundledAppletConfig.projectId || bundledAppletConfig.firestoreDatabaseId)) {
    cachedAppletConfig = {
      projectId: bundledAppletConfig.projectId,
      firestoreDatabaseId: bundledAppletConfig.firestoreDatabaseId,
    };
    return cachedAppletConfig;
  }
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    cachedAppletConfig = JSON.parse(raw) as {
      projectId?: string;
      firestoreDatabaseId?: string;
    };
  } catch {
    cachedAppletConfig = {};
  }
  return cachedAppletConfig;
}

export function getServiceAccount(): ServiceAccountJson | null {
  const raw = process.env.FB_ADMIN_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ServiceAccountJson>;
    if (!parsed.client_email || !parsed.private_key || !parsed.project_id) {
      return null;
    }
    return {
      project_id: parsed.project_id,
      client_email: parsed.client_email,
      private_key: parsed.private_key.replace(/\\n/g, '\n'),
      token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
    };
  } catch {
    return null;
  }
}

export function isFirestoreAdminConfigured(): boolean {
  return Boolean(getServiceAccount());
}

export function getProjectAndDatabase(): { projectId: string; databaseId: string } {
  const sa = getServiceAccount();
  const appletCfg = readAppletConfig();
  const projectId =
    process.env.FIREBASE_PROJECT_ID ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    sa?.project_id ||
    appletCfg.projectId ||
    '';
  const databaseId =
    process.env.FIREBASE_DATABASE_ID ||
    process.env.VITE_FIREBASE_DATABASE_ID ||
    appletCfg.firestoreDatabaseId ||
    '(default)';
  return { projectId, databaseId };
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function getAdminAccessToken(): Promise<string> {
  const sa = getServiceAccount();
  if (!sa) {
    throw new Error(
      'Server Firestore Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) are not configured.'
    );
  }

  const nowMs = Date.now();
  if (cachedAccessToken && cachedAccessToken.expiresAtMs - 60_000 > nowMs) {
    return cachedAccessToken.accessToken;
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope:
        'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      exp,
      iat,
    })
  );
  const unsigned = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${unsigned}.${signature}`;

  const tokenRes = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error_description?: string;
    error?: string;
  };

  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(
      tokenData.error_description ||
        tokenData.error ||
        `Failed to mint Google OAuth access token (HTTP ${tokenRes.status}).`
    );
  }

  cachedAccessToken = {
    accessToken: tokenData.access_token,
    expiresAtMs: nowMs + (tokenData.expires_in || 3600) * 1000,
  };
  return tokenData.access_token;
}

/**
 * Mints a Firebase Auth Custom Token for the independent Build Buds Firebase project.
 * Used exclusively by the Jaystarbliss SSO backend callback after validating a single-use code.
 */
export function adminMintFirebaseCustomToken(
  uid: string,
  developerClaims?: Record<string, unknown>,
  overrideServiceAccount?: { client_email: string; private_key: string }
): string {
  const sa = overrideServiceAccount || getServiceAccount();
  if (!sa) {
    throw new Error(
      'Cannot mint Firebase Custom Token: FB_ADMIN_SERVICE_ACCOUNT_JSON is not configured.'
    );
  }
  const cleanUid = String(uid || '').trim();
  if (!cleanUid || cleanUid.length > 128) {
    throw new Error('Invalid UID for Firebase Custom Token.');
  }
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload: Record<string, unknown> = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat,
    exp,
    uid: cleanUid,
  };
  if (developerClaims && Object.keys(developerClaims).length > 0) {
    payload.claims = developerClaims;
  }
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const unsigned = `${header}.${encodedPayload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  return `${unsigned}.${signature}`;
}

export async function adminLookupFirebaseAuthUserByEmail(email: string): Promise<{
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName?: string;
} | null> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !isFirestoreAdminConfigured()) {
    return null;
  }
  try {
    const token = await getAdminAccessToken();
    const { projectId } = getProjectAndDatabase();
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email: [cleanEmail] }),
      }
    );
    const json = (await res.json().catch(() => ({}))) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        displayName?: string;
      }>;
    };
    const match = res.ok && Array.isArray(json.users) ? json.users[0] : undefined;
    if (!match || !match.localId) {
      return null;
    }
    return {
      uid: match.localId,
      email: match.email || cleanEmail,
      emailVerified: match.emailVerified === true,
      displayName: match.displayName,
    };
  } catch {
    return null;
  }
}

/**
 * Ensures a Build Buds Firebase Auth user exists for the mapped Build Buds UID (non-fatal if already exists).
 */
export async function adminEnsureFirebaseAuthUser(params: {
  uid: string;
  email?: string;
  displayName?: string;
}): Promise<{ ensured: boolean; warning?: string }> {
  if (!isFirestoreAdminConfigured()) {
    return { ensured: false, warning: 'Firebase Admin not configured.' };
  }
  try {
    const token = await getAdminAccessToken();
    const { projectId } = getProjectAndDatabase();
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ localId: [params.uid] }),
      }
    );
    const lookupJson = (await lookupRes.json().catch(() => ({}))) as {
      users?: Array<{ localId?: string }>;
    };
    if (lookupRes.ok && Array.isArray(lookupJson.users) && lookupJson.users.length > 0) {
      return { ensured: true };
    }

    const createRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          localId: params.uid,
          ...(params.email ? { email: params.email, emailVerified: true } : {}),
          ...(params.displayName ? { displayName: params.displayName } : {}),
        }),
      }
    );
    if (createRes.ok) {
      return { ensured: true };
    }
    // Note: Firebase Auth automatically provisions the UID upon signInWithCustomToken if it doesn't exist yet.
    return { ensured: false, warning: `Identity Toolkit returned HTTP ${createRes.status}` };
  } catch (err) {
    return {
      ensured: false,
      warning: err instanceof Error ? err.message : 'Could not pre-create Auth user.',
    };
  }
}

type FirestoreRestValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { timestampValue: string }
  | { arrayValue: { values?: FirestoreRestValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreRestValue> } };

export function toFirestoreValue(val: unknown): FirestoreRestValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreRestValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFirestoreValue(val: FirestoreRestValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return val.doubleValue;
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map((v) => fromFirestoreValue(v));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

export function fromFirestoreFields(
  fields?: Record<string, FirestoreRestValue>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

export function toFirestoreFields(
  data: Record<string, unknown>
): Record<string, FirestoreRestValue> {
  const fields: Record<string, FirestoreRestValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

function getDocumentsRootUrl(): { baseUrl: string; rootName: string } {
  const { projectId, databaseId } = getProjectAndDatabase();
  const rootName = `projects/${projectId}/databases/${databaseId}/documents`;
  const baseUrl = `https://firestore.googleapis.com/v1/${rootName}`;
  return { baseUrl, rootName };
}

export interface FirestoreDocSnapshot {
  exists: boolean;
  id: string;
  path: string;
  data: Record<string, unknown> | null;
}

export async function adminGetDoc(docPath: string): Promise<FirestoreDocSnapshot> {
  const token = await getAdminAccessToken();
  const { baseUrl } = getDocumentsRootUrl();
  const cleanPath = docPath.replace(/^\/+/, '');
  const id = cleanPath.split('/').pop() || '';
  const res = await fetch(`${baseUrl}/${cleanPath}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status === 404) {
    return { exists: false, id, path: cleanPath, data: null };
  }
  const json = (await res.json().catch(() => ({}))) as {
    fields?: Record<string, FirestoreRestValue>;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(json.error?.message || `Firestore GET ${cleanPath} failed (${res.status}).`);
  }
  return {
    exists: true,
    id,
    path: cleanPath,
    data: fromFirestoreFields(json.fields),
  };
}

export async function adminSetDoc(
  docPath: string,
  data: Record<string, unknown>,
  options?: { merge?: boolean }
): Promise<void> {
  const token = await getAdminAccessToken();
  const { baseUrl } = getDocumentsRootUrl();
  const cleanPath = docPath.replace(/^\/+/, '');
  const fields = toFirestoreFields(data);

  let url = `${baseUrl}/${cleanPath}`;
  if (options?.merge) {
    const maskParams = Object.keys(fields)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
      .join('&');
    if (maskParams) {
      url = `${url}?${maskParams}`;
    }
  }

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });

  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(json.error?.message || `Firestore PATCH ${cleanPath} failed (${res.status}).`);
  }
}

export async function adminDeleteDoc(docPath: string): Promise<void> {
  const token = await getAdminAccessToken();
  const { baseUrl } = getDocumentsRootUrl();
  const cleanPath = docPath.replace(/^\/+/, '');
  const res = await fetch(`${baseUrl}/${cleanPath}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(json.error?.message || `Firestore DELETE ${cleanPath} failed (${res.status}).`);
  }
}

export async function adminListCollection(
  collectionPath: string,
  options?: { pageSize?: number; maxDocs?: number }
): Promise<Array<{ id: string; path: string; data: Record<string, unknown> }>> {
  const token = await getAdminAccessToken();
  const { baseUrl } = getDocumentsRootUrl();
  const cleanCol = collectionPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const pageSize = Math.min(options?.pageSize ?? 200, 300);
  const maxDocs = options?.maxDocs ?? 1000;

  const docs: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
  let nextPageToken = '';

  while (docs.length < maxDocs) {
    const queryStr = nextPageToken
      ? `?pageSize=${pageSize}&pageToken=${encodeURIComponent(nextPageToken)}`
      : `?pageSize=${pageSize}`;
    const res = await fetch(`${baseUrl}/${cleanCol}${queryStr}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) break;
    const json = (await res.json().catch(() => ({}))) as {
      documents?: Array<{ name?: string; fields?: Record<string, FirestoreRestValue> }>;
      nextPageToken?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(
        json.error?.message || `Firestore LIST ${cleanCol} failed (${res.status}).`
      );
    }

    for (const d of json.documents || []) {
      const fullName = d.name || '';
      const id = fullName.split('/').pop() || '';
      docs.push({
        id,
        path: `${cleanCol}/${id}`,
        data: fromFirestoreFields(d.fields),
      });
      if (docs.length >= maxDocs) break;
    }

    if (!json.nextPageToken) break;
    nextPageToken = json.nextPageToken;
  }

  return docs;
}

export async function adminQueryCollectionEquals(
  collectionId: string,
  fieldPath: string,
  value: string | boolean | number,
  limitCount = 50
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const token = await getAdminAccessToken();
  const { baseUrl } = getDocumentsRootUrl();
  const res = await fetch(`${baseUrl}:runQuery`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId }],
        where: {
          fieldFilter: {
            field: { fieldPath },
            op: 'EQUAL',
            value: toFirestoreValue(value),
          },
        },
        limit: limitCount,
      },
    }),
  });

  const rows = (await res.json().catch(() => [])) as Array<{
    document?: { name?: string; fields?: Record<string, FirestoreRestValue> };
    error?: { message?: string };
  }>;

  if (!res.ok) {
    throw new Error(`Firestore runQuery on ${collectionId} failed (${res.status}).`);
  }

  const results: Array<{ id: string; data: Record<string, unknown> }> = [];
  for (const row of rows) {
    if (row.document?.name) {
      const id = row.document.name.split('/').pop() || '';
      results.push({
        id,
        data: fromFirestoreFields(row.document.fields),
      });
    }
  }
  return results;
}

export function buildAutoFirestoreId(): string {
  return crypto.randomBytes(12).toString('hex');
}

export async function adminGetDocData<T = Record<string, unknown>>(
  docPath: string
): Promise<T | null> {
  const snap = await adminGetDoc(docPath);
  if (!snap.exists || !snap.data) return null;
  return snap.data as T;
}

export interface FirestoreTransactionWrite {
  relativeDocPath: string;
  data?: Record<string, unknown>;
  delete?: boolean;
  mergeFields?: string[];
  preconditionExists?: boolean;
}

export async function adminBeginTransaction(): Promise<string> {
  const token = await getAdminAccessToken();
  const { baseUrl } = getDocumentsRootUrl();
  const res = await fetch(`${baseUrl}:beginTransaction`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ options: { readWrite: {} } }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    transaction?: string;
    error?: { message?: string };
  };
  if (!res.ok || !json.transaction) {
    throw new Error(json.error?.message || `Failed to begin Firestore transaction (${res.status}).`);
  }
  return json.transaction;
}

export async function adminBatchGetDocs(
  docPaths: string[],
  transaction?: string
): Promise<Map<string, Record<string, unknown> | null>> {
  const token = await getAdminAccessToken();
  const { baseUrl, rootName } = getDocumentsRootUrl();
  const cleanPaths = docPaths.map((p) => p.replace(/^\/+/, ''));
  const documents = cleanPaths.map((p) => `${rootName}/${p}`);

  const body: Record<string, unknown> = { documents };
  if (transaction) {
    body.transaction = transaction;
  }

  const res = await fetch(`${baseUrl}:batchGet`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const rows = (await res.json().catch(() => [])) as Array<{
    found?: { name: string; fields?: Record<string, FirestoreRestValue> };
    missing?: string;
    error?: { message?: string };
  }>;

  if (!res.ok) {
    throw new Error(`Firestore batchGet failed (${res.status}).`);
  }

  const result = new Map<string, Record<string, unknown> | null>();
  for (const row of rows) {
    if (row.found) {
      const relPath = row.found.name.replace(`${rootName}/`, '');
      result.set(relPath, fromFirestoreFields(row.found.fields));
    } else if (row.missing) {
      const relPath = row.missing.replace(`${rootName}/`, '');
      result.set(relPath, null);
    }
  }
  return result;
}

export async function adminCommitTransaction(
  transaction: string,
  writes: FirestoreTransactionWrite[]
): Promise<void> {
  const token = await getAdminAccessToken();
  const { baseUrl, rootName } = getDocumentsRootUrl();

  const firestoreWrites = writes.map((w) => {
    const cleanPath = w.relativeDocPath.replace(/^\/+/, '');
    const docName = `${rootName}/${cleanPath}`;
    if (w.delete) {
      const deleteObj: Record<string, unknown> = {
        delete: docName,
      };
      if (typeof w.preconditionExists === 'boolean') {
        deleteObj.currentDocument = { exists: w.preconditionExists };
      }
      return deleteObj;
    }
    const fields = toFirestoreFields(w.data || {});
    const writeObj: Record<string, unknown> = {
      update: { name: docName, fields },
    };
    if (w.mergeFields && w.mergeFields.length > 0) {
      writeObj.updateMask = { fieldPaths: w.mergeFields };
    }
    if (typeof w.preconditionExists === 'boolean') {
      writeObj.currentDocument = { exists: w.preconditionExists };
    }
    return writeObj;
  });

  const res = await fetch(`${baseUrl}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      transaction,
      writes: firestoreWrites,
    }),
  });

  const json = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; status?: string };
  };
  if (!res.ok) {
    throw new Error(json.error?.message || `Firestore transaction commit failed (${res.status}).`);
  }
}

export interface AtomicIdentityLinkCommitResult {
  status: 'activated' | 'already_active' | 'conflict';
  conflictReason?: string;
}

/**
 * Atomically activates an approved 1-to-1 identity link across `jaystarblissIdentityLinks/{uid}`,
 * `jaystarblissStudentIndex/{studentId}`, and optional `jaystarblissIdentityLinkRequests/{requestId}`
 * in a single Firestore read-write transaction.
 */
export async function adminActivateIdentityLinkAtomically(params: {
  buildBudsUid: string;
  jaystarblissStudentId: string;
  linkRecord: Record<string, unknown>;
  indexRecord: Record<string, unknown>;
  requestId?: string;
  requestUpdate?: Record<string, unknown>;
  membershipUpdate?: Record<string, unknown>;
}): Promise<AtomicIdentityLinkCommitResult> {
  const linkPath = `jaystarblissIdentityLinks/${params.buildBudsUid}`;
  const indexPath = `jaystarblissStudentIndex/${params.jaystarblissStudentId}`;
  const requestPath = params.requestId
    ? `jaystarblissIdentityLinkRequests/${params.requestId}`
    : null;

  const pathsToRead = [linkPath, indexPath];
  if (requestPath) pathsToRead.push(requestPath);

  const tx = await adminBeginTransaction();
  const docs = await adminBatchGetDocs(pathsToRead, tx);
  const existingLink = docs.get(linkPath) || null;
  const existingIndex = docs.get(indexPath) || null;

  // Detect 1-to-1 conflicts atomically inside the transaction
  if (
    existingIndex &&
    existingIndex.buildBudsUid &&
    String(existingIndex.buildBudsUid) !== params.buildBudsUid
  ) {
    return {
      status: 'conflict',
      conflictReason: `Jaystarbliss Student ID "${params.jaystarblissStudentId}" is already actively linked to another Build Buds account.`,
    };
  }

  if (
    existingLink &&
    existingLink.linkStatus !== 'REVOKED' &&
    existingLink.linkStatus !== 'REJECTED' &&
    existingLink.jaystarblissStudentId &&
    String(existingLink.jaystarblissStudentId) !== params.jaystarblissStudentId
  ) {
    return {
      status: 'conflict',
      conflictReason: `Build Buds account "${params.buildBudsUid}" is already actively linked to a different Jaystarbliss Student ID.`,
    };
  }

  const alreadyIdenticalActive =
    existingLink &&
    existingIndex &&
    String(existingLink.jaystarblissStudentId) === params.jaystarblissStudentId &&
    String(existingIndex.buildBudsUid) === params.buildBudsUid &&
    existingLink.linkStatus === 'ACTIVE' &&
    existingLink.identityStatus === params.linkRecord.identityStatus &&
    existingLink.privateHubAccess === params.linkRecord.privateHubAccess;

  const writes: FirestoreTransactionWrite[] = [
    {
      relativeDocPath: linkPath,
      data: params.linkRecord,
    },
    {
      relativeDocPath: indexPath,
      data: params.indexRecord,
    },
  ];

  if (requestPath && params.requestUpdate) {
    writes.push({
      relativeDocPath: requestPath,
      data: params.requestUpdate,
      mergeFields: Object.keys(params.requestUpdate),
    });
  }

  if (params.membershipUpdate) {
    writes.push({
      relativeDocPath: `communityMemberships/${params.buildBudsUid}`,
      data: params.membershipUpdate,
      mergeFields: Object.keys(params.membershipUpdate),
    });
  }

  await adminCommitTransaction(tx, writes);
  return { status: alreadyIdenticalActive ? 'already_active' : 'activated' };
}

/**
 * Atomically revokes/unlinks an active identity link while preserving audit history on
 * `jaystarblissIdentityLinks/{uid}` (marking `linkStatus: 'REVOKED'`) and removing the reverse index
 * `jaystarblissStudentIndex/{studentId}` inside a single Firestore transaction.
 */
export async function adminRevokeIdentityLinkAtomically(params: {
  buildBudsUid: string;
  jaystarblissStudentId: string;
  reason: string;
  nowIso: string;
  requestId?: string;
  revokedBy?: string;
}): Promise<{ revoked: boolean }> {
  const linkPath = `jaystarblissIdentityLinks/${params.buildBudsUid}`;
  const indexPath = `jaystarblissStudentIndex/${params.jaystarblissStudentId}`;
  const requestPath = params.requestId
    ? `jaystarblissIdentityLinkRequests/${params.requestId}`
    : null;

  const pathsToRead = [linkPath, indexPath];
  if (requestPath) pathsToRead.push(requestPath);

  const tx = await adminBeginTransaction();
  const docs = await adminBatchGetDocs(pathsToRead, tx);
  const existingLink = docs.get(linkPath) || null;
  const existingIndex = docs.get(indexPath) || null;

  const writes: FirestoreTransactionWrite[] = [];

  if (existingLink) {
    writes.push({
      relativeDocPath: linkPath,
      data: {
        linkStatus: 'REVOKED',
        identityStatus: 'suspended_or_revoked',
        privateHubAccess: false,
        explicitPrivateHubGrant: false,
        revokedAt: params.nowIso,
        revocationReason: params.reason,
        sessionInvalidatedAt: params.nowIso,
        updatedAt: params.nowIso,
      },
      mergeFields: [
        'linkStatus',
        'identityStatus',
        'privateHubAccess',
        'explicitPrivateHubGrant',
        'revokedAt',
        'revocationReason',
        'sessionInvalidatedAt',
        'updatedAt',
      ],
    });
  }

  if (existingIndex && String(existingIndex.buildBudsUid) === params.buildBudsUid) {
    writes.push({
      relativeDocPath: indexPath,
      delete: true,
    });
  }

  if (requestPath) {
    writes.push({
      relativeDocPath: requestPath,
      data: {
        status: 'REVOKED',
        decisionReason: params.reason,
        revokedAt: params.nowIso,
        decidedAt: params.nowIso,
        updatedAt: params.nowIso,
      },
      mergeFields: ['status', 'decisionReason', 'revokedAt', 'decidedAt', 'updatedAt'],
    });
  }

  writes.push({
    relativeDocPath: `communityMemberships/${params.buildBudsUid}`,
    data: {
      uid: params.buildBudsUid,
      status: 'revoked',
      privateHubAccess: false,
      jaystarblissIdentityStatus: 'suspended_or_revoked',
      revokedReason: params.reason,
      updatedAt: params.nowIso,
    },
    mergeFields: [
      'uid',
      'status',
      'privateHubAccess',
      'jaystarblissIdentityStatus',
      'revokedReason',
      'updatedAt',
    ],
  });

  if (writes.length === 0) {
    return { revoked: false };
  }

  await adminCommitTransaction(tx, writes);
  return { revoked: true };
}

/**
 * Atomically creates a Firestore document ONLY if it does not already exist
 * (using Firestore's `currentDocument: { exists: false }` precondition).
 * Used for cross-instance replay nonce protection and idempotent event deduplication.
 */
export async function adminCreateDocIfAbsent(
  docPath: string,
  data: Record<string, unknown>
): Promise<{ created: boolean }> {
  const token = await getAdminAccessToken();
  const { baseUrl, rootName } = getDocumentsRootUrl();
  const cleanPath = docPath.replace(/^\/+/, '');
  const docName = `${rootName}/${cleanPath}`;
  const fields = toFirestoreFields(data);

  const res = await fetch(`${baseUrl}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: { name: docName, fields },
          currentDocument: { exists: false },
        },
      ],
    }),
  });

  if (res.ok) {
    return { created: true };
  }

  const json = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; status?: string; code?: number };
  };
  const status = String(json.error?.status || '').toUpperCase();
  if (
    res.status === 409 ||
    status === 'ALREADY_EXISTS' ||
    status === 'FAILED_PRECONDITION' ||
    (res.status === 400 && /already exists/i.test(json.error?.message || ''))
  ) {
    return { created: false };
  }

  throw new Error(
    json.error?.message || `Firestore atomic create ${cleanPath} failed (${res.status}).`
  );
}

/**
 * Atomically verifies and consumes a single-use SSO challenge document (`ssoChallenges/{nonce}`)
 * inside a Firestore read-write transaction so concurrent Netlify instances cannot replay it.
 */
export async function adminConsumeSsoChallengeAtomically(
  nonce: string,
  nowIso = new Date().toISOString()
): Promise<{
  status: 'consumed' | 'already_used' | 'expired' | 'not_found';
  challenge?: Record<string, unknown>;
}> {
  const docPath = `ssoChallenges/${nonce}`;
  const tx = await adminBeginTransaction();
  const docs = await adminBatchGetDocs([docPath], tx);
  const existing = docs.get(docPath) || null;

  if (!existing) {
    return { status: 'not_found' };
  }
  if (existing.used === true) {
    return { status: 'already_used', challenge: existing };
  }
  const expiresAt = typeof existing.expiresAt === 'string' ? existing.expiresAt : '';
  if (expiresAt && Date.parse(expiresAt) < Date.parse(nowIso)) {
    return { status: 'expired', challenge: existing };
  }

  await adminCommitTransaction(tx, [
    {
      relativeDocPath: docPath,
      data: {
        used: true,
        usedAt: nowIso,
      },
      mergeFields: ['used', 'usedAt'],
      preconditionExists: true,
    },
  ]);

  return { status: 'consumed', challenge: existing };
}

