import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureSaveDialogExtension,
  expandLinuxCaseInsensitiveFilters,
  resolveLinuxGcloudDefaultPath,
  type DialogFileFilter,
} from '../main/ipc/linuxDialogFilters';

describe('linuxDialogFilters', () => {
  describe('expandLinuxCaseInsensitiveFilters', () => {
    it('returns filters unchanged on non-Linux platforms', () => {
      const filters: DialogFileFilter[] = [{ name: 'Images', extensions: ['png', 'jpg'] }];
      expect(expandLinuxCaseInsensitiveFilters(filters, 'win32')).toBe(filters);
      expect(expandLinuxCaseInsensitiveFilters(filters, 'darwin')).toBe(filters);
    });

    it('expands extensions to [lower, UPPER], deduplicates, and appends All Files wildcard on Linux', () => {
      const filters: DialogFileFilter[] = [
        { name: 'Images', extensions: ['png', 'JPG', '.jpeg', 'png'] },
        { name: 'Docs', extensions: ['docx', 'md'] },
      ];
      expect(expandLinuxCaseInsensitiveFilters(filters, 'linux')).toEqual([
        { name: 'Images', extensions: ['png', 'PNG', 'jpg', 'JPG', 'jpeg', 'JPEG'] },
        { name: 'Docs', extensions: ['docx', 'DOCX', 'md', 'MD'] },
        { name: 'All Files', extensions: ['*'] },
      ]);
    });

    it('preserves wildcard without duplicating All Files when wildcard is already present', () => {
      const filters: DialogFileFilter[] = [
        { name: 'Archives', extensions: ['zip'] },
        { name: 'Everything', extensions: ['*', '*'] },
      ];
      expect(expandLinuxCaseInsensitiveFilters(filters, 'linux')).toEqual([
        { name: 'Archives', extensions: ['zip', 'ZIP'] },
        { name: 'Everything', extensions: ['*'] },
      ]);
    });

    it('returns empty array unchanged on Linux', () => {
      expect(expandLinuxCaseInsensitiveFilters([], 'linux')).toEqual([]);
    });
  });

  describe('ensureSaveDialogExtension', () => {
    it('leaves path untouched on non-Linux platforms', () => {
      expect(ensureSaveDialogExtension('/tmp/my-export', 'json', 'win32')).toBe('/tmp/my-export');
      expect(ensureSaveDialogExtension('/tmp/my-export', 'png', 'darwin')).toBe('/tmp/my-export');
    });

    it('appends expected extension on Linux when missing and handles case-insensitive existing suffix', () => {
      expect(ensureSaveDialogExtension('/home/u/graph', 'json', 'linux')).toBe(
        '/home/u/graph.json',
      );
      expect(ensureSaveDialogExtension('/home/u/atlas', '.zip', 'linux')).toBe('/home/u/atlas.zip');
      expect(ensureSaveDialogExtension('/home/u/graph.json', 'json', 'linux')).toBe(
        '/home/u/graph.json',
      );
      expect(ensureSaveDialogExtension('/home/u/graph.JSON', 'json', 'linux')).toBe(
        '/home/u/graph.JSON',
      );
      expect(ensureSaveDialogExtension('/home/u/map.PNG', '.png', 'linux')).toBe('/home/u/map.PNG');
      expect(ensureSaveDialogExtension('', 'json', 'linux')).toBe('');
    });
  });

  describe('resolveLinuxGcloudDefaultPath', () => {
    it('returns undefined on non-Linux platforms even if gcloud dir exists', () => {
      expect(resolveLinuxGcloudDefaultPath('win32', '/home/u', () => true)).toBeUndefined();
      expect(resolveLinuxGcloudDefaultPath('darwin', '/Users/u', () => true)).toBeUndefined();
    });

    it('returns ~/.config/gcloud on Linux only when it exists', () => {
      const expected = path.join('/home/alice', '.config', 'gcloud');
      expect(resolveLinuxGcloudDefaultPath('linux', '/home/alice', (p) => p === expected)).toBe(
        expected,
      );
      expect(resolveLinuxGcloudDefaultPath('linux', '/home/alice', () => false)).toBeUndefined();
      expect(resolveLinuxGcloudDefaultPath('linux', '   ', () => true)).toBeUndefined();
      expect(
        resolveLinuxGcloudDefaultPath('linux', '/home/alice', () => {
          throw new Error('EACCES');
        }),
      ).toBeUndefined();
    });
  });
});
