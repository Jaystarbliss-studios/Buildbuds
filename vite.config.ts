import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import type { IncomingMessage, ServerResponse } from 'http';

import cloudinarySignatureHandler from './api/cloudinary/signature.ts';
import cloudinaryDeleteHandler from './api/cloudinary/delete.ts';
import studentSubmitHandler from './api/student-access/submit.ts';
import studentApproveHandler from './api/student-access/approve.ts';
import studentRejectHandler from './api/student-access/reject.ts';
import studentNotifyHandler from './api/student-access/notify.ts';
import contributionsAwardHandler from './api/contributions/award.ts';
import linkPreviewHandler from './api/link-preview.ts';
import ssoStartHandler from './api/sso/jaystarbliss/start.ts';
import ssoExchangeHandler from './api/sso/jaystarbliss/exchange.ts';
import ssoPortalHandoffHandler from './api/sso/jaystarbliss/portal-handoff.ts';
import entitlementStatusHandler from './api/entitlement/status.ts';
import postsPublishHandler from './api/posts/publish.ts';
import showcaseSubmitHandler from './api/showcase/submit.ts';
import schoolsSyncHandler from './api/schools/sync.ts';
import schoolsRequestReviewHandler from './api/schools/request-review.ts';
import adminForwardShowcaseHandler from './api/admin/forward-showcase.ts';
import adminSyncForwardStatusHandler from './api/admin/sync-forward-status.ts';
import adminEcosystemStatusHandler from './api/admin/ecosystem-status.ts';
import adminLinkStudentIdentityHandler from './api/admin/link-student-identity.ts';
import adminSearchJaystarblissStudentsHandler from './api/admin/search-jaystarbliss-students.ts';
import communityStatisticsHandler from './api/v1/integrations/jaystarbliss/community-statistics.ts';
import webhooksHandler from './api/v1/integrations/jaystarbliss/webhooks.ts';
import shareDestinationsHandler from './api/v1/integrations/jaystarbliss/share-destinations.ts';
import shareContentHandler from './api/v1/integrations/jaystarbliss/share-content.ts';
import healthHandler from './api/v1/integrations/jaystarbliss/health.ts';

type LocalApiRes = {
  status: (code: number) => LocalApiRes;
  json: (payload: unknown) => void;
  setHeader: (name: string, value: string) => void;
  end: (data?: string) => void;
};

type LocalApiHandler = (
  req: {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    body?: unknown;
    query?: Record<string, string | undefined>;
  },
  res: LocalApiRes
) => Promise<unknown> | unknown;

function localApiPlugin(): Plugin {
  const routes: Record<string, LocalApiHandler> = {
    '/api/cloudinary/signature': cloudinarySignatureHandler as LocalApiHandler,
    '/api/cloudinary/delete': cloudinaryDeleteHandler as LocalApiHandler,
    '/api/student-access/submit': studentSubmitHandler as LocalApiHandler,
    '/api/student-access/approve': studentApproveHandler as LocalApiHandler,
    '/api/student-access/reject': studentRejectHandler as LocalApiHandler,
    '/api/student-access/notify': studentNotifyHandler as LocalApiHandler,
    '/api/contributions/award': contributionsAwardHandler as LocalApiHandler,
    '/api/link-preview': linkPreviewHandler as LocalApiHandler,
    '/api/sso/jaystarbliss/start': ssoStartHandler as LocalApiHandler,
    '/api/sso/jaystarbliss/exchange': ssoExchangeHandler as LocalApiHandler,
    '/api/sso/jaystarbliss/portal-handoff': ssoPortalHandoffHandler as LocalApiHandler,
    '/api/entitlement/status': entitlementStatusHandler as LocalApiHandler,
    '/api/posts/publish': postsPublishHandler as LocalApiHandler,
    '/api/showcase/submit': showcaseSubmitHandler as LocalApiHandler,
    '/api/schools/sync': schoolsSyncHandler as LocalApiHandler,
    '/api/schools/request-review': schoolsRequestReviewHandler as LocalApiHandler,
    '/api/admin/forward-showcase': adminForwardShowcaseHandler as LocalApiHandler,
    '/api/admin/sync-forward-status': adminSyncForwardStatusHandler as LocalApiHandler,
    '/api/admin/ecosystem-status': adminEcosystemStatusHandler as LocalApiHandler,
    '/api/admin/link-student-identity': adminLinkStudentIdentityHandler as LocalApiHandler,
    '/api/admin/search-jaystarbliss-students':
      adminSearchJaystarblissStudentsHandler as LocalApiHandler,
    '/api/v1/integrations/jaystarbliss/community-statistics':
      communityStatisticsHandler as LocalApiHandler,
    '/api/v1/integrations/jaystarbliss/webhooks': webhooksHandler as LocalApiHandler,
    '/api/v1/integrations/jaystarbliss/share-destinations':
      shareDestinationsHandler as LocalApiHandler,
    '/api/v1/integrations/jaystarbliss/share-content': shareContentHandler as LocalApiHandler,
    '/api/v1/integrations/jaystarbliss/health': healthHandler as LocalApiHandler,
  };

  const rawBodyRoutes = new Set<string>([
    '/api/v1/integrations/jaystarbliss/webhooks',
    '/api/v1/integrations/jaystarbliss/share-destinations',
    '/api/v1/integrations/jaystarbliss/share-content',
  ]);

  return {
    name: 'buildbuds-local-api',
    configureServer(server) {
      server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next) => {
        const rawUrl = req.url || '';
        const [cleanUrl, queryString = ''] = rawUrl.split('?');
        const routeHandler = routes[cleanUrl];
        if (!routeHandler) {
          if (cleanUrl.startsWith('/api/')) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: `API route not found: ${cleanUrl}` }));
            return;
          }
          return next();
        }

        const queryParams: Record<string, string | undefined> = {};
        if (queryString) {
          const searchParams = new URLSearchParams(queryString);
          searchParams.forEach((value, key) => {
            queryParams[key] = value;
          });
        }

        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', async () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody: unknown = rawBodyRoutes.has(cleanUrl) ? rawBody : {};
          if (rawBody && !rawBodyRoutes.has(cleanUrl)) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              parsedBody = rawBody;
            }
          }

          let statusCode = 200;
          const apiRes: LocalApiRes = {
            status(code: number) {
              statusCode = code;
              return apiRes;
            },
            setHeader(name: string, value: string) {
              if (!res.headersSent) {
                res.setHeader(name, value);
              }
            },
            json(payload: unknown) {
              if (res.writableEnded) return;
              res.statusCode = statusCode;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(payload));
            },
            end(data?: string) {
              if (res.writableEnded) return;
              res.statusCode = statusCode;
              res.end(data || '');
            },
          };

          try {
            await routeHandler(
              {
                method: req.method,
                url: rawUrl,
                headers: req.headers as Record<string, string | string[] | undefined>,
                body: parsedBody,
                query: queryParams,
              },
              apiRes
            );
          } catch (err) {
            if (!res.writableEnded) {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(
                JSON.stringify({
                  error: err instanceof Error ? err.message : 'Internal API error',
                })
              );
            }
          }
        });
      });
    },
  };
}

function viteHmrSendGuardPlugin(): Plugin {
  return {
    name: 'buildbuds-vite-hmr-send-guard',
    apply: 'serve',
    transform(code, id) {
      if (process.env.DISABLE_HMR !== 'true') return;
      const cleanId = id.split('?')[0];
      if (
        !cleanId.endsWith('vite/dist/client/client.mjs') &&
        !cleanId.endsWith('vite/dist/client/bundledDevClient.mjs')
      ) {
        return;
      }
      if (!code.includes('ws.send(JSON.stringify(data))')) return;
      return code.replaceAll(
        'ws.send(JSON.stringify(data))',
        '(ws && ws.readyState === 1 && ws.send(JSON.stringify(data)))'
      );
    },
  };
}

export default defineConfig(() => {
  return {
    // Only expose VITE_ public client config variables to the browser bundle.
    // Server secrets (FB_ADMIN_SERVICE_ACCOUNT_JSON, CLOUDINARY_API_SECRET, RESEND_API_KEY, JBS_* secrets) remain strictly server-only.
    envPrefix: ['VITE_'],
    plugins: [
      viteHmrSendGuardPlugin(),
      localApiPlugin(),
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        includeManifestIcons: false,
        manifest: {
          id: '/',
          name: 'Build Buds Community',
          short_name: 'Build Buds',
          description:
            'Build Buds is where young creators share their projects, exchange ideas, solve problems and build amazing things together across schools.',
          theme_color: '#06060c',
          background_color: '#06060c',
          display: 'standalone',
          start_url: '/community',
          scope: '/',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          cleanupOutdatedCaches: true,
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          globIgnores: ['**/sw.js', '**/workbox-*.js', '**/assets/aistudio/**'],
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
          type: 'module',
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    build: {
      rolldownOptions: {
        output: {
          manualChunks(id: string) {
            if (id.includes('node_modules/@firebase/auth') || id.includes('node_modules/firebase/auth')) {
              return 'vendor-firebase-auth';
            }
            if (id.includes('node_modules/@firebase/firestore') || id.includes('node_modules/firebase/firestore')) {
              return 'vendor-firebase-firestore';
            }
            if (id.includes('node_modules/firebase') || id.includes('node_modules/@firebase')) {
              return 'vendor-firebase-core';
            }
            if (id.includes('node_modules/recharts') || id.includes('node_modules/d3-')) {
              return 'vendor-charts';
            }
            if (id.includes('node_modules/motion') || id.includes('node_modules/framer-motion')) {
              return 'vendor-motion';
            }
            if (id.includes('node_modules/lucide-react')) {
              return 'vendor-icons';
            }
            if (
              id.includes('node_modules/react/') ||
              id.includes('node_modules/react-dom/') ||
              id.includes('node_modules/scheduler/')
            ) {
              return 'vendor-react';
            }
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      // Prevent Vite 8 forwardConsole from attempting transport.send when HMR is disabled.
      forwardConsole: process.env.DISABLE_HMR === 'true' ? false : undefined,
    },
  };
});
