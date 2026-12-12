# Build Buds ↔ Jaystarbliss Studios Ecosystem Integration Contract (v1.1)

**Contract Version:** `v1.1` (`X-JBS-API-Version: v1`)  
**Central Authority:** Jaystarbliss Studios — `https://jaystarblissstudios.com` (`X-JBS-Service-Id: jaystarbliss-studios`)  
**Independent Community App:** Build Buds — `https://buildbuds.jaystarblissstudios.com` (`X-JBS-Service-Id: build-buds`)  

---

## 1. Architectural Boundaries

- **Two Independent Firebase Projects & Firestore Databases:** Build Buds owns its own Firebase Auth sessions, community profiles, posts, channels, messages, sub-groups, moderation logs, and local identity links. Jaystarbliss Studios owns official student identity, official school affiliation, Private Hub entitlement, publicity consent records, and the official Showcase publication queue.
- **No Direct Cross-Project Database Access:** Neither application connects directly to the other application's Firestore database or shares Firebase Admin SDK service accounts.
- **HTTPS-Only Transport:** All cross-application requests must use `https://` in production (plaintext `http://` is strictly rejected).

---

## 2. Canonical HMAC-SHA256 Service Authentication

Every server-to-server request (Build Buds → Jaystarbliss and Jaystarbliss → Build Buds, including all webhooks and statistics calls) **MUST** include these headers:

| Header | Required | Value |
|---|---|---|
| `X-JBS-API-Version` | Yes | `v1` |
| `X-JBS-Service-Id` | Yes | Lowercase: `build-buds` (calls from Build Buds) or `jaystarbliss-studios` (calls from Jaystarbliss) |
| `X-JBS-Key-Id` | Yes | Directional signing key ID: `JBS_OUTBOUND_KEY_ID=jbs-bb-k1` (Build Buds → Jaystarbliss) / `JBS_INBOUND_WEBHOOK_KEY_ID=jbs-wh-k1` (Jaystarbliss → Build Buds webhooks) |
| `X-JBS-Timestamp` | Yes | Unix epoch seconds as an integer string (e.g. `1765450000`) |
| `X-JBS-Nonce` | Yes | Cryptographically random hex string (8–128 chars; recommended 16 bytes / 32 hex chars) |
| `X-JBS-Signature` | Yes | `v1=<64-char-lowercase-hex>` (`HMAC-SHA256(secret, canonicalPayload)`) |

### Canonical Service-Request Signing Payload (7-Line Newline-Delimited)

```text
<UPPERCASE_HTTP_METHOD>
<CANONICAL_PATH_WITHOUT_QUERY>
<X-JBS-Timestamp>
<X-JBS-Nonce>
<LOWERCASE_HEX_SHA256_OF_EXACT_RAW_BODY>
<LOWERCASE_X-JBS-Service-Id>
<X-JBS-Key-Id>
```

### Canonical Dedicated Webhook Signing Payload (6-Line Newline-Delimited)

Webhooks also send `X-JBS-Event-Id` (matching `envelope.eventId`) and `X-JBS-Delivery-Id`:

```text
<X-JBS-Timestamp>
<X-JBS-Nonce>
<X-JBS-Event-Id>
<LOWERCASE_X-JBS-Service-Id>
<X-JBS-Key-Id>
<LOWERCASE_HEX_SHA256_OF_EXACT_RAW_BODY>
```

- For `GET` requests or empty bodies, `SHA256("")` is `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.
- The **exact raw UTF-8 request body** hashed into `SHA256_OF_EXACT_RAW_BODY` must be transmitted byte-for-byte without re-serialization.
- **Verification Requirements:**
  1. `X-JBS-API-Version === "v1"` and lowercase `X-JBS-Service-Id` matches the expected peer (`jaystarbliss-studios` on Build Buds inbound endpoints; `build-buds` on Jaystarbliss inbound endpoints).
  2. **Directional & Slot-Matched Key ID Validation:**
     - `X-JBS-Key-Id` must match the configured `primaryKeyId` (verified strictly with the primary secret) OR `previousKeyId` (verified strictly with the `*_PREVIOUS` secret). Unrecognized or mis-slotted key IDs/secrets are rejected before HMAC comparison.
  3. `|nowSeconds - timestamp| <= 300` (5-minute tolerance window).
  4. `X-JBS-Signature` matches `^v1=[0-9a-f]{64}$` and passes constant-time comparison (`crypto.timingSafeEqual`).
  5. **Persistent Atomic Replay Protection:** Nonce is atomically consumed in Firestore (`integrationReplayNonces/{namespace}_{nonce}` using precondition `exists == false`) in addition to an in-memory fast cache. Duplicate nonces within the window return `401`, even during secret rotation.
  6. **Webhook Event ID Parity:** Build Buds verifies the 6-line webhook signature against `X-JBS-Event-Id` and rejects (`400`) if `X-JBS-Event-Id !== envelope.eventId`. `X-JBS-Delivery-Id` is validated as present and logged for traceability.

### Directional Credential Mapping

| Direction | Build Buds Variable | Jaystarbliss Variable | Default Key ID |
|---|---|---|---|
| Build Buds → Jaystarbliss (Service API) | `JBS_OUTBOUND_HMAC_SECRET` / `JBS_OUTBOUND_KEY_ID` | `BUILD_BUDS_API_KEY` / `BUILD_BUDS_KEY_ID` | `jbs-bb-k1` |
| Build Buds → Jaystarbliss (Previous Slot) | `JBS_OUTBOUND_HMAC_SECRET_PREVIOUS` / `JBS_OUTBOUND_KEY_ID_PREVIOUS` | `BUILD_BUDS_API_KEY_PREVIOUS` / `BUILD_BUDS_KEY_ID_PREVIOUS` | — |
| Jaystarbliss → Build Buds (Webhooks) | `JBS_INBOUND_WEBHOOK_HMAC_SECRET` / `JBS_INBOUND_WEBHOOK_KEY_ID` | `BUILD_BUDS_WEBHOOK_SECRET` / `BUILD_BUDS_WEBHOOK_KEY_ID` | `jbs-wh-k1` |
| Jaystarbliss → Build Buds (Previous Slot) | `JBS_INBOUND_WEBHOOK_HMAC_SECRET_PREVIOUS` / `JBS_INBOUND_WEBHOOK_KEY_ID_PREVIOUS` | `BUILD_BUDS_WEBHOOK_SECRET_PREVIOUS` / `BUILD_BUDS_WEBHOOK_KEY_ID_PREVIOUS` | — |
| Independent SSO State Signing | `JBS_SSO_STATE_SECRET` | *(Build Buds server-only)* | — |

### Canonical Test Vectors (Shared Across Both Repositories)

- **Service-Request Vector:**
  - **Secret:** `jbs-v1-test-vector-secret-2026`
  - **Service ID:** `build-buds`
  - **Key ID:** `jbs-bb-k1`
  - **Timestamp:** `1765450000`
  - **Nonce:** `0123456789abcdef0123456789abcdef`
  - **Method:** `POST`
  - **Path:** `/api/v1/integrations/build-buds/students/authorize-post`
  - **Raw Body:** `{"jaystarblissStudentId":"stu_001","buildBudsUid":"jbs_uid_001","action":"publish_post"}`
  - **Canonical String:** `POST\n/api/v1/integrations/build-buds/students/authorize-post\n1765450000\n0123456789abcdef0123456789abcdef\n<SHA256(Raw Body)>\nbuild-buds\njbs-bb-k1`
  - **Signature:** `v1=<HMAC-SHA256("jbs-v1-test-vector-secret-2026", Canonical String)>` (lowercase hex)
- **Webhook Vector:**
  - **Secret:** `jbs-wh-v1-test-vector-secret-2026`
  - **Service ID:** `jaystarbliss-studios`
  - **Key ID:** `jbs-wh-k1`
  - **Event ID:** `evt_vector_001`
  - **Delivery ID:** `deliv_vector_001`
  - **Timestamp:** `1765450000`
  - **Nonce:** `fedcba9876543210fedcba9876543210`
  - **Canonical String:** `1765450000\nfedcba9876543210fedcba9876543210\nevt_vector_001\njaystarbliss-studios\njbs-wh-k1\n<SHA256(Raw Webhook Body)>`
  - **Signature:** `v1=<HMAC-SHA256("jbs-wh-v1-test-vector-secret-2026", Canonical String)>` (lowercase hex)

---

## 3. Cross-Project Single Sign-On (SSO) Flow

Students never create a second password in Build Buds, and Firebase ID tokens / Custom Tokens / service secrets are **NEVER** placed in URLs.

### Sequence

1. **Start (Build Buds → Jaystarbliss Portal):**
   - Build Buds `POST /api/sso/jaystarbliss/start` validates the strict callback URI (`https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback`), generates a 20-byte cryptographic `nonce` and a full-length HMAC-signed `state` token (encoding `nonce`, `redirectUri`, `returnTo`, `iat`, `exp` — **never truncated**; Jaystarbliss must preserve up to 1,024 chars), persists `ssoChallenges/{nonce}` (`used: false`, `expiresAt`), and returns the Jaystarbliss SSO portal URL (`JBS_SSO_AUTHORIZE_URL`, default `https://jaystarblissstudios.com/sso/build-buds`) with query params `client_id=build-buds`, `redirect_uri`, `state`, `nonce`.
2. **Student Authorization on Jaystarbliss:**
   - The Jaystarbliss portal verifies the signed-in student's Firebase ID token and invokes Jaystarbliss `POST /api/v1/integrations/build-buds/sso/authorize` with `{ redirectUri, state, nonce }`.
   - Jaystarbliss verifies the allowlisted `redirectUri`, preserves full-length `state` and `nonce`, creates a **single-use 60-second authorization code**, and redirects the browser to:
     `https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback?code=<CODE>&state=<STATE>&nonce=<NONCE>`
3. **Browser Scrub & Server-to-Server Exchange:**
   - Build Buds `/auth/jaystarbliss/callback` immediately removes `code`, `state`, and `nonce` from browser history (`window.history.replaceState`) and posts `{ code, state, nonce }` to Build Buds `POST /api/sso/jaystarbliss/exchange`.
   - Build Buds verifies the signed `state`, confirms `nonce` matches `state.payload.nonce`, atomically consumes `ssoChallenges/{nonce}` in Firestore (preventing multi-instance replay), and calls Jaystarbliss over HMAC-signed HTTPS:
     - **Endpoint:** `POST /api/v1/integrations/build-buds/sso/exchange`
     - **Request Body:** `{ "code": "...", "redirectUri": "https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback", "state": "...", "nonce": "..." }`
     - **Retry Policy:** `maxRetries: 0` (authorization codes are single-use).
   - Jaystarbliss atomically consumes the 60-second code, verifies exact `redirectUri`, `state`, and `nonce`, and returns:
     ```json
     {
       "jaystarblissStudentId": "stu_...",
       "displayName": "Ada B.",
       "approvedPublicityPreference": "first_name_initial",
       "schoolId": "sch_...",
       "schoolName": "Sunrise STEM Academy",
       "identityStatus": "active_private_hub",
       "privateHubAccess": true,
       "explicitPrivateHubGrant": true,
       "publicityPermission": "approved",
       "publicityConsentEvidence": {
         "consentRecordId": "con_...",
         "grantedAt": "2026-09-01T10:00:00.000Z",
         "scope": "showcase_public_attribution"
       },
       "verifiedAt": "2026-12-11T12:00:00.000Z",
       "entitlementLastUpdatedAt": "2026-12-11T12:00:00.000Z"
     }
     ```
4. **Build Buds Session Creation:**
   - Build Buds maps the student by stable `jaystarblissStudentId` (`jaystarblissStudentIndex` + `jaystarblissIdentityLinks`), mints an independent Build Buds Firebase Custom Token (returned only in the HTTPS POST JSON body), and signs into Build Buds via `signInWithCustomToken`.
   - **SSO alone NEVER grants student posting privileges.**

---

## 4. Private Hub Entitlement & Protected Publishing Gate

- **Authoritative States:** `registered_student` | `identity_verified` | `active_private_hub` | `suspended_or_revoked`.
- **Policy Invariant:** Official school affiliation alone **NEVER** grants Private Hub access. Publishing is allowed **ONLY** when Jaystarbliss returns:
  - `authorized === true`
  - `privateHubAccess === true`
  - `identityStatus === "active_private_hub"`
  - `explicitPrivateHubGrant !== false` and `schoolAffiliationOnly !== true`
- **Endpoint:** `POST /api/v1/integrations/build-buds/students/authorize-post`
  - **Request Body:** `{ "jaystarblissStudentId": "...", "buildBudsUid": "...", "action": "publish_post" | "submit_showcase" | "upload_student_media" }`
  - **Fail-Closed Rule:** Any network outage, HTTP 5xx, timeout, unconfigured credential, missing link, or revoked state **DENIES** the protected action.
- **Protected Build Buds Routes:**
  - `POST /api/posts/publish`
  - `POST /api/showcase/submit`
  - `POST /api/cloudinary/signature` (when `purpose` is `student_project` or `hub_cover`)
  - `GET /api/entitlement/status`
- **Firestore Enforcement:** Direct client creation of student posts in `publicPosts` and `showcaseSubmissions` is denied in `firestore.rules`. Private Hub participation rules also check `isNotRevokedByJaystarbliss()` so local records can never override an upstream Jaystarbliss revocation.

---

## 5. Canonical Webhook Contract (Jaystarbliss → Build Buds)

- **Endpoint:** `POST https://buildbuds.jaystarblissstudios.com/api/v1/integrations/jaystarbliss/webhooks`
- **Authentication:** Dedicated 6-line V1.1 webhook HMAC-SHA256 (`v1=<hex>`) with `X-JBS-Service-Id: jaystarbliss-studios`, `X-JBS-Event-Id`, and `X-JBS-Delivery-Id` computed over the exact raw JSON body.
- **Canonical Envelope:**
  ```json
  {
    "apiVersion": "v1",
    "eventId": "evt_01J...",
    "idempotencyKey": "idem_...",
    "sourceSystem": "jaystarbliss-studios",
    "targetApp": "build-buds",
    "eventType": "school.approved",
    "entityType": "school",
    "entityId": "sch_123",
    "occurredAt": "2026-12-11T12:00:00.000Z",
    "payload": { ... }
  }
  ```
- **Supported Event Types:**
  - **School:** `school.approved`, `school.updated`, `school.suspended`, `school.deaffiliated`, `school.reactivated` *(legacy alias `school.created` also mapped to `school.approved`)*
  - **Student:** `student.entitlement_updated`, `student.suspended`, `student.revoked`, `student.entitlement_restored`, `student.session.logout`
  - **Showcase:** `showcase.status_updated`
- **Deduplication & Atomicity:** Build Buds persists `integrationProcessedEvents/{eventId}` **only after** critical Firestore updates succeed. Duplicate `eventId` deliveries return `200 { "received": true, "deduplicated": true }`. Failures return `500` with diagnostic logging so the Jaystarbliss outbox safely retries.

---

## 6. Official School Synchronization

- **Endpoint:** `GET /api/v1/integrations/build-buds/schools?since=<ISO>&cursor=<CURSOR>&limit=100`
- **Response:**
  ```json
  {
    "schools": [
      {
        "id": "sch_001",
        "name": "Sunrise STEM Academy",
        "logoUrl": "https://...",
        "location": "Lagos, Nigeria",
        "affiliationStatus": "active",
        "updatedAt": "2026-12-11T12:00:00.000Z"
      }
    ],
    "syncedAt": "2026-12-11T12:00:00.000Z",
    "hasMore": false,
    "nextCursor": null
  }
  ```
- Build Buds loops cursor pagination (`hasMore === true && nextCursor`) for both `full` and `incremental` syncs, upserts into server-only `officialSchools/{schoolId}`, never allows Build Buds admins/users to create or approve official affiliated schools, and preserves historical project references when a school is `suspended` or `deaffiliated`.

---

## 7. Showcase Forwarding & Editorial Status Retrieval

- **Forward Intake Endpoint (Build Buds → Jaystarbliss):** `POST /api/v1/integrations/build-buds/showcase-submissions`
  - **Headers:** Canonical V1.1 HMAC headers + `Idempotency-Key: bb-showcase-forward:v1:<projectId>`
  - **Request Body:**
    ```json
    {
      "sourceApplication": "build-buds",
      "idempotencyKey": "bb-showcase-forward:v1:post_123",
      "sourceProjectId": "post_123",
      "buildBudsProjectId": "post_123",
      "sourceProjectUrl": "https://buildbuds.jaystarblissstudios.com/community/posts/post_123",
      "title": "...",
      "summary": "...",
      "description": "...",
      "category": "Games",
      "tags": ["scratch"],
      "student": {
        "jaystarblissStudentId": "stu_001",
        "buildBudsUid": "jbs_...",
        "approvedDisplayName": "Ada B.",
        "approvedPublicityPreference": "nickname_or_first_initial",
        "publicityPermission": "approved",
        "publicityConsentEvidence": {
          "consentRecordId": "con_001",
          "verifiedAt": "2026-12-11T12:00:00.000Z",
          "source": "jaystarbliss_identity_link"
        },
        "schoolId": "sch_001",
        "schoolName": "Sunrise STEM Academy"
      },
      "mediaAssets": [
        {
          "publicId": "build-buds/student-projects/...",
          "secureUrl": "https://res.cloudinary.com/...",
          "resourceType": "image",
          "ownerUid": "jbs_...",
          "format": "webp",
          "width": 1280,
          "height": 720,
          "bytes": 84200
        }
      ],
      "links": {
        "buildBudsUrl": "https://buildbuds.jaystarblissstudios.com/community/posts/post_123",
        "websiteUrl": "https://...",
        "gameUrl": "https://...",
        "githubUrl": "https://..."
      },
      "editorialNote": "...",
      "forwardedBy": { "adminUid": "...", "adminEmail": "..." },
      "autoPublish": false
    }
    ```
  - **Strict Rules:** Never forward `private_only`, `parent_consent_required`, or unverified `unknown` publicity consent; never invent consent; never expose private legal names; validate Cloudinary asset ownership before forwarding; never re-upload existing Cloudinary assets; always set `autoPublish: false`.
- **Status Retrieval Endpoint (Build Buds → Jaystarbliss):** `GET /api/v1/integrations/build-buds/showcase-submissions/:submissionId`
  - **Response:** `{ "submissionId", "sourceProjectId", "status", "reviewerResponse", "updatedAt", "publishedUrl", "publishedAt" }`
  - **Valid Statuses:** `pending_review`, `under_review`, `changes_requested`, `approved`, `published`, `rejected`.

---

## 8. Community Statistics Contract (Jaystarbliss → Build Buds)

- **Endpoint:** `GET https://buildbuds.jaystarblissstudios.com/api/v1/integrations/jaystarbliss/community-statistics`
- **Auth:** Canonical V1.1 HMAC-SHA256 headers (`X-JBS-Service-Id: jaystarbliss-studios`).
- **Response Schema:**
  ```json
  {
    "apiVersion": "v1",
    "generatedAt": "2026-12-11T12:00:00.000Z",
    "metrics": {
      "totalRegisteredBuilders": 142,
      "activeBuilders30d": 68,
      "activeBuildersWindowDays": 30,
      "activeBuildersDefinition": "Unique non-banned builders who created/updated a profile or published a project within the last 30 days.",
      "totalPublishedStudentProjects": 54,
      "totalApprovedShowcasedProjects": 12,
      "totalCommunityMessages": 830,
      "totalPublicReactions": 410,
      "totalPublicComments": 95,
      "affiliatedSchoolParticipation": [
        {
          "schoolId": "sch_001",
          "schoolName": "Sunrise STEM Academy",
          "builderCount": 24,
          "projectCount": 11,
          "officialAffiliated": true
        }
      ],
      "trends": {
        "last7Days": { "newBuilders": 8, "publishedProjects": 4 },
        "last30Days": { "newBuilders": 31, "publishedProjects": 19 }
      }
    }
  }
  ```
- Strictly aggregate counts only; zero student PII, zero private messages, zero fabricated counts.

---

## 9. Shared Cloudinary Media Governance

| Purpose | Folder (Server-Enforced) | Signed Preset (Server-Enforced) | Supported Resource Types & Formats | Max Size | Private Hub Entitlement |
|---|---|---|---|---|---|
| `student_project` | `build-buds/student-projects` | `bb-student-projects-signed` | `image` (`jpg`, `jpeg`, `png`, `webp`, `avif`: 5 MB) or `video` (`mp4`, `webm`, `mov`: 25 MB) | 5 MB (img) / 25 MB (vid) | **Required (Live Check)** |
| `hub_cover` | `build-buds/student-projects` | `bb-student-projects-signed` | `image` (`jpg`, `jpeg`, `png`, `webp`, `avif`) | 5 MB | **Required (Live Check)** |
| `profile_media` | `build-buds/profile-media` | `bb-profile-media-signed` | `image` (`jpg`, `jpeg`, `png`, `webp`, `avif`) | 2 MB | Not required |

- Arbitrary `folder`, `uploadPreset`, or unsupported `resourceType` (such as `raw` or `auto`) supplied by clients are strictly rejected (`400`).
- `CLOUDINARY_API_SECRET` is strictly server-only and never bundled into client assets.

---

## 10. Standard Error Codes, Idempotency & Retry Behavior

| HTTP Status | Meaning | Retry Policy |
|---|---|---|
| `400` | Validation error, unsupported event, invalid state/redirect, missing consent | Never retry |
| `401` | Missing/invalid/replayed HMAC signature, wrong `X-JBS-Service-Id`, invalid Firebase token | Never retry |
| `403` | Insufficient role or missing active Private Hub entitlement | Never retry |
| `404` | Referenced resource or submission not found | Never retry |
| `409` | Replayed single-use SSO nonce/code or duplicate conflict | Never retry |
| `429` | Rate limit exceeded | Exponential backoff (max 2–3 retries) |
| `502` / `503` / `504` | Upstream timeout, transient failure, or external configuration pending | Exponential backoff (`250ms * 3^attempt`) except SSO code exchange (`0` retries) |
