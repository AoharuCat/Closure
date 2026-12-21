import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listStorageKeysWithPrefix,
  readTypedJsonStorage,
  readTypedStorage,
  removeTypedStorage,
  STORAGE_KEYS,
  STORAGE_PREFIX,
  storage,
  storageGet,
  storageGetString,
  storageRemove,
  storageSet,
  writeTypedJsonStorage,
  writeTypedStorage,
} from '../src/shared/store/storage';
import {
  canonicalProjectKey,
  canonicalProjectPath,
  isCaseInsensitivePathPlatform,
  isSameCanonicalProjectPath,
  normalizeRelativePathForCompare,
  stripPathPrefix,
} from '../src/shared/store/canonicalProjectPath';

describe('W4A Typed Storage Registry & orison_ retirement', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('completely ignores legacy orison_ keys and uses closure_ prefix for storage.*', () => {
    localStorage.setItem('orison_agentInputHeight', '320');
    localStorage.setItem('orison_projectTreeOpen', 'true');

    expect(storage.getRaw('agentInputHeight')).toBeNull();
    expect(storage.get('agentInputHeight', 120)).toBe(120);
    expect(storage.getString('projectTreeOpen', 'false')).toBe('false');
    expect(localStorage.getItem('closure_agentInputHeight')).toBeNull();

    storageSet('agentInputHeight', 280);
    expect(localStorage.getItem(`${STORAGE_PREFIX}agentInputHeight`)).toBe('280');
    expect(storageGet('agentInputHeight', 0)).toBe(280);
    expect(storageGetString('agentInputHeight', '')).toBe('280');

    storageRemove('agentInputHeight');
    expect(storage.getRaw('agentInputHeight')).toBeNull();
  });

  it('supports typed direct-key read/write/remove, JSON validation, and prefix listing', () => {
    const evoKey = STORAGE_KEYS.visualEvolutionState('proj-42');
    expect(evoKey).toBe('closure:visual-evolution:v1:proj-42');
    expect(STORAGE_KEYS.customThemeSeed).toBe('closure:custom-theme-seed:v1');

    expect(writeTypedJsonStorage(evoKey, { cards: ['a'], version: 1 })).toBe(true);
    expect(
      readTypedJsonStorage(
        evoKey,
        { cards: [] as string[], version: 0 },
        {
          validate: (raw) =>
            raw && typeof raw === 'object' && Array.isArray((raw as { cards?: unknown }).cards)
              ? (raw as { cards: string[]; version: number })
              : null,
        },
      ),
    ).toEqual({ cards: ['a'], version: 1 });

    // Corrupt JSON gracefully falls back
    writeTypedStorage(evoKey, '{corrupt');
    expect(readTypedJsonStorage(evoKey, { fallback: true })).toEqual({ fallback: true });

    // Prefix listing returns sorted matching keys only
    writeTypedStorage(STORAGE_KEYS.visualEvolutionState('proj-b'), '{}');
    writeTypedStorage(STORAGE_KEYS.visualEvolutionState('proj-a'), '{}');
    writeTypedStorage(STORAGE_KEYS.localeHint, 'zh-CN');
    expect(listStorageKeysWithPrefix(STORAGE_KEYS.prefixes.visualEvolutionState)).toEqual([
      'closure:visual-evolution:v1:proj-42',
      'closure:visual-evolution:v1:proj-a',
      'closure:visual-evolution:v1:proj-b',
    ]);

    expect(removeTypedStorage(evoKey)).toBe(true);
    expect(readTypedStorage(evoKey)).toBeNull();
  });

  it('swallows storage errors by default and rethrows when throwOnError is true', () => {
    const original = globalThis.localStorage;
    vi.stubGlobal('localStorage', {
      length: 0,
      key: () => null,
      clear: () => {},
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('locked');
      },
    });

    try {
      expect(readTypedStorage(STORAGE_KEYS.localeHint)).toBeNull();
      expect(writeTypedStorage(STORAGE_KEYS.localeHint, 'en-US')).toBe(false);
      expect(removeTypedStorage(STORAGE_KEYS.localeHint)).toBe(false);

      expect(() => readTypedStorage(STORAGE_KEYS.localeHint, { throwOnError: true })).toThrow(
        'denied',
      );
      expect(() =>
        writeTypedStorage(STORAGE_KEYS.localeHint, 'en-US', { throwOnError: true }),
      ).toThrow('quota');
      expect(() => removeTypedStorage(STORAGE_KEYS.localeHint, { throwOnError: true })).toThrow(
        'locked',
      );
    } finally {
      vi.stubGlobal('localStorage', original);
    }
  });
});

describe('W4A canonicalProjectPath', () => {
  it('normalizes Windows separators, drive casing, redundant and trailing slashes', () => {
    expect(canonicalProjectPath('C:\\Users\\Author\\Books\\MyNovel\\')).toBe(
      'c:/users/author/books/mynovel',
    );
    expect(canonicalProjectPath('c:/Users/Author//Books/MyNovel///')).toBe(
      'c:/users/author/books/mynovel',
    );
    expect(canonicalProjectPath('C:\\')).toBe('c:/');
    expect(canonicalProjectPath('\\\\NAS\\Share\\Novel\\')).toBe('//nas/share/novel');
    expect(canonicalProjectPath('/Users/Author/Novel/', 'linux')).toBe('/Users/Author/Novel');
    expect(canonicalProjectPath('/Users/Author/Novel/', 'darwin')).toBe('/users/author/novel');
    expect(canonicalProjectPath('/')).toBe('/');
    expect(canonicalProjectPath('   ')).toBe('');
    expect(canonicalProjectKey(null)).toBeNull();
    expect(canonicalProjectKey('  ')).toBeNull();
  });

  it('compares canonical paths while preserving nullish identity semantics', () => {
    expect(isSameCanonicalProjectPath('D:\\Work\\BookA\\', 'd:/work/booka')).toBe(true);
    expect(isSameCanonicalProjectPath('D:\\Work\\BookA', 'D:\\Work\\BookB')).toBe(false);
    expect(isSameCanonicalProjectPath('/tmp/Book/Hero.png', '/tmp/Book/hero.png', 'linux')).toBe(
      false,
    );
    expect(isSameCanonicalProjectPath('/tmp/Book/Hero.png', '/tmp/Book/hero.png', 'darwin')).toBe(
      true,
    );
    expect(isSameCanonicalProjectPath('/tmp/Book/Hero.png', '/tmp/Book/Hero.png/')).toBe(true);
    expect(isSameCanonicalProjectPath(null, null)).toBe(true);
    expect(isSameCanonicalProjectPath(undefined, undefined)).toBe(true);
    expect(isSameCanonicalProjectPath(null, undefined)).toBe(false);
    expect(isSameCanonicalProjectPath('D:\\Work\\BookA', null)).toBe(false);
  });

  it('detects platform case sensitivity and preserves POSIX casing in relative/prefix helpers', () => {
    try {
      vi.stubGlobal('window', undefined);
      expect(isCaseInsensitivePathPlatform()).toBe(false);
      expect(isCaseInsensitivePathPlatform('win32')).toBe(true);
      expect(isCaseInsensitivePathPlatform('linux')).toBe(false);
      expect(isCaseInsensitivePathPlatform('darwin')).toBe(false);

      vi.stubGlobal('window', { closureDesktop: { system: { platform: 'win32' } } });
      expect(isCaseInsensitivePathPlatform()).toBe(true);
      expect(normalizeRelativePathForCompare('assets/Hero.png')).toBe('assets/hero.png');
      // Explicit POSIX basePath remains strictly case-sensitive even if host platform is win32.
      expect(normalizeRelativePathForCompare('assets/Hero.png', { basePath: '/tmp/Book' })).toBe(
        'assets/Hero.png',
      );
      expect(normalizeRelativePathForCompare('assets/hero.png', { basePath: '/tmp/Book' })).toBe(
        'assets/hero.png',
      );
      expect(
        normalizeRelativePathForCompare('assets/Hero.png', { basePath: '/tmp/Book' }),
      ).not.toBe(normalizeRelativePathForCompare('assets/hero.png', { basePath: '/tmp/Book' }));

      vi.stubGlobal('window', { closureDesktop: { system: { platform: 'linux' } } });
      expect(isCaseInsensitivePathPlatform()).toBe(false);
      expect(normalizeRelativePathForCompare('./assets//Hero.png/')).toBe('assets/Hero.png');
      expect(normalizeRelativePathForCompare('assets/Hero.png', { basePath: 'C:\\Book' })).toBe(
        'assets/hero.png',
      );

      // stripPathPrefix: POSIX paths strictly preserve case and segment boundaries
      expect(stripPathPrefix('/tmp/Book/Hero.png', '/tmp/Book')).toBe('Hero.png');
      expect(stripPathPrefix('/tmp/Book/hero.png', '/tmp/Book')).toBe('hero.png');
      expect(stripPathPrefix('/tmp/Book/Hero.png', '/tmp/book')).toBeNull();
      expect(stripPathPrefix('/tmp/Book2/Hero.png', '/tmp/Book')).toBeNull();
      expect(stripPathPrefix('/tmp/Book', '/tmp/Book/')).toBe('');
      expect(stripPathPrefix('/etc/hosts', '/')).toBe('etc/hosts');

      // stripPathPrefix: Windows drive & UNC paths match case-insensitively while preserving relative tail casing
      expect(stripPathPrefix('C:\\Users\\Book\\Assets\\Hero.png', 'c:/users/book/')).toBe(
        'Assets/Hero.png',
      );
      expect(stripPathPrefix('C:\\Book2\\Hero.png', 'C:\\Book')).toBeNull();
      expect(stripPathPrefix('\\\\NAS\\Share\\Book\\Ch1.md', '//nas/share/book')).toBe('Ch1.md');
      expect(stripPathPrefix('C:\\Cover.png', 'c:/')).toBe('Cover.png');

      // Relative prefix stripping follows platform
      expect(
        stripPathPrefix('assets/Images/Hero.png', 'assets/images', { platform: 'linux' }),
      ).toBeNull();
      expect(
        stripPathPrefix('assets/images/Hero.png', 'assets/images', { platform: 'linux' }),
      ).toBe('Hero.png');
      expect(
        stripPathPrefix('assets/Images/Hero.png', 'assets/images', { platform: 'win32' }),
      ).toBe('Hero.png');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
