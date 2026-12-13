import { describe, expect, it } from 'vitest';
import {
  MACOS_GITIGNORE_JUNK_ENTRIES,
  MACOS_SYSTEM_JUNK_EXACT_NAMES,
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
} from '../src/platform/macosJunkFilter';
import {
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '../src/ipc/channelRegistry';
import { desktopIpcSchema } from '../src/ipc';

describe('macosJunkFilter primitives', () => {
  describe('MACOS_SYSTEM_JUNK_EXACT_NAMES & MACOS_GITIGNORE_JUNK_ENTRIES', () => {
    it('contains all expected lowercased macOS exact junk names', () => {
      const expected = [
        '.ds_store',
        '__macosx',
        '.spotlight-v100',
        '.trashes',
        '.fseventsd',
        '.temporaryitems',
        '.appledouble',
        '.apdisk',
        'icon\r',
      ];
      expect(MACOS_SYSTEM_JUNK_EXACT_NAMES.size).toBe(expected.length);
      for (const name of expected) {
        expect(MACOS_SYSTEM_JUNK_EXACT_NAMES.has(name)).toBe(true);
      }
    });

    it('exports frozen gitignore entries for localHistory and gitIpc', () => {
      expect(Object.isFrozen(MACOS_GITIGNORE_JUNK_ENTRIES)).toBe(true);
      expect(MACOS_GITIGNORE_JUNK_ENTRIES).toEqual([
        '.DS_Store',
        '._*',
        '__MACOSX/',
        '.Spotlight-V100',
        '.Trashes',
        '.fseventsd',
        '.TemporaryItems',
        '.AppleDouble',
      ]);
    });
  });

  describe('isMacosSystemJunkName', () => {
    it('matches .DS_Store and case variants', () => {
      expect(isMacosSystemJunkName('.DS_Store')).toBe(true);
      expect(isMacosSystemJunkName('.ds_store')).toBe(true);
      expect(isMacosSystemJunkName('.Ds_StOrE')).toBe(true);
      expect(isMacosSystemJunkName('/Users/alice/book/.DS_Store')).toBe(true);
      expect(isMacosSystemJunkName('C:\\Books\\novel\\.ds_store')).toBe(true);
    });

    it('matches AppleDouble resource fork files (._* with length > 2)', () => {
      expect(isMacosSystemJunkName('._ch1.md')).toBe(true);
      expect(isMacosSystemJunkName('._chapter1.md')).toBe(true);
      expect(isMacosSystemJunkName('._font.ttf')).toBe(true);
      expect(isMacosSystemJunkName('chapters/._ch1.md')).toBe(true);
      expect(isMacosSystemJunkName('._café.md'.normalize('NFD'))).toBe(true);
      expect(isMacosSystemJunkName('._한글.md'.normalize('NFD'))).toBe(true);
    });

    it('matches __MACOSX, Spotlight, Trashes, fseventsd, TemporaryItems, AppleDouble, apdisk, and Icon\\r', () => {
      expect(isMacosSystemJunkName('__MACOSX')).toBe(true);
      expect(isMacosSystemJunkName('__macosx/')).toBe(true);
      expect(isMacosSystemJunkName('.Spotlight-V100')).toBe(true);
      expect(isMacosSystemJunkName('.spotlight-v100')).toBe(true);
      expect(isMacosSystemJunkName('.Trashes')).toBe(true);
      expect(isMacosSystemJunkName('.fseventsd')).toBe(true);
      expect(isMacosSystemJunkName('.TemporaryItems')).toBe(true);
      expect(isMacosSystemJunkName('.AppleDouble')).toBe(true);
      expect(isMacosSystemJunkName('.apdisk')).toBe(true);
      expect(isMacosSystemJunkName('Icon\r')).toBe(true);
      expect(isMacosSystemJunkName('icon\r')).toBe(true);
    });

    it('does not falsely match ".", "..", bare "._", normal NFC/NFD files, or project metadata dirs', () => {
      expect(isMacosSystemJunkName('.')).toBe(false);
      expect(isMacosSystemJunkName('..')).toBe(false);
      expect(isMacosSystemJunkName('._')).toBe(false);
      expect(isMacosSystemJunkName('')).toBe(false);
      expect(isMacosSystemJunkName('/')).toBe(false);
      expect(isMacosSystemJunkName('\\')).toBe(false);
      expect(isMacosSystemJunkName('Icon')).toBe(false);
      expect(isMacosSystemJunkName('.git')).toBe(false);
      expect(isMacosSystemJunkName('.gitignore')).toBe(false);
      expect(isMacosSystemJunkName('.closure')).toBe(false);
      expect(isMacosSystemJunkName('_draft.md')).toBe(false);
      expect(isMacosSystemJunkName('.hidden-note.md')).toBe(false);
      expect(isMacosSystemJunkName('第一章.md')).toBe(false);
      expect(isMacosSystemJunkName('café.md'.normalize('NFD'))).toBe(false);
      expect(isMacosSystemJunkName('café.md'.normalize('NFC'))).toBe(false);
      expect(isMacosSystemJunkName('한글_챕터1.md'.normalize('NFD'))).toBe(false);
      expect(isMacosSystemJunkName('がっこう.md'.normalize('NFD'))).toBe(false);
    });
  });

  describe('hasMacosSystemJunkSegment', () => {
    it('detects junk segments at any depth across POSIX and Windows separators', () => {
      expect(hasMacosSystemJunkSegment('__MACOSX/nested/file.md')).toBe(true);
      expect(hasMacosSystemJunkSegment('__MACOSX\\nested\\file.md')).toBe(true);
      expect(hasMacosSystemJunkSegment('archive/__macosx/chapters/01.md')).toBe(true);
      expect(hasMacosSystemJunkSegment('chapters/._ch1.md')).toBe(true);
      expect(hasMacosSystemJunkSegment('fonts\\._font.ttf')).toBe(true);
      expect(hasMacosSystemJunkSegment('.DS_Store')).toBe(true);
      expect(hasMacosSystemJunkSegment('a/b/.ds_store')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/.Spotlight-V100/Store-V2/index')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/.Trashes/501/book.md')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/.fseventsd/0000000001')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/.TemporaryItems/folders.501/tmp')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/.AppleDouble/ch1.md')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/.apdisk')).toBe(true);
      expect(hasMacosSystemJunkSegment('vol/folder/Icon\r')).toBe(true);
    });

    it('allows normal nested paths with ".", "..", NFC, and NFD filenames', () => {
      expect(hasMacosSystemJunkSegment('')).toBe(false);
      expect(hasMacosSystemJunkSegment('.')).toBe(false);
      expect(hasMacosSystemJunkSegment('..')).toBe(false);
      expect(hasMacosSystemJunkSegment('./chapters/../settings/world.md')).toBe(false);
      expect(hasMacosSystemJunkSegment('chapters/한글/챕터1.md'.normalize('NFD'))).toBe(false);
      expect(hasMacosSystemJunkSegment('chapters/한글/챕터1.md'.normalize('NFC'))).toBe(false);
      expect(
        hasMacosSystemJunkSegment('/Users/alice/Books/가나다/がっこう/café.md'.normalize('NFD')),
      ).toBe(false);
      expect(hasMacosSystemJunkSegment('.closure/index/vectors.sqlite')).toBe(false);
      expect(hasMacosSystemJunkSegment('.git/HEAD')).toBe(false);
    });
  });

  describe('Wave A/B guarded IPC channel registry & schema parity', () => {
    it('registers 5 Wave A/B channels under existing 25 top-level namespaces', () => {
      expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(PRELOAD_MAX_TOP_LEVEL_KEYS);
      expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(25);

      expect(getIpcChannelPolicy('mcp:discover-external-configs')).toMatchObject({
        channel: 'mcp:discover-external-configs',
        transport: 'invoke',
        domain: 'mcp',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow-global-in-sandbox',
        preloadPaths: ['mcp.discoverExternalConfigs'],
      });
      expect(getIpcChannelPolicy('model:probe-local-runtimes')).toMatchObject({
        channel: 'model:probe-local-runtimes',
        transport: 'invoke',
        domain: 'model-providers',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow-global-in-sandbox',
        preloadPaths: ['models.probeLocalRuntimes'],
      });
      expect(getIpcChannelPolicy('config:list-system-fonts')).toMatchObject({
        channel: 'config:list-system-fonts',
        transport: 'invoke',
        domain: 'config-preferences',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow-global-in-sandbox',
        preloadPaths: ['settings.listSystemFonts'],
      });
      expect(getIpcChannelPolicy('app:external-open')).toMatchObject({
        channel: 'app:external-open',
        transport: 'event',
        domain: 'window',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow',
        preloadPaths: ['system.onExternalOpen'],
      });
      expect(getIpcChannelPolicy('app:power-event')).toMatchObject({
        channel: 'app:power-event',
        transport: 'event',
        domain: 'window',
        risk: 'read',
        mainFrameOnly: true,
        sandboxPolicy: 'allow',
        preloadPaths: ['system.onPowerEvent'],
      });

      expect(desktopIpcSchema.shape.channel.parse('mcp:discover-external-configs')).toBe(
        'mcp:discover-external-configs',
      );
      expect(desktopIpcSchema.shape.channel.parse('model:probe-local-runtimes')).toBe(
        'model:probe-local-runtimes',
      );
      expect(desktopIpcSchema.shape.channel.parse('config:list-system-fonts')).toBe(
        'config:list-system-fonts',
      );
      expect(desktopIpcSchema.shape.channel.safeParse('app:external-open').success).toBe(false);
      expect(desktopIpcSchema.shape.channel.safeParse('app:power-event').success).toBe(false);
    });
  });
});
