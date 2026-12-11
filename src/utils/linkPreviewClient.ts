import { auth } from '../firebase';
import { cleanExtractedUrl, normalizeLinkKey } from './moderation';

export interface LiveLinkPreviewMetadata {
  url: string;
  domain: string;
  title: string;
  description: string;
  image: string;
  siteName: string;
}

const clientCache = new Map<string, LiveLinkPreviewMetadata>();
const inFlightRequests = new Map<string, Promise<LiveLinkPreviewMetadata | null>>();

/**
 * Fetches real webpage metadata (`og:image`, `twitter:image`, `<title>`, `<meta description>`)
 * through our authenticated server endpoint `/api/link-preview`.
 * Cached per canonical URL so repeated checks are instant and zero-flicker.
 */
export async function fetchLiveLinkPreviewMetadata(
  rawUrl: string,
  options?: { forceRefresh?: boolean }
): Promise<LiveLinkPreviewMetadata | null> {
  const cleaned = cleanExtractedUrl(rawUrl || '');
  if (!cleaned || !/^https?:\/\//i.test(cleaned)) {
    return null;
  }

  const key = normalizeLinkKey(cleaned);
  if (!key) return null;

  if (!options?.forceRefresh && clientCache.has(key)) {
    return clientCache.get(key) || null;
  }

  const existingPromise = !options?.forceRefresh ? inFlightRequests.get(key) : undefined;
  if (existingPromise) {
    return existingPromise;
  }

  const requestPromise = (async (): Promise<LiveLinkPreviewMetadata | null> => {
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) return null;

      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/link-preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ url: cleaned }),
      });

      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as Partial<LiveLinkPreviewMetadata> | null;
      if (!data || !data.url) return null;

      const normalized: LiveLinkPreviewMetadata = {
        url: String(data.url || cleaned),
        domain: String(data.domain || ''),
        title: String(data.title || '').trim(),
        description: String(data.description || '').trim(),
        image: String(data.image || '').trim(),
        siteName: String(data.siteName || '').trim(),
      };

      clientCache.set(key, normalized);
      return normalized;
    } catch {
      return null;
    } finally {
      inFlightRequests.delete(key);
    }
  })();

  inFlightRequests.set(key, requestPromise);
  return requestPromise;
}
