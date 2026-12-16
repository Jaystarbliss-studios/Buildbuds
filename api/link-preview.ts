import dns from 'node:dns/promises';
import net from 'node:net';
import { verifyFirebaseIdTokenFromHeader } from './_lib/firebaseAuthVerifier.ts';
import { checkRateLimit } from './_lib/ecosystemSecurity.ts';

export interface LinkPreviewApiRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  query?: Record<string, string | undefined>;
}

export interface LinkPreviewApiResponse {
  status: (code: number) => LinkPreviewApiResponse;
  json: (payload: unknown) => void;
}

export type LinkPreviewImageSource = 'og' | 'twitter' | 'verified_preview' | 'none';

export interface LinkPreviewResult {
  url: string;
  domain: string;
  title: string;
  description: string;
  image: string;
  imageSource: LinkPreviewImageSource;
  siteName: string;
}

const PREVIEW_CACHE_MAX = 250;
const PREVIEW_CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
const MAX_HTML_BYTES = 180_000;
const MAX_RESPONSE_CONTENT_LENGTH = 2_000_000;
const MAX_REDIRECTS = 3;

const previewCache = new Map<string, { expiresAt: number; data: LinkPreviewResult }>();

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = (ip || '').trim().toLowerCase();
  if (!clean) return true;

  if (net.isIPv4(clean)) {
    return isPrivateIpv4(clean);
  }
  if (net.isIPv6(clean)) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // unique local
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true; // link-local
    }
    if (clean.startsWith('::ffff:')) {
      const mapped = clean.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) {
        return isPrivateIpv4(mapped);
      }
      return true;
    }
    return false;
  }
  return true;
}

export function validatePublicFetchUrlSyntax(rawUrl: string): {
  valid: boolean;
  parsed?: URL;
  error?: string;
} {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2000) {
    return { valid: false, error: 'A valid http:// or https:// URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only http:// and https:// URLs are supported.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URLs with embedded credentials are not allowed.' };
  }

  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return { valid: false, error: 'Custom network ports are not allowed for link previews.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return { valid: false, error: 'Private or local network addresses are not allowed.' };
  }

  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    return { valid: false, error: 'Private IP addresses are not allowed.' };
  }

  return { valid: true, parsed };
}

async function assertHostResolvesToPublicIps(hostname: string): Promise<void> {
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Blocked private IP target.');
    }
    return;
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Could not resolve target hostname.');
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Blocked private or internal network address.');
    }
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMetaTags(html: string): Record<string, string> {
  const metaMap: Record<string, string> = {};
  const metaTagRegex = /<meta\b[^>]*>/gi;
  const attrRegex = /([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

  let match: RegExpExecArray | null;
  while ((match = metaTagRegex.exec(html)) !== null) {
    const tag = match[0];
    const attrs: Record<string, string> = {};
    let attrMatch: RegExpExecArray | null;
    attrRegex.lastIndex = 0;
    while ((attrMatch = attrRegex.exec(tag)) !== null) {
      const key = attrMatch[1].toLowerCase();
      const val = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      attrs[key] = val;
    }

    const nameKey = (attrs.property || attrs.name || attrs.itemprop || '').trim().toLowerCase();
    const content = (attrs.content || '').trim();
    if (nameKey && content && !metaMap[nameKey]) {
      metaMap[nameKey] = decodeHtmlEntities(content);
    }
  }

  return metaMap;
}

function extractTitleFromHtml(html: string): string {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!titleMatch) return '';
  return decodeHtmlEntities(titleMatch[1]).slice(0, 160);
}

function extractYouTubeVideoId(parsed: URL): string | null {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const id = parsed.pathname.split('/').filter(Boolean)[0] || '';
    return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
  }
  if (host === 'youtube.com' || host === 'm.youtube.com') {
    const v = parsed.searchParams.get('v') || '';
    if (/^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
    const parts = parsed.pathname.split('/').filter(Boolean);
    if ((parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') && parts[1]) {
      return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export function extractPreviewMetadataFromHtml(
  html: string,
  pageUrl: string
): LinkPreviewResult {
  const parsedPage = new URL(pageUrl);
  const meta = parseMetaTags(html);

  const rawTitle = meta['og:title'] || meta['twitter:title'] || extractTitleFromHtml(html) || '';
  const rawDesc =
    meta['og:description'] || meta['twitter:description'] || meta.description || '';
  const rawSiteName =
    meta['og:site_name'] || parsedPage.hostname.replace(/^www\./i, '');

  const rawImageList: Array<{ url: string; source: LinkPreviewImageSource }> = [
    { url: meta['og:image:secure_url'] || '', source: 'og' },
    { url: meta['og:image:url'] || '', source: 'og' },
    { url: meta['og:image'] || '', source: 'og' },
    { url: meta['twitter:image:src'] || '', source: 'twitter' },
    { url: meta['twitter:image'] || '', source: 'twitter' },
    { url: meta.image || '', source: 'verified_preview' },
  ];
  const rawImageCandidates = rawImageList.filter((entry) => Boolean(entry.url));

  let resolvedImage = '';
  let resolvedImageSource: LinkPreviewImageSource = 'none';
  for (const candidate of rawImageCandidates) {
    try {
      const absUrl = new URL(candidate.url, parsedPage.toString());
      const check = validatePublicFetchUrlSyntax(absUrl.toString());
      if (check.valid && check.parsed && check.parsed.protocol === 'https:') {
        resolvedImage = check.parsed.toString().slice(0, 2000);
        resolvedImageSource = candidate.source;
        break;
      }
    } catch {
      // Ignore malformed candidate image URLs
    }
  }

  if (!resolvedImage) {
    const ytId = extractYouTubeVideoId(parsedPage);
    if (ytId) {
      resolvedImage = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
      resolvedImageSource = 'verified_preview';
    }
  }

  return {
    url: parsedPage.toString().slice(0, 2000),
    domain: parsedPage.hostname.replace(/^www\./i, '').slice(0, 120),
    title: rawTitle.slice(0, 160),
    description: rawDesc.slice(0, 500),
    image: resolvedImage,
    imageSource: resolvedImageSource,
    siteName: rawSiteName.slice(0, 80),
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let received = 0;
  let result = '';

  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      received += value.byteLength;
      result += decoder.decode(value, { stream: true });
      if (result.includes('</head>')) {
        break;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  return result + decoder.decode();
}

async function fetchSafeLinkPreview(rawUrl: string): Promise<LinkPreviewResult> {
  const initialCheck = validatePublicFetchUrlSyntax(rawUrl);
  if (!initialCheck.valid || !initialCheck.parsed) {
    throw new Error(initialCheck.error || 'Invalid URL.');
  }

  const cacheKey = initialCheck.parsed.toString();
  const cached = previewCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  let currentUrl = initialCheck.parsed;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    let response: Response | null = null;

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
      await assertHostResolvesToPublicIps(currentUrl.hostname);

      const res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; BuildBudsLinkPreview/1.1; +https://buildbuds.jaystarblissstudios.com)',
          Accept: 'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location || redirectCount === MAX_REDIRECTS) {
          response = res;
          break;
        }
        const nextResolved = new URL(location, currentUrl.toString());
        const nextCheck = validatePublicFetchUrlSyntax(nextResolved.toString());
        if (!nextCheck.valid || !nextCheck.parsed) {
          throw new Error('Blocked unsafe redirect target.');
        }
        // Re-verify DNS/IP safety on every redirect hop
        await assertHostResolvesToPublicIps(nextCheck.parsed.hostname);
        currentUrl = nextCheck.parsed;
        continue;
      }

      response = res;
      break;
    }

    if (!response) {
      throw new Error('Could not reach target URL.');
    }

    // Reject unexpectedly oversized responses upfront before reading body
    const contentLengthHeader = response.headers.get('content-length');
    const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : 0;
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_CONTENT_LENGTH) {
      throw new Error('Remote page response exceeds safe preview size limit.');
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    let result: LinkPreviewResult;

    if (contentType.startsWith('image/')) {
      const isHttpsImage = currentUrl.protocol === 'https:';
      result = {
        url: currentUrl.toString().slice(0, 2000),
        domain: currentUrl.hostname.replace(/^www\./i, '').slice(0, 120),
        title: '',
        description: '',
        image: isHttpsImage ? currentUrl.toString().slice(0, 2000) : '',
        imageSource: isHttpsImage ? 'verified_preview' : 'none',
        siteName: currentUrl.hostname.replace(/^www\./i, '').slice(0, 80),
      };
    } else if (
      response.ok &&
      (contentType.includes('text/html') ||
        contentType.includes('application/xhtml+xml') ||
        contentType === '')
    ) {
      const html = await readBoundedText(response, MAX_HTML_BYTES);
      result = extractPreviewMetadataFromHtml(html, currentUrl.toString());
    } else {
      const ytId = extractYouTubeVideoId(currentUrl);
      result = {
        url: currentUrl.toString().slice(0, 2000),
        domain: currentUrl.hostname.replace(/^www\./i, '').slice(0, 120),
        title: '',
        description: '',
        image: ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : '',
        imageSource: ytId ? 'verified_preview' : 'none',
        siteName: currentUrl.hostname.replace(/^www\./i, '').slice(0, 80),
      };
    }

    if (previewCache.size >= PREVIEW_CACHE_MAX) {
      const oldestKey = previewCache.keys().next().value;
      if (oldestKey) previewCache.delete(oldestKey);
    }
    previewCache.set(cacheKey, {
      expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS,
      data: result,
    });
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(
  req: LinkPreviewApiRequest,
  res: LinkPreviewApiResponse
) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed. Use GET or POST.' });
  }

  let callerUid = 'anonymous';
  try {
    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    const verified = await verifyFirebaseIdTokenFromHeader(authHeader);
    callerUid = verified.uid;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unauthorized request.';
    return res.status(401).json({ error: message });
  }

  const rl = checkRateLimit(`link_preview:${callerUid}`, 80, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many link preview requests. Please wait a moment.' });
  }

  let candidateUrl = '';
  if (req.method === 'GET') {
    candidateUrl = String(req.query?.url || '').trim();
  } else {
    let bodyObj: { url?: string } = {};
    try {
      bodyObj = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}) as {
        url?: string;
      };
    } catch {
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    candidateUrl = String(bodyObj.url || '').trim();
  }

  const syntaxCheck = validatePublicFetchUrlSyntax(candidateUrl);
  if (!syntaxCheck.valid) {
    return res.status(400).json({ error: syntaxCheck.error || 'Invalid URL.' });
  }

  try {
    const metadata = await fetchSafeLinkPreview(candidateUrl);
    return res.status(200).json(metadata);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Could not fetch link preview.';
    if (msg.toLowerCase().includes('blocked') || msg.toLowerCase().includes('private')) {
      return res.status(400).json({ error: msg });
    }
    // Gracefully return minimal metadata without crashing client UX when an external site blocks bots
    const parsed = syntaxCheck.parsed!;
    const ytId = extractYouTubeVideoId(parsed);
    return res.status(200).json({
      url: parsed.toString().slice(0, 2000),
      domain: parsed.hostname.replace(/^www\./i, '').slice(0, 120),
      title: '',
      description: '',
      image: ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : '',
      imageSource: ytId ? 'verified_preview' : 'none',
      siteName: parsed.hostname.replace(/^www\./i, '').slice(0, 80),
    });
  }
}
