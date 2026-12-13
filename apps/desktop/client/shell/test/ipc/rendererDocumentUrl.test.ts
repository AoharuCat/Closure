import { describe, expect, it } from 'vitest';
import { canonicalDocumentUrl, normalizeWinFileUrl } from '../../main/ipc/rendererDocumentUrl';

describe('rendererDocumentUrl', () => {
  it('canonicalizes Windows drive-letter casing and strips hash fragments', () => {
    const lower = canonicalDocumentUrl(
      'file:///c:/workspace/closure/apps/desktop/client/shell/dist/renderer/index.html',
    );
    const upperWithHash = canonicalDocumentUrl(
      'file:///C:/workspace/closure/apps/desktop/client/shell/dist/renderer/index.html#/structure',
    );
    if (process.platform === 'win32') {
      expect(lower).toBe(
        'file:///C:/workspace/closure/apps/desktop/client/shell/dist/renderer/index.html',
      );
      expect(upperWithHash).toBe(
        'file:///C:/workspace/closure/apps/desktop/client/shell/dist/renderer/index.html',
      );
      expect(lower).toBe(upperWithHash);
    } else {
      expect(upperWithHash).toBe(
        'file:///C:/workspace/closure/apps/desktop/client/shell/dist/renderer/index.html',
      );
    }
  });

  it('preserves non-file URLs and returns null on malformed inputs', () => {
    expect(canonicalDocumentUrl('http://localhost:5173/#/writing')).toBe('http://localhost:5173/');
    expect(canonicalDocumentUrl('not a valid url')).toBeNull();
    const parsed = normalizeWinFileUrl(new URL('https://example.com/c:/path'));
    expect(parsed.href).toBe('https://example.com/c:/path');
  });
});
