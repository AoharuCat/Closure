// The existing native resolver still grants all path authority. Encode each
// filesystem segment once, including literal percent and hash characters.
export function studioMediaUrl(projectPath: string, relative: string): string {
  const path = [
    projectPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
    relative.replace(/\\/g, '/').replace(/^\/+/, ''),
  ]
    .filter(Boolean)
    .join('/');
  return (
    'closure-file:///' +
    path
      .split('/')
      .map((segment, index) =>
        index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment),
      )
      .join('/')
  );
}
