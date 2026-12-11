# Build Buds — Netlify Deployment & Jaystarbliss Ecosystem Integration Guide (v1.1)

**Production Domain:** `https://buildbuds.jaystarblissstudios.com`  
**Central Ecosystem Authority:** `https://jaystarblissstudios.com`  
**Canonical Protocol Contract:** `docs/BUILD-BUDS-ECOSYSTEM-INTEGRATION.md`  
**Hosting Platform:** Netlify (migrated from legacy Vercel hosting; all production traffic, SPA rewrites, and serverless API routes run on Netlify).

---

## 1. Architecture Summary

- **Independent Firebase Project:** Build Buds runs on its own Firebase project and Firestore database (`firebase-applet-config.json` / `FIREBASE_*`). Never share Jaystarbliss Studios' Firebase project or service account with Build Buds.
- **Versioned HMAC-SHA256 API (`v1.1`):** All server-to-server requests between Build Buds (`X-JBS-Service-Id: build-buds`) and Jaystarbliss Studios (`X-JBS-Service-Id: jaystarbliss-studios`) use canonical 7-line service-request signing and dedicated 6-line webhook signing with `X-JBS-Signature: v1=<hex>`, `±300s` timestamp windows, secret rotation support, and persistent Firestore cross-instance replay protection (`integrationReplayNonces`).
- **Netlify Serverless Function Bridge:** `netlify.toml` routes `/api/*` with `status = 200` to `/.netlify/functions/api` (`netlify/functions/api.ts`), preserving the exact raw request body string for webhook HMAC signature verification before any JSON parsing.
- **Shared Cloudinary Governance:** Media is uploaded directly from the browser to Cloudinary using server-signed parameters from `POST /api/cloudinary/signature` (never stored on Netlify).

---

## 2. Netlify Site & Custom Domain Configuration (Manual External Step)

1. Connect the Build Buds repository (`https://github.com/Jaystarbliss-studios/Buildbuds`) in the existing Jaystarbliss Studios Netlify account.
2. Confirm build settings match `netlify.toml`:
   - **Build command:** `npm run build`
   - **Publish directory:** `dist`
   - **Functions directory:** `netlify/functions` (`node_bundler = "esbuild"`)
3. Attach custom domain `buildbuds.jaystarblissstudios.com` and provision HTTPS via Netlify DNS / Let's Encrypt.
4. Confirm security headers in `netlify.toml` (`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`) and PWA assets (`manifest.webmanifest`, `sw.js` with `no-cache`).
5. **Firebase Authorized Domains:** In the Build Buds Firebase Console → Authentication → Settings → Authorized domains, add:
   - `buildbuds.jaystarblissstudios.com`
   - Your Netlify preview domain(s) if testing deploy previews.

---

## 3. Required Netlify Environment Variables (Server-Only vs Client)

> **CRITICAL:** Never prefix private secrets with `VITE_` or `FIREBASE_`. `vite.config.ts` exposes `envPrefix: ['VITE_', 'FIREBASE_']` to the browser bundle.

### App & CORS Origins (Server-Only)
| Variable | Value |
|---|---|
| `BUILDBUDS_APP_URL` | `https://buildbuds.jaystarblissstudios.com` |
| `BUILDBUDS_ALLOWED_ORIGINS` | `https://buildbuds.jaystarblissstudios.com` |
| `APP_URL` | `https://buildbuds.jaystarblissstudios.com` |

### Build Buds Firebase Project (Independent)
| Variable | Scope | Notes |
|---|---|---|
| `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_APP_ID`, `FIREBASE_DATABASE_ID` | Public Client | Must belong strictly to the Build Buds Firebase project |
| `FB_ADMIN_SERVICE_ACCOUNT_JSON` | **Server-Only** | Build Buds Firebase Admin SDK JSON (required for SSO custom token minting, Private Hub publishing gate, webhook persistence, and replay nonces) |

### Jaystarbliss Studios Ecosystem API v1.1 (Server-Only)
| Variable | Example / Value | Notes |
|---|---|---|
| `JBS_INTEGRATION_API_BASE_URL` | `https://jaystarblissstudios.com` | Must be HTTPS in production |
| `JBS_INTEGRATION_SERVICE_ID` | `build-buds` | Sent in `X-JBS-Service-Id` |
| `JBS_OUTBOUND_KEY_ID` | `bb-v1` | Sent by Build Buds in outbound `X-JBS-Key-Id` (falls back to `JBS_INTEGRATION_KEY_ID`) |
| `JBS_INBOUND_KEY_ID` | `jbs-v1` | Expected `X-JBS-Key-Id` on inbound Jaystarbliss requests/webhooks |
| `JBS_INTEGRATION_HMAC_SECRET` | *(32+ byte random hex)* | Shared with Jaystarbliss Studios |
| `JBS_INTEGRATION_HMAC_SECRET_PREVIOUS` | *(optional)* | Zero-downtime rotation secret |
| `JBS_SSO_AUTHORIZE_URL` | `https://jaystarblissstudios.com/sso/build-buds` | Jaystarbliss SSO portal handoff page |
| `JBS_SSO_STATE_SECRET` | *(32+ byte random hex)* | Dedicated Build Buds SSO state HMAC secret |

### Shared Cloudinary Signed Media (Server-Only Secrets)
| Variable | Scope | Value |
|---|---|---|
| `VITE_CLOUDINARY_CLOUD_NAME` | Public Client | Shared Jaystarbliss Cloudinary cloud name |
| `CLOUDINARY_CLOUD_NAME` | Server-Only | Same cloud name |
| `CLOUDINARY_API_KEY` | Server-Only | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | **Server-Only** | Never expose in client bundle |
| `CLOUDINARY_PROJECT_FOLDER` | Server-Only | `build-buds/student-projects` |
| `CLOUDINARY_PROFILE_FOLDER` | Server-Only | `build-buds/profile-media` |
| `CLOUDINARY_PROJECT_UPLOAD_PRESET` | Server-Only | `bb-student-projects-signed` (Signed preset in Cloudinary Console) |
| `CLOUDINARY_PROFILE_UPLOAD_PRESET` | Server-Only | `bb-profile-media-signed` (Signed preset in Cloudinary Console) |

### Transactional Email (Server-Only)
- `RESEND_API_KEY`
- `BUILDBUDS_FROM_EMAIL` (`Build Buds <notifications@jaystarbliss.com>`)

---

## 4. Endpoints Exposed by Build Buds on Netlify

| Endpoint | Method | Auth | Purpose |
|---|---|---|---|
| `/api/v1/integrations/jaystarbliss/health` | `GET` | Public metadata | Honest integration readiness (`connected`, `configured_unverified`, or `awaiting_external_configuration`) |
| `/api/v1/integrations/jaystarbliss/webhooks` | `POST` | Canonical V1.1 HMAC (`X-JBS-Service-Id: jaystarbliss-studios`) | School sync, student entitlement/logout, and showcase review status webhooks |
| `/api/v1/integrations/jaystarbliss/community-statistics` | `GET` | Canonical V1.1 HMAC (`X-JBS-Service-Id: jaystarbliss-studios`) | Aggregate, zero-PII community engagement metrics |
| `/api/sso/jaystarbliss/start` | `POST` | Public (rate-limited) | Creates signed full-length `state` + `nonce` and returns Jaystarbliss SSO URL |
| `/api/sso/jaystarbliss/exchange` | `POST` | Signed `state` + `nonce` | Exchanges single-use 60s code with Jaystarbliss and mints Build Buds Custom Token |
| `/api/entitlement/status` | `GET` | Firebase ID Token | Live Jaystarbliss Private Hub eligibility check |
| `/api/posts/publish` | `POST` | Firebase ID Token + Live Private Hub Gate | Server-authoritative student project publishing |
| `/api/showcase/submit` | `POST` | Firebase ID Token + Live Private Hub Gate | Private Hub showcase submission |
| `/api/cloudinary/signature` | `POST` | Firebase ID Token (+ Live Private Hub Gate for project media) | Signed Cloudinary parameters (`image` 5 MB / `video` 25 MB for `student_project`, `image` 2 MB for `profile_media`) |
| `/api/schools/sync` | `POST` | Build Buds Admin Token | Cursor-paginated official school sync from Jaystarbliss |
| `/api/admin/forward-showcase` | `POST` | Build Buds Admin Token | Idempotent, consent-verified Showcase forwarding (`autoPublish: false`) |
| `/api/admin/sync-forward-status` | `POST` | Build Buds Admin Token | Pulls authoritative editorial statuses from Jaystarbliss |
| `/api/admin/ecosystem-status` | `GET` | Build Buds Admin Token | Admin Center integration health, schools, forwards, and diagnostics |

---

## 5. Local Verification Commands

```bash
npm run lint
npm run test:ecosystem
npm run test:rules
npm test
npm run build
```

---

## 6. Post-Deployment Smoke Checks (After External Env Vars Are Configured)

1. `GET https://buildbuds.jaystarblissstudios.com/api/v1/integrations/jaystarbliss/health` → confirm `apiVersion: "v1"`, `contractVersion: "v1.1"`, `serviceId: "build-buds"`.
2. Send an unsigned `POST` to `/api/v1/integrations/jaystarbliss/webhooks` → confirm `401`.
3. Send an unsigned `GET` to `/api/v1/integrations/jaystarbliss/community-statistics` → confirm `401`.
4. Trigger **Sync Official Schools (Full)** in Build Buds Admin Center → confirm cursor-paginated schools sync and Admin Center transitions from `Configured — Unverified` to `Connected (Verified)`.
5. Verify a student with `schoolAffiliationOnly: true` or `identity_verified` is blocked from publishing (`403`), while an `active_private_hub` student succeeds.
6. Verify a forwarded showcase item requires verified publicity consent, reuses existing Cloudinary `publicId`, sets `autoPublish: false`, and updates status via `showcase.status_updated` webhook.
