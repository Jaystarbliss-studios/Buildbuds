# Build Buds — Netlify Deployment & Jaystarbliss Ecosystem Integration Guide (v1.1)

**Production Domain:** `https://buildbuds.jaystarblissstudios.com`  
**Central Ecosystem Authority:** `https://jaystarblissstudios.com`  
**Canonical Protocol Contract:** `docs/BUILD-BUDS-ECOSYSTEM-INTEGRATION.md`  
**Hosting Platform:** Netlify (`netlify.toml` — build output `dist`, serverless bridge `netlify/functions/api.ts`)  
**Node / npm Runtime:** Node `24.24.0` (enforced via `.nvmrc`, `package.json` `engines`, and `.github/workflows/ci.yml`), npm `>=10.0.0` (verified on `11.21.3`)

---

## 1. Architecture Summary

- **Independent Firebase Project:** Build Buds runs on its own Firebase project and Firestore database configured in checked-in public `firebase-applet-config.json` (with optional `VITE_FIREBASE_*` public browser overrides). Never share Jaystarbliss Studios' Firebase project or service account with Build Buds.
- **Directional HMAC-SHA256 API (`v1.1`):**
  - Outbound **Build Buds → Jaystarbliss** requests (`X-JBS-Service-Id: build-buds`) sign the 7-line canonical payload using `JBS_OUTBOUND_HMAC_SECRET` and `JBS_OUTBOUND_KEY_ID` (`jbs-bb-k1`).
  - Inbound **Jaystarbliss → Build Buds** webhooks (`X-JBS-Service-Id: jaystarbliss-studios`) verify the 6-line webhook payload against `JBS_INBOUND_WEBHOOK_HMAC_SECRET` and `JBS_INBOUND_WEBHOOK_KEY_ID` (`jbs-wh-k1`).
  - Slot-matched secret rotation is enforced: `*_KEY_ID` is verified exclusively with primary secret, and `*_KEY_ID_PREVIOUS` is verified exclusively with `*_HMAC_SECRET_PREVIOUS`. Unrecognized or mis-slotted keys are rejected, and persistent cross-instance nonce replay checks (`integrationReplayNonces`) remain active during rotation.
- **Netlify Serverless Function Bridge:** `netlify.toml` routes `/api/*` with `status = 200` and `force = true` to `/.netlify/functions/api` (`netlify/functions/api.ts`) using `esbuild`, preserving the exact raw request body string for `/api/v1/integrations/jaystarbliss/webhooks` before any JSON parsing.
- **Shared Cloudinary Governance:** User media uploads directly from the browser to Cloudinary using server-signed parameters from `POST /api/cloudinary/signature` (never stored on Netlify).

---

## 2. Netlify Build Settings & Authorized Domains

1. **Repository & Build Settings (`netlify.toml`):**
   - **Repository:** `https://github.com/Jaystarbliss-studios/Buildbuds`
   - **Node version:** `24.24.0` (from `.nvmrc`)
   - **Build command:** `npm run build`
   - **Publish directory:** `dist`
   - **Functions directory:** `netlify/functions` (`node_bundler = "esbuild"`)
2. **Redirects & Headers (`netlify.toml`):**
   - `/api/*` → `/.netlify/functions/api/:splat` (`status = 200`, `force = true`) precedes the SPA fallback `/*` → `/index.html` (`status = 200`).
   - `/api/*` sets `Cache-Control: no-store, no-cache, must-revalidate, private` and `Pragma: no-cache`.
3. **Custom Domain & HTTPS:**
   - Attach `buildbuds.jaystarblissstudios.com` and enable Netlify DNS / Let's Encrypt HTTPS.
4. **Firebase Authorized Domains (Required):**
   - In the **Build Buds Firebase Console → Authentication → Settings → Authorized domains**, ensure both are listed:
     - `buildbuds.jaystarblissstudios.com`
     - `*.netlify.app` (or specific Netlify deploy-preview domain if testing deploy previews)
     - `localhost` (local development/emulator testing)

---

## 3. Netlify Secrets Scanning & Public Firebase Client Configuration

### Why the prior Netlify deploy stopped at Secrets Scanning
Netlify Secrets Scanning flagged `FIREBASE_API_KEY` and `FIREBASE_AUTH_DOMAIN` detected in `firebase-applet-config.json` because those exact keys were **also** configured as Netlify site environment variables while `vite.config.ts` had `envPrefix: ['VITE_', 'FIREBASE_']`.

Firebase Web SDK values in `firebase-applet-config.json` (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`, `firestoreDatabaseId`) are **intentionally public browser identifiers**, not private Admin credentials. Protection relies on Firebase Auth, Firestore Security Rules (`firestore.rules`), and HTTP referrer / API restrictions — **do not rotate the public Firebase web API key** and **never disable Netlify Secrets Scanning** (`SECRETS_SCAN_ENABLED` stays enabled with zero broad path exclusions).

### Required Administrator Action in Netlify Environment Variables
1. **REMOVE duplicate public variables from Netlify:**
   - Delete `FIREBASE_API_KEY`
   - Delete `FIREBASE_AUTH_DOMAIN`
   - *(Also remove `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_APP_ID`, `FIREBASE_DATABASE_ID`, and any legacy `JBS_INTEGRATION_HMAC_SECRET*` / `JBS_INBOUND_KEY_ID` entries if present.)*
   - `src/firebase.ts` automatically loads checked-in `firebase-applet-config.json`, and `vite.config.ts` now enforces `envPrefix: ['VITE_']` so Netlify will never re-expose unprefixed server variables into client bundles.
2. **Scope private credentials strictly to Netlify Functions (Server-Only):**
   - Never prefix server secrets with `VITE_`.

---

## 4. Complete Netlify Environment Variables Reference

### A. Public Client Configuration (Optional Overrides Only)
| Variable | Requirement | Notes |
|---|---|---|
| `VITE_CLOUDINARY_CLOUD_NAME` | **Required for browser media uploads** | Shared Cloudinary cloud name (public, safe in client bundle) |
| `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_DATABASE_ID` | *Optional* | Leave unset in standard Build Buds deploys; checked-in `firebase-applet-config.json` supplies these values |

### B. Origin & Build Configuration (Server-Side)
| Variable | Requirement | Value / Notes |
|---|---|---|
| `BUILDBUDS_APP_URL` | **Required** | `https://buildbuds.jaystarblissstudios.com` |
| `BUILDBUDS_ALLOWED_ORIGINS` | **Required** | `https://buildbuds.jaystarblissstudios.com` *(comma-separated if adding staging)* |
| `APP_URL` | **Required** | `https://buildbuds.jaystarblissstudios.com` |

### C. Required Serverless Functions-Only Credentials (NEVER in Client Bundle)

#### Build Buds Firebase Admin
| Variable | Requirement | Notes |
|---|---|---|
| `FB_ADMIN_SERVICE_ACCOUNT_JSON` | **Required** | JSON credentials for the **Build Buds** Firebase project ONLY (used for SSO custom tokens, live Private Hub gate, atomic nonces, webhook idempotency). Never use Jaystarbliss Studios' service account. |

#### Directional Jaystarbliss Ecosystem Credentials & Mapping

| Build Buds Netlify Env Var | Jaystarbliss Env Var | Requirement | Default / Expected Value |
|---|---|---|---|
| `JBS_INTEGRATION_API_BASE_URL` | `NEXT_PUBLIC_SITE_URL` / origin | **Required** | `https://jaystarblissstudios.com` (HTTPS enforced in prod) |
| `JBS_INTEGRATION_SERVICE_ID` | peer expectations | **Required** | `build-buds` |
| `JBS_SSO_AUTHORIZE_URL` | SSO portal route | **Required** | `https://jaystarblissstudios.com/sso/build-buds` |
| `JBS_SSO_STATE_SECRET` | *(Build Buds only)* | **Required for SSO** | Dedicated independent 32+ byte random hex secret (never reused for outbound/inbound HMAC) |
| `JBS_OUTBOUND_HMAC_SECRET` | `BUILD_BUDS_API_KEY` | **Required** | Shared secret for Build Buds → Jaystarbliss API calls |
| `JBS_OUTBOUND_KEY_ID` | `BUILD_BUDS_KEY_ID` | **Required** | `jbs-bb-k1` |
| `JBS_OUTBOUND_HMAC_SECRET_PREVIOUS` | `BUILD_BUDS_API_KEY_PREVIOUS` | *Optional (rotation)* | Previous outbound secret during zero-downtime key rotation |
| `JBS_OUTBOUND_KEY_ID_PREVIOUS` | `BUILD_BUDS_KEY_ID_PREVIOUS` | *Optional (rotation)* | Previous outbound key ID paired strictly with `*_PREVIOUS` |
| `JBS_INBOUND_WEBHOOK_HMAC_SECRET` | `BUILD_BUDS_WEBHOOK_SECRET` | **Required** | Shared secret for Jaystarbliss → Build Buds webhooks |
| `JBS_INBOUND_WEBHOOK_KEY_ID` | `BUILD_BUDS_WEBHOOK_KEY_ID` | **Required** | `jbs-wh-k1` |
| `JBS_INBOUND_WEBHOOK_HMAC_SECRET_PREVIOUS` | `BUILD_BUDS_WEBHOOK_SECRET_PREVIOUS` | *Optional (rotation)* | Previous webhook secret during rotation window |
| `JBS_INBOUND_WEBHOOK_KEY_ID_PREVIOUS` | `BUILD_BUDS_WEBHOOK_KEY_ID_PREVIOUS` | *Optional (rotation)* | Previous webhook key ID paired strictly with `*_PREVIOUS` |

#### Shared Cloudinary Media (Server-Only Secrets)
| Variable | Requirement | Value / Notes |
|---|---|---|
| `CLOUDINARY_CLOUD_NAME` | **Required** | Same cloud name as `VITE_CLOUDINARY_CLOUD_NAME` |
| `CLOUDINARY_API_KEY` | **Required** | Cloudinary API key (server-side signature generation & asset deletion) |
| `CLOUDINARY_API_SECRET` | **Required** | Cloudinary API secret (**never** expose to Vite/browser) |
| `CLOUDINARY_PROJECT_FOLDER` | **Required** | `build-buds/student-projects` |
| `CLOUDINARY_PROFILE_FOLDER` | **Required** | `build-buds/profile-media` |
| `CLOUDINARY_PROJECT_UPLOAD_PRESET` | **Required** | `bb-student-projects-signed` (Signed upload preset) |
| `CLOUDINARY_PROFILE_UPLOAD_PRESET` | **Required** | `bb-profile-media-signed` (Signed upload preset) |
| `CLOUDINARY_UPLOAD_PRESET` | *Optional fallback* | `bb-student-projects-signed` |

#### Transactional Email via Resend (Server-Only)
| Variable | Requirement | Value / Notes |
|---|---|---|
| `RESEND_API_KEY` | **Required for student emails** | Server-side Resend API key |
| `BUILDBUDS_FROM_EMAIL` | **Required for student emails** | `Build Buds <notifications@jaystarbliss.com>` |

### D. Optional Server-Only Overrides
- `JBS_INBOUND_SERVICE_HMAC_SECRET`, `JBS_INBOUND_SERVICE_KEY_ID`, `JBS_INBOUND_SERVICE_HMAC_SECRET_PREVIOUS`, `JBS_INBOUND_SERVICE_KEY_ID_PREVIOUS` *(optional dedicated key slot for inbound Jaystarbliss requests to `/api/v1/integrations/jaystarbliss/community-statistics` when distinct from outbound API key)*
- `JW_STUDIOS_PORTAL_VERIFY_URL`, `JW_STUDIOS_PORTAL_API_KEY` *(optional legacy verification fallback)*
- `GEMINI_API_KEY` *(optional server-side AI runtime key)*

---

## 5. Webhook & Service-Request Signing Summary

- **Outbound Service Requests (7-line canonical payload):**
  `METHOD\nCANONICAL_PATH_WITHOUT_QUERY\nTIMESTAMP\nNONCE\nSHA256_HEX_OF_EXACT_RAW_BODY\nbuild-buds\n<JBS_OUTBOUND_KEY_ID>`
- **Inbound Webhooks (6-line canonical payload):**
  `TIMESTAMP\nNONCE\nX-JBS-Event-Id\njaystarbliss-studios\n<JBS_INBOUND_WEBHOOK_KEY_ID>\nSHA256_HEX_OF_EXACT_RAW_BODY`
- **Headers Required on Webhooks:**
  - `X-JBS-API-Version: v1`
  - `X-JBS-Service-Id: jaystarbliss-studios`
  - `X-JBS-Key-Id: jbs-wh-k1` *(or `JBS_INBOUND_WEBHOOK_KEY_ID_PREVIOUS` during rotation)*
  - `X-JBS-Timestamp`, `X-JBS-Nonce`, `X-JBS-Signature: v1=<64-char hex>`
  - `X-JBS-Event-Id` **(must match `envelope.eventId` byte-for-byte)**
  - `X-JBS-Delivery-Id`

---

## 6. SSO Security & Fail-Closed Requirements

- `JBS_SSO_STATE_SECRET` is independent of outbound/inbound HMAC secrets. In production (`NODE_ENV === 'production'`), SSO routes fail closed (`503`) unless `JBS_SSO_STATE_SECRET`, `FB_ADMIN_SERVICE_ACCOUNT_JSON`, and `JBS_OUTBOUND_HMAC_SECRET` are configured.
- `POST /api/sso/jaystarbliss/start` persists single-use challenges in `ssoChallenges/{nonce}` and returns a signed `state` token + `nonce`.
- `POST /api/sso/jaystarbliss/exchange` atomically consumes `ssoChallenges/{nonce}`, validates `redirectUri`, verifies `state`/`nonce`, exchanges the single-use 60s authorization code (`maxRetries: 0`), and returns the Build Buds Firebase Custom Token exclusively in the HTTPS JSON response body.

---

## 7. npm Install-Script Governance (Netlify Security Note)

During clean `npm ci` on Node `24.24.0`, verified packages such as `esbuild` and `protobufjs` (or dependencies under `@firebase/util` / `@google/genai` toolchains) may run postinstall native/binary steps. Keep npm script auditing enabled and review/approve **only** verified build/runtime packages (`esbuild`, `protobufjs`, `@firebase/util`, `@google/genai`) in Netlify build approvals if prompted — never pass `--ignore-scripts` globally across runtime breaks or blindly trust unverified third-party scripts.

---

## 8. Mapped Netlify API Endpoints (`netlify/functions/api.ts`)

| Endpoint | Method | Auth | Purpose |
|---|---|---|---|
| `/api/v1/integrations/jaystarbliss/health` | `GET` | Public metadata | Integration readiness (`connected`, `configured_unverified`, `awaiting_external_configuration`) |
| `/api/v1/integrations/jaystarbliss/webhooks` | `POST` | 6-line Webhook HMAC (`jbs-wh-k1`) | School sync, two-sided identity link (`identity_link.approved`, `identity_link.rejected`, `identity_link.revoked`), student entitlement/logout, showcase status updates |
| `/api/v1/integrations/jaystarbliss/community-statistics` | `GET` | 7-line Service HMAC (`jaystarbliss-studios`) | Aggregate, zero-PII community engagement metrics |
| `/api/v1/integrations/jaystarbliss/share-destinations` | `GET`/`POST` | 7-line Service HMAC (`jaystarbliss-studios`) | Returns only channels, groups, and community feed destinations permitted for an active linked student |
| `/api/v1/integrations/jaystarbliss/share-content` | `POST` | 7-line Service HMAC (`jaystarbliss-studios`) | Idempotent incoming content sharing from Jaystarbliss into permitted Build Buds channels, groups, or community feed |
| `/api/sso/jaystarbliss/start` | `POST` | Public (rate-limited) | Creates signed `state` + persistent `ssoChallenges/{nonce}` |
| `/api/sso/jaystarbliss/exchange` | `POST` | Signed `state` + `nonce` | Exchanges single-use 60s code & mints Custom Token strictly for ACTIVE 1-to-1 linked accounts (`403 IDENTITY_LINK_REQUIRED` otherwise) |
| `/api/sso/jaystarbliss/portal-handoff` | `POST` | Firebase ID Token | Reverse SSO (`Build Buds -> Jaystarbliss`) for active linked accounts without tokens in URLs |
| `/api/entitlement/status` | `GET` | Firebase ID Token | Live Jaystarbliss Private Hub eligibility check |
| `/api/posts/publish` | `POST` | Firebase ID Token + Private Hub Gate | Authoritative student project publishing (supports uploaded images and verified link previews) |
| `/api/showcase/submit` | `POST` | Firebase ID Token + Private Hub Gate | Private Hub showcase submission |
| `/api/cloudinary/signature` | `POST` | Firebase ID Token (+ Private Hub Gate for `student_project`/`hub_cover`) | Signed Cloudinary upload parameters |
| `/api/cloudinary/delete` | `POST` | Firebase ID Token / Admin | Deletes owned Cloudinary media assets |
| `/api/schools/sync` | `POST` | Build Buds Admin Token | Cursor-paginated official school sync |
| `/api/schools/request-review` | `POST` | Firebase ID Token | Submits non-authoritative school review request |
| `/api/admin/search-jaystarbliss-students` | `POST` | Build Buds Admin Token | Proxies official Jaystarbliss student search with masked emails and ambiguity checks |
| `/api/admin/link-student-identity` | `POST` | Build Buds Admin Token | Initiates durable two-sided link/unlink requests (`PENDING_JAYSTARBLISS_APPROVAL`) and idempotent sync retries (no manual activation bypass) |
| `/api/admin/forward-showcase` | `POST` | Build Buds Admin Token | Idempotent, consent-verified Showcase forwarding (`autoPublish: false`) |
| `/api/admin/sync-forward-status` | `POST` | Build Buds Admin Token | Pulls authoritative editorial statuses |
| `/api/admin/ecosystem-status` | `GET` | Build Buds Admin Token | Admin Center integration diagnostics across all 11 health/link states (secrets omitted) |
| `/api/student-access/submit`, `approve`, `reject`, `notify` | `POST` | Public / Admin Token | Student access onboarding & Resend emails |
| `/api/contributions/award` | `POST` | Firebase ID Token | Server-validated contribution awards |
| `/api/link-preview` | `GET`/`POST` | Firebase ID Token (rate-limited) | Hardened SSRF-safe metadata preview proxy with HTTPS image verification |

*No new undocumented environment variables are required beyond the canonical V1.1 configuration listed in Section 4.*

---

## 9. Local Verification & CI Sequence

```bash
npm ci
npm run lint
npm test
npm run test:ecosystem
firebase emulators:exec --project buildbuds-rules-test --only firestore "npm run test:rules"
npm run build
```

---

## 10. Post-Deployment Smoke Tests (Staging / Production)

1. `GET https://buildbuds.jaystarblissstudios.com/api/v1/integrations/jaystarbliss/health` → verify `apiVersion: "v1"`, `contractVersion: "v1.1"`, `serviceId: "build-buds"`, `checks.outboundKeyId === "jbs-bb-k1"`, `checks.inboundWebhookKeyId === "jbs-wh-k1"`, `checks.ssoStateSecretConfigured === true`, and `checks.firebaseAdminConfigured === true`.
2. Send unsigned `POST` to `/api/v1/integrations/jaystarbliss/webhooks` → confirm `401`.
3. Send unsigned `GET` to `/api/v1/integrations/jaystarbliss/community-statistics` → confirm `401`.
4. From Jaystarbliss Studios, dispatch a signed test webhook including **both** `X-JBS-Event-Id` (matching `envelope.eventId`) and `X-JBS-Delivery-Id` signed with `jbs-wh-k1` (`BUILD_BUDS_WEBHOOK_SECRET`) → verify `200`, replay same nonce → verify `401`, replay new nonce with same `eventId` → verify `200 { deduplicated: true }`.
5. Run **Sync Official Schools (Full)** in Build Buds Admin Center → confirm cursor-paginated sync updates `officialSchools` and sets `status: "connected"`.
6. Complete full Jaystarbliss SSO sign-in flow → verify custom token exchange succeeds and `schoolAffiliationOnly: true` / `identity_verified` student receives `403` on `/api/posts/publish` while `active_private_hub` student succeeds.
7. Trigger signed Showcase forwarding and `showcase.status_updated` webhook → confirm `autoPublish: false` and status updates cleanly.
8. Inspect built client assets in Netlify deploy preview (`dist/assets/*.js`) → verify public `firebase-applet-config.json` works and zero private keys (`FB_ADMIN_SERVICE_ACCOUNT_JSON`, `CLOUDINARY_API_SECRET`, `RESEND_API_KEY`, `JBS_*` secrets) are present.
