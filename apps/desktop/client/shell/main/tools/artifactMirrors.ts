/**
 * Single-source mirror origin registries and URL expansion helpers for
 * VerifiedArtifactDownloader consumers (Hugging Face + GitHub Releases).
 *
 * Pure leaf module (zero internal shell imports).
 */

/** Ordered Hugging Face mirror origins: prioritizes domestic `hf-mirror.com` with automatic fallback to `huggingface.co`. */
export const HF_MIRROR_ORIGINS: readonly string[] = Object.freeze([
  'https://hf-mirror.com',
  'https://huggingface.co',
]);

/** Official Hugging Face + mirror + LFS/XetHub CDN domains trusted for SHA-256 verified artifact hops. */
export const HF_TRUSTED_DOWNLOAD_DOMAINS: readonly string[] = Object.freeze([
  'huggingface.co',
  'hf-mirror.com',
  'hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'xethub.hf.co',
]);

/** Ordered GitHub download prefixes: direct `github.com` first, followed by HTTPS proxy mirrors. */
export const GITHUB_MIRROR_PREFIXES: readonly string[] = Object.freeze([
  '',
  'https://ghfast.top/',
  'https://gh-proxy.com/',
  'https://mirror.ghproxy.com/',
]);

/** Trusted hostnames corresponding to `GITHUB_MIRROR_PREFIXES`. */
export const GITHUB_MIRROR_DOMAINS: readonly string[] = Object.freeze([
  'ghfast.top',
  'gh-proxy.com',
  'mirror.ghproxy.com',
]);

/** Official GitHub Release asset CDN redirect domains. */
export const GITHUB_RELEASE_REDIRECT_DOMAINS: readonly string[] = Object.freeze([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'githubusercontent.com',
]);

const HF_ORIGIN_HOSTS = new Set(['huggingface.co', 'hf-mirror.com', 'hf.co']);

function normalizeOrigin(rawOrigin: string): string {
  return rawOrigin.trim().replace(/\/+$/, '');
}

function isHfOriginUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
      .replace(/\.+$/, '');
    return HF_ORIGIN_HOSTS.has(host) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Expands a Hugging Face HTTPS URL (or repo-relative path like `org/repo/resolve/rev/file`)
 * across the ordered `origins` list (defaults to `HF_MIRROR_ORIGINS`), preserving order and deduplicating.
 * Non-HF HTTPS/HTTP URLs are returned as-is.
 */
export function expandHfMirrorUrls(
  urlOrRepoPath: string,
  origins: readonly string[] = HF_MIRROR_ORIGINS,
): string[] {
  const trimmed = urlOrRepoPath.trim();
  if (!trimmed) return [];
  const effectiveOrigins = origins.length > 0 ? origins : HF_MIRROR_ORIGINS;
  const out: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (candidate: string) => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  };

  if (/^https?:\/\//i.test(trimmed)) {
    const parsedHf = isHfOriginUrl(trimmed);
    if (!parsedHf) {
      pushUnique(trimmed);
      return out;
    }
    const suffix = `${parsedHf.pathname}${parsedHf.search}`;
    for (const rawOrigin of effectiveOrigins) {
      const origin = normalizeOrigin(rawOrigin);
      if (!origin) continue;
      pushUnique(`${origin}${suffix}`);
    }
    if (out.length === 0) pushUnique(trimmed);
    return out;
  }

  const normalizedPath = trimmed.replace(/^\/+/, '');
  for (const rawOrigin of effectiveOrigins) {
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) continue;
    pushUnique(`${origin}/${normalizedPath}`);
  }
  return out;
}

/**
 * Expands `https://github.com/...` URLs across `mirrorPrefixes` (defaults to `GITHUB_MIRROR_PREFIXES`),
 * preserving order and deduplicating. Non-GitHub URLs are preserved verbatim.
 */
export function expandGitHubMirrorUrls(
  baseUrls: readonly string[],
  mirrorPrefixes: readonly string[] = GITHUB_MIRROR_PREFIXES,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const effectivePrefixes = mirrorPrefixes.length > 0 ? mirrorPrefixes : GITHUB_MIRROR_PREFIXES;
  for (const url of baseUrls) {
    if (url.startsWith('https://github.com/')) {
      for (const prefix of effectivePrefixes) {
        const candidate = prefix ? `${prefix}${url}` : url;
        if (!seen.has(candidate)) {
          seen.add(candidate);
          out.push(candidate);
        }
      }
    } else if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

export interface ExpandMirrorUrlsOptions {
  readonly hfOrigins?: readonly string[];
  readonly githubMirrorPrefixes?: readonly string[];
}

/**
 * Unified mirror expansion for mixed Hugging Face and GitHub Release URL lists.
 * Preserves input order and deduplicates all emitted candidates.
 */
export function expandMirrorUrls(
  baseUrls: readonly string[],
  options: ExpandMirrorUrlsOptions = {},
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushAll = (items: readonly string[]) => {
    for (const item of items) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  };

  for (const url of baseUrls) {
    if (url.startsWith('https://github.com/')) {
      pushAll(expandGitHubMirrorUrls([url], options.githubMirrorPrefixes));
    } else if (isHfOriginUrl(url)) {
      pushAll(expandHfMirrorUrls(url, options.hfOrigins));
    } else {
      pushAll([url]);
    }
  }
  return out;
}

/** Extracts unique lowercase hostnames from HTTPS URLs or mirror prefixes. */
export function extractHttpsHosts(urlsOrPrefixes: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const raw of urlsOrPrefixes) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && parsed.hostname) {
        hosts.add(
          parsed.hostname
            .replace(/^\[|\]$/g, '')
            .toLowerCase()
            .replace(/\.+$/, ''),
        );
      }
    } catch {
      /* ignore empty or malformed prefix */
    }
  }
  return [...hosts];
}
