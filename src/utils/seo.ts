export const BUILD_BUDS_CANONICAL_ORIGIN = 'https://buildbuds.jaystarblissstudios.com';
export const BUILD_BUDS_SOCIAL_CARD_URL = `${BUILD_BUDS_CANONICAL_ORIGIN}/og-buildbuds.png`;

export interface RouteSeoMetadata {
  title: string;
  description: string;
  canonicalUrl: string;
  robots: 'index, follow' | 'noindex, nofollow';
  isPrivate: boolean;
}

const PRIVATE_ROUTE_PREFIXES = ['/hub', '/admin', '/student-access', '/auth/', '/login'];

export function isPrivateNoIndexRoute(pathname: string): boolean {
  const clean = (pathname || '/').split('?')[0].split('#')[0].toLowerCase();
  if (clean === '/auth') return true;
  return PRIVATE_ROUTE_PREFIXES.some(
    (prefix) => clean === prefix || clean.startsWith(prefix) || (prefix.endsWith('/') && clean.startsWith(prefix))
  );
}

/**
 * Pure route-to-SEO metadata resolver (exported for deterministic unit testing).
 * - Public routes get canonical URLs on https://buildbuds.jaystarblissstudios.com and index, follow.
 * - Private/auth/admin/hub routes get noindex, nofollow.
 */
export function resolveRouteSeoMetadata(pathname: string): RouteSeoMetadata {
  const rawClean = (pathname || '/').split('?')[0].split('#')[0] || '/';
  const normalizedPath = rawClean.length > 1 ? rawClean.replace(/\/+$/, '') : '/';
  const lower = normalizedPath.toLowerCase();

  if (isPrivateNoIndexRoute(lower)) {
    let title = 'Private Area — Build Buds';
    let description =
      'Authenticated workspace for verified Jaystarbliss Studios students and Build Buds administrators.';
    if (lower.startsWith('/hub')) {
      title = 'Private Student Hub — Build Buds';
    } else if (lower.startsWith('/admin')) {
      title = 'Admin Operations — Build Buds';
    } else if (lower.startsWith('/student-access')) {
      title = 'Student Hub Access & Identity Verification — Build Buds';
    } else if (lower.startsWith('/auth') || lower.startsWith('/login')) {
      title = 'Sign In — Build Buds';
    }

    return {
      title,
      description,
      canonicalUrl: `${BUILD_BUDS_CANONICAL_ORIGIN}${normalizedPath}`,
      robots: 'noindex, nofollow',
      isPrivate: true,
    };
  }

  if (lower.startsWith('/community/posts/')) {
    return {
      title: 'Project Showcase — Build Buds Community',
      description:
        'Explore student-built games, websites, tutorials, and creative experiments shared on Build Buds, the young creator community by Jaystarbliss Studios.',
      canonicalUrl: `${BUILD_BUDS_CANONICAL_ORIGIN}${normalizedPath}`,
      robots: 'index, follow',
      isPrivate: false,
    };
  }

  if (lower === '/community' || lower.startsWith('/community/')) {
    return {
      title: 'Community Showcase & Challenges — Build Buds',
      description:
        'Discover games, websites, tutorials, and coding challenges built by young creators across schools on Build Buds by Jaystarbliss Studios.',
      canonicalUrl: `${BUILD_BUDS_CANONICAL_ORIGIN}${normalizedPath}`,
      robots: 'index, follow',
      isPrivate: false,
    };
  }

  return {
    title: 'Build Buds — Young Creator Community by Jaystarbliss Studios',
    description:
      'Build Buds is the official young creator community by Jaystarbliss Studios where students share games, websites, coding projects, and creative experiments across schools.',
    canonicalUrl: `${BUILD_BUDS_CANONICAL_ORIGIN}/`,
    robots: 'index, follow',
    isPrivate: false,
  };
}

function upsertMetaTag(attrName: 'name' | 'property', attrValue: string, content: string): void {
  if (typeof document === 'undefined') return;
  let el = document.head.querySelector(`meta[${attrName}="${attrValue}"]`) as HTMLMetaElement | null;
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attrName, attrValue);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function upsertCanonicalLink(href: string): void {
  if (typeof document === 'undefined') return;
  let el = document.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
  if (!el) {
    el = document.createElement('link');
    el.setAttribute('rel', 'canonical');
    document.head.appendChild(el);
  }
  el.setAttribute('href', href);
}

/**
 * Applies dynamic route-level title, description, canonical link, robots directive,
 * and Open Graph / Twitter metadata on client route transitions.
 */
export function applyRouteSeo(pathname: string): RouteSeoMetadata {
  const meta = resolveRouteSeoMetadata(pathname);
  if (typeof document !== 'undefined') {
    document.title = meta.title;
    upsertMetaTag('name', 'description', meta.description);
    upsertMetaTag('name', 'robots', meta.robots);
    upsertCanonicalLink(meta.canonicalUrl);
    upsertMetaTag('property', 'og:url', meta.canonicalUrl);
    upsertMetaTag('property', 'og:title', meta.title);
    upsertMetaTag('property', 'og:description', meta.description);
    upsertMetaTag('property', 'og:image', BUILD_BUDS_SOCIAL_CARD_URL);
    upsertMetaTag('name', 'twitter:title', meta.title);
    upsertMetaTag('name', 'twitter:description', meta.description);
    upsertMetaTag('name', 'twitter:image', BUILD_BUDS_SOCIAL_CARD_URL);
  }
  return meta;
}
