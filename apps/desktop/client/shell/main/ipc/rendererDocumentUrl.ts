export function normalizeWinFileUrl(url: URL): URL {
  if (
    process.platform === 'win32' &&
    url.protocol === 'file:' &&
    /^\/[a-z]:\//i.test(url.pathname)
  ) {
    url.pathname = `/${url.pathname[1]!.toUpperCase()}${url.pathname.slice(2)}`;
  }
  return url;
}

export function canonicalDocumentUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = normalizeWinFileUrl(new URL(raw));
  url.hash = '';
  return url.href;
}
