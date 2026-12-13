import { describe, expect, it } from 'vitest';
import {
  MACOS_EXECUTABLE_BUNDLE_EXTENSIONS,
  MACOS_SYSTEM_SYMLINK_ALIASES,
  foldPathForDenyOrKey,
  hasDangerousMacosBundleSegment,
  isMacosSystemSymlinkPrefix,
  normalizePathForAllowCompare,
  normalizeRelativePosixPath,
  normalizeUnicodePath,
  stripMacosPrivatePrefix,
} from '../src/platform/pathNormalization';
import {
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '../src/ipc/channelRegistry';
import { desktopIpcSchema } from '../src/ipc';

describe('pathNormalization primitives (macOS APFS / CJK NFD / bundle guards)', () => {
  describe('normalizeUnicodePath', () => {
    it('normalizes macOS NFD Korean, Japanese dakuten, and accented Latin to NFC', () => {
      const nfcHangul = '한글/챕터1.md';
      const nfdHangul = nfcHangul.normalize('NFD');
      expect(nfdHangul).not.toBe(nfcHangul);
      expect(normalizeUnicodePath(nfdHangul)).toBe(nfcHangul);

      const nfcJapanese = 'がっこう/ぱぴぷぺぽ.md';
      const nfdJapanese = nfcJapanese.normalize('NFD');
      expect(nfdJapanese).not.toBe(nfcJapanese);
      expect(normalizeUnicodePath(nfdJapanese)).toBe(nfcJapanese);

      const nfcCafe = 'café/résumé.md';
      const nfdCafe = nfcCafe.normalize('NFD');
      expect(normalizeUnicodePath(nfdCafe)).toBe(nfcCafe);
    });
  });

  describe('normalizeRelativePosixPath', () => {
    it('unifies slashes, strips leading ./, normalizes NFC, and optionally folds case', () => {
      const nfd = './chapters\\가나다/./Scene_01.md'.normalize('NFD');
      expect(normalizeRelativePosixPath(nfd)).toBe('chapters/가나다/Scene_01.md');
      expect(normalizeRelativePosixPath(nfd, { foldCase: true })).toBe(
        'chapters/가나다/scene_01.md',
      );
      expect(normalizeRelativePosixPath('././settings/world.md/')).toBe('settings/world.md');
      expect(normalizeRelativePosixPath('../outside.md')).toBe('../outside.md');
    });
  });

  describe('foldPathForDenyOrKey (Fail-Closed)', () => {
    it('folds case and normalizes NFD on darwin and win32, while preserving roots', () => {
      const nfdMac = '/Users/Alice/Books/가나다/Chapters/'.normalize('NFD');
      expect(foldPathForDenyOrKey(nfdMac, 'darwin')).toBe('/users/alice/books/가나다/chapters');
      expect(foldPathForDenyOrKey('/', 'darwin')).toBe('/');

      expect(foldPathForDenyOrKey('C:\\Users\\Alice\\Book\\', 'win32')).toBe('c:/users/alice/book');
      expect(foldPathForDenyOrKey('C:\\', 'win32')).toBe('c:/');
      expect(foldPathForDenyOrKey('\\\\Server\\Share\\Book\\', 'win32')).toBe(
        '//server/share/book',
      );
    });

    it('preserves case on linux while still applying NFC and slash normalization', () => {
      const nfdLinux = '/home/Alice/Café/'.normalize('NFD');
      expect(foldPathForDenyOrKey(nfdLinux, 'linux')).toBe('/home/Alice/Café');
    });
  });

  describe('normalizePathForAllowCompare (Fail-Closed allowlist)', () => {
    it('preserves case on darwin unless caseInsensitiveVolume is explicitly true', () => {
      const nfd = '/Users/Alice/Projects/Café/'.normalize('NFD');
      expect(normalizePathForAllowCompare(nfd, { platform: 'darwin' })).toBe(
        '/Users/Alice/Projects/Café',
      );
      expect(
        normalizePathForAllowCompare(nfd, { platform: 'darwin', caseInsensitiveVolume: false }),
      ).toBe('/Users/Alice/Projects/Café');
      expect(
        normalizePathForAllowCompare(nfd, { platform: 'darwin', caseInsensitiveVolume: true }),
      ).toBe('/users/alice/projects/café');
    });

    it('always folds case on win32 and always preserves case on linux', () => {
      expect(normalizePathForAllowCompare('D:\\Works\\Novel\\', { platform: 'win32' })).toBe(
        'd:/works/novel',
      );
      expect(
        normalizePathForAllowCompare('/srv/Works/Novel/', {
          platform: 'linux',
          caseInsensitiveVolume: true,
        }),
      ).toBe('/srv/Works/Novel');
    });
  });

  describe('MACOS_EXECUTABLE_BUNDLE_EXTENSIONS & hasDangerousMacosBundleSegment', () => {
    it('covers all 10 macOS executable bundle extensions', () => {
      const expected = [
        '.app',
        '.workflow',
        '.scptd',
        '.action',
        '.prefpane',
        '.qlgenerator',
        '.bundle',
        '.osax',
        '.framework',
        '.plugin',
      ];
      for (const ext of expected) {
        expect(MACOS_EXECUTABLE_BUNDLE_EXTENSIONS.has(ext)).toBe(true);
        expect(
          hasDangerousMacosBundleSegment(`/Users/alice/Downloads/Payload${ext}/Contents/run`),
        ).toBe(true);
      }
    });

    it('blocks uppercase, NFD, and trailing-dot/whitespace bypasses', () => {
      expect(hasDangerousMacosBundleSegment('/Users/alice/Evil.APP/Contents/MacOS/bin')).toBe(true);
      expect(hasDangerousMacosBundleSegment('/Users/alice/Evil.app.  /Contents/Info.plist')).toBe(
        true,
      );
      expect(hasDangerousMacosBundleSegment('C:\\Temp\\Auto.Workflow...\\document.wflow')).toBe(
        true,
      );
      expect(hasDangerousMacosBundleSegment('/Users/alice/카페.scptd '.normalize('NFD'))).toBe(
        true,
      );
    });

    it('allows benign files and non-bundle directories', () => {
      expect(hasDangerousMacosBundleSegment('/Users/alice/Books/my-app/chapters/01.md')).toBe(
        false,
      );
      expect(hasDangerousMacosBundleSegment('/Users/alice/Books/readme.app.txt')).toBe(false);
      expect(hasDangerousMacosBundleSegment('/Users/alice/Books/.closure/project.sqlite')).toBe(
        false,
      );
      expect(hasDangerousMacosBundleSegment('')).toBe(false);
    });
  });

  describe('MACOS_SYSTEM_SYMLINK_ALIASES / stripMacosPrivatePrefix / isMacosSystemSymlinkPrefix', () => {
    it('recognizes only /tmp, /var, /etc and their /private/* aliases', () => {
      expect(MACOS_SYSTEM_SYMLINK_ALIASES).toEqual([
        ['/tmp', '/private/tmp'],
        ['/var', '/private/var'],
        ['/etc', '/private/etc'],
      ]);

      expect(stripMacosPrivatePrefix('/private/tmp')).toBe('/tmp');
      expect(stripMacosPrivatePrefix('/private/tmp/closure/test.md')).toBe('/tmp/closure/test.md');
      expect(stripMacosPrivatePrefix('/private/var/folders/ab/cd')).toBe('/var/folders/ab/cd');
      expect(stripMacosPrivatePrefix('/private/etc/hosts')).toBe('/etc/hosts');

      expect(isMacosSystemSymlinkPrefix('/tmp')).toBe(true);
      expect(isMacosSystemSymlinkPrefix('/tmp/foo')).toBe(true);
      expect(isMacosSystemSymlinkPrefix('/private/tmp/foo')).toBe(true);
      expect(isMacosSystemSymlinkPrefix('/var/folders/123')).toBe(true);
      expect(isMacosSystemSymlinkPrefix('/private/var/folders/123')).toBe(true);
      expect(isMacosSystemSymlinkPrefix('/etc/hosts')).toBe(true);
      expect(isMacosSystemSymlinkPrefix('/private/etc/hosts')).toBe(true);
    });

    it('never relaxes arbitrary user directories or boundary-colliding prefixes', () => {
      expect(stripMacosPrivatePrefix('/private/Users/alice/book')).toBe(
        '/private/Users/alice/book',
      );
      expect(stripMacosPrivatePrefix('/private/tmp2/evil')).toBe('/private/tmp2/evil');
      expect(stripMacosPrivatePrefix('/private/varfoo/evil')).toBe('/private/varfoo/evil');
      expect(stripMacosPrivatePrefix('/Users/alice/private/tmp')).toBe('/Users/alice/private/tmp');

      expect(isMacosSystemSymlinkPrefix('/Users/alice/tmp')).toBe(false);
      expect(isMacosSystemSymlinkPrefix('/private/Users/alice')).toBe(false);
      expect(isMacosSystemSymlinkPrefix('/tmp2/foo')).toBe(false);
      expect(isMacosSystemSymlinkPrefix('/varfoo')).toBe(false);
      expect(isMacosSystemSymlinkPrefix('tmp/relative')).toBe(false);
      expect(isMacosSystemSymlinkPrefix('')).toBe(false);
    });
  });

  describe('Wave 1 macOS IPC channel registry & schema parity', () => {
    it('registers system.isFullScreen, system.onFullScreenChanged, system.onMenuAction under 25 top-level keys', () => {
      expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(PRELOAD_MAX_TOP_LEVEL_KEYS);
      expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(25);

      expect(getIpcChannelPolicy('window:is-full-screen')).toMatchObject({
        channel: 'window:is-full-screen',
        transport: 'invoke',
        domain: 'window',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow',
        preloadPaths: ['system.isFullScreen'],
      });
      expect(getIpcChannelPolicy('window:full-screen-changed')).toMatchObject({
        channel: 'window:full-screen-changed',
        transport: 'event',
        domain: 'window',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow',
        preloadPaths: ['system.onFullScreenChanged'],
      });
      expect(getIpcChannelPolicy('app:menu-action')).toMatchObject({
        channel: 'app:menu-action',
        transport: 'event',
        domain: 'window',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow',
        preloadPaths: ['system.onMenuAction'],
      });

      expect(desktopIpcSchema.shape.channel.parse('window:is-full-screen')).toBe(
        'window:is-full-screen',
      );
      // Push events follow window:material-changed precedent (not in invoke enum)
      expect(desktopIpcSchema.shape.channel.safeParse('window:full-screen-changed').success).toBe(
        false,
      );
      expect(desktopIpcSchema.shape.channel.safeParse('app:menu-action').success).toBe(false);
    });
  });
});
