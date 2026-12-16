import cloudinarySignatureHandler from '../../api/cloudinary/signature.ts';
import cloudinaryDeleteHandler from '../../api/cloudinary/delete.ts';
import studentSubmitHandler from '../../api/student-access/submit.ts';
import studentApproveHandler from '../../api/student-access/approve.ts';
import studentRejectHandler from '../../api/student-access/reject.ts';
import studentNotifyHandler from '../../api/student-access/notify.ts';
import contributionsAwardHandler from '../../api/contributions/award.ts';
import linkPreviewHandler from '../../api/link-preview.ts';
import ssoStartHandler from '../../api/sso/jaystarbliss/start.ts';
import ssoExchangeHandler from '../../api/sso/jaystarbliss/exchange.ts';
import ssoPortalHandoffHandler from '../../api/sso/jaystarbliss/portal-handoff.ts';
import entitlementStatusHandler from '../../api/entitlement/status.ts';
import postsPublishHandler from '../../api/posts/publish.ts';
import showcaseSubmitHandler from '../../api/showcase/submit.ts';
import schoolsSyncHandler from '../../api/schools/sync.ts';
import schoolsRequestReviewHandler from '../../api/schools/request-review.ts';
import adminForwardShowcaseHandler from '../../api/admin/forward-showcase.ts';
import adminSyncForwardStatusHandler from '../../api/admin/sync-forward-status.ts';
import adminEcosystemStatusHandler from '../../api/admin/ecosystem-status.ts';
import adminLinkStudentIdentityHandler from '../../api/admin/link-student-identity.ts';
import adminSearchJaystarblissStudentsHandler from '../../api/admin/search-jaystarbliss-students.ts';
import communityStatisticsHandler from '../../api/v1/integrations/jaystarbliss/community-statistics.ts';
import webhooksHandler from '../../api/v1/integrations/jaystarbliss/webhooks.ts';
import healthHandler from '../../api/v1/integrations/jaystarbliss/health.ts';
import shareDestinationsHandler from '../../api/v1/integrations/jaystarbliss/share-destinations.ts';
import shareContentHandler from '../../api/v1/integrations/jaystarbliss/share-content.ts';

type ApiResponseLike = {
  status: (code: number) => ApiResponseLike;
  json: (payload: unknown) => void;
  setHeader: (name: string, value: string) => void;
  end: (data?: string) => void;
};

type ApiHandler = (
  req: {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    body?: unknown;
    query?: Record<string, string | undefined>;
  },
  res: ApiResponseLike
) => Promise<unknown> | unknown;

const ROUTES: Record<string, ApiHandler> = {
  'cloudinary/signature': cloudinarySignatureHandler as ApiHandler,
  'cloudinary/delete': cloudinaryDeleteHandler as ApiHandler,
  'student-access/submit': studentSubmitHandler as ApiHandler,
  'student-access/approve': studentApproveHandler as ApiHandler,
  'student-access/reject': studentRejectHandler as ApiHandler,
  'student-access/notify': studentNotifyHandler as ApiHandler,
  'contributions/award': contributionsAwardHandler as ApiHandler,
  'link-preview': linkPreviewHandler as ApiHandler,
  'sso/jaystarbliss/start': ssoStartHandler as ApiHandler,
  'sso/jaystarbliss/exchange': ssoExchangeHandler as ApiHandler,
  'sso/jaystarbliss/portal-handoff': ssoPortalHandoffHandler as ApiHandler,
  'entitlement/status': entitlementStatusHandler as ApiHandler,
  'posts/publish': postsPublishHandler as ApiHandler,
  'showcase/submit': showcaseSubmitHandler as ApiHandler,
  'schools/sync': schoolsSyncHandler as ApiHandler,
  'schools/request-review': schoolsRequestReviewHandler as ApiHandler,
  'admin/forward-showcase': adminForwardShowcaseHandler as ApiHandler,
  'admin/sync-forward-status': adminSyncForwardStatusHandler as ApiHandler,
  'admin/ecosystem-status': adminEcosystemStatusHandler as ApiHandler,
  'admin/link-student-identity': adminLinkStudentIdentityHandler as ApiHandler,
  'admin/search-jaystarbliss-students': adminSearchJaystarblissStudentsHandler as ApiHandler,
  'v1/integrations/jaystarbliss/community-statistics': communityStatisticsHandler as ApiHandler,
  'v1/integrations/jaystarbliss/webhooks': webhooksHandler as ApiHandler,
  'v1/integrations/jaystarbliss/health': healthHandler as ApiHandler,
  'v1/integrations/jaystarbliss/share-destinations': shareDestinationsHandler as ApiHandler,
  'v1/integrations/jaystarbliss/share-content': shareContentHandler as ApiHandler,
};

const RAW_BODY_ROUTES = new Set<string>([
  'v1/integrations/jaystarbliss/webhooks',
  'v1/integrations/jaystarbliss/share-content',
  'v1/integrations/jaystarbliss/share-destinations',
]);

function resolveApiRouteKey(eventPath: string): string {
  const normalized = (eventPath || '')
    .replace(/^\/\.netlify\/functions\/api\/?/, '')
    .replace(/^\/api\/?/, '')
    .replace(/\/+$/, '');
  return normalized;
}

// Netlify Functions v2 (Web Request -> Response) removes the legacy 4KB AWS Lambda env var limit.
export default async function apiFunction(req: Request): Promise<Response> {
  const parsedUrl = new URL(req.url);
  const routeKey = resolveApiRouteKey(parsedUrl.pathname);
  const routeHandler = ROUTES[routeKey];

  if (!routeHandler) {
    return new Response(
      JSON.stringify({ error: `API route not found: /api/${routeKey}` }),
      {
        status: 404,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      }
    );
  }

  const method = (req.method || 'GET').toUpperCase();
  let parsedBody: unknown = RAW_BODY_ROUTES.has(routeKey) ? '' : {};
  if (method !== 'GET' && method !== 'HEAD') {
    const rawBody = await req.text();
    if (rawBody) {
      if (RAW_BODY_ROUTES.has(routeKey)) {
        parsedBody = rawBody;
      } else {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
    }
  }

  // Normalize headers to lowercase for consistent handler lookups (e.g. `authorization`, `x-jbs-*`)
  const normalizedHeaders: Record<string, string | undefined> = {};
  req.headers.forEach((value, key) => {
    normalizedHeaders[key.toLowerCase()] = value;
  });

  const queryParams: Record<string, string | undefined> = {};
  parsedUrl.searchParams.forEach((value, key) => {
    queryParams[key] = value;
  });

  let statusCode = 200;
  let responseBodyStr = '';
  let hasEnded = false;
  const responseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  const resAdapter: ApiResponseLike = {
    status(code: number) {
      statusCode = code;
      return resAdapter;
    },
    setHeader(name: string, value: string) {
      responseHeaders[name] = value;
    },
    json(payload: unknown) {
      responseBodyStr = JSON.stringify(payload);
      hasEnded = true;
    },
    end(data?: string) {
      if (data !== undefined) {
        responseBodyStr = data;
      }
      hasEnded = true;
    },
  };

  try {
    await routeHandler(
      {
        method,
        url: `${parsedUrl.pathname}${parsedUrl.search}`,
        headers: normalizedHeaders,
        body: parsedBody,
        query: queryParams,
      },
      resAdapter
    );
  } catch {
    statusCode = 500;
    responseBodyStr = JSON.stringify({
      error: 'Internal server error',
    });
  }

  if (!hasEnded && !responseBodyStr) {
    responseBodyStr = JSON.stringify({ ok: true });
  }

  return new Response(responseBodyStr, {
    status: statusCode,
    headers: responseHeaders,
  });
}
