import path from 'node:path';

export function wrapFsWithDeniedRead(
  actual: typeof import('node:fs'),
  getDeniedFile: () => string,
): typeof import('node:fs') {
  const isDenied = (target: string): boolean => {
    const denied = getDeniedFile();
    if (!denied) return false;
    if (target === denied) return true;
    try {
      return (
        actual.realpathSync.native(target).toLowerCase() ===
        actual.realpathSync.native(denied).toLowerCase()
      );
    } catch {
      return path.resolve(target).toLowerCase() === path.resolve(denied).toLowerCase();
    }
  };
  const eacces = () => Object.assign(new Error('owned fixture EACCES'), { code: 'EACCES' });
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      if (isDenied(String(args[0]))) throw eacces();
      return actual.openSync(...args);
    }) as typeof actual.openSync,
    promises: {
      ...actual.promises,
      open: (async (...args: Parameters<typeof actual.promises.open>) => {
        if (isDenied(String(args[0]))) throw eacces();
        return actual.promises.open(...args);
      }) as typeof actual.promises.open,
    },
  };
}
