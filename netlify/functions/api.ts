import cloudinarySignatureHandler from '../../api/cloudinary/signature.ts';
import cloudinaryDeleteHandler from '../../api/cloudinary/delete.ts';
import studentSubmitHandler from '../../api/student-access/submit.ts';
import studentApproveHandler from '../../api/student-access/approve.ts';
import studentRejectHandler from '../../api/student-access/reject.ts';
import studentNotifyHandler from '../../api/student-access/notify.ts';
import contributionsAwardHandler from '../../api/contributions/award.ts';
import linkPreviewHandler from '../../api/link-preview.ts';

interface NetlifyEvent {
  httpMethod: string;
  path: string;
  headers: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}

interface NetlifyResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

type ApiHandler = (
  req: {
    method?: string;
    headers: Record<string, string | string[] | undefined>;
    body?: unknown;
    query?: Record<string, string | undefined>;
  },
  res: {
    status: (code: number) => { json: (payload: unknown) => void };
    json: (payload: unknown) => void;
  }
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
};

function resolveApiRouteKey(eventPath: string): string {
  const normalized = (eventPath || '')
    .replace(/^\/\.netlify\/functions\/api\/?/, '')
    .replace(/^\/api\/?/, '')
    .replace(/\/+$/, '');
  return normalized;
}

export const handler = async (event: NetlifyEvent): Promise<NetlifyResponse> => {
  const routeKey = resolveApiRouteKey(event.path);
  const routeHandler = ROUTES[routeKey];

  if (!routeHandler) {
    return {
      statusCode: 404,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify({ error: `API route not found: /api/${routeKey}` }),
    };
  }

  let parsedBody: unknown = {};
  if (event.body) {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      parsedBody = rawBody;
    }
  }

  // Normalize headers to lowercase for consistent handler lookups (e.g. `authorization`)
  const normalizedHeaders: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(event.headers || {})) {
    normalizedHeaders[key.toLowerCase()] = value;
  }

  let statusCode = 200;
  let responseBody: unknown = { ok: true };

  const resAdapter = {
    status(code: number) {
      statusCode = code;
      return resAdapter;
    },
    json(payload: unknown) {
      responseBody = payload;
    },
  };

  try {
    await routeHandler(
      {
        method: event.httpMethod,
        headers: normalizedHeaders,
        body: parsedBody,
        query: event.queryStringParameters || {},
      },
      resAdapter
    );
  } catch (err) {
    statusCode = 500;
    responseBody = {
      error: err instanceof Error ? err.message : 'Internal server error',
    };
  }

  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify(responseBody),
  };
};
