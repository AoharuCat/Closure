import { afterEach, describe, expect, it } from 'vitest';
import { isWritingRulesPath } from '../src/shared/hooks/useToolEvents';
import { flattenInboxMaterials } from '../src/shared/api/inboxAttachments';

afterEach(() => {
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
});

describe('POSIX case-sensitive path helpers in renderer', () => {
  it('enforces case-sensitivity on POSIX paths and case-insensitivity on Windows paths for isWritingRulesPath', () => {
    window.closureDesktop = {
      system: { platform: 'linux' },
    } as unknown as typeof window.closureDesktop;

    expect(isWritingRulesPath('/tmp/Book/settings/writing-rules.json', '/tmp/Book')).toBe(true);
    expect(isWritingRulesPath('/tmp/Book/Settings/Writing-Rules.json', '/tmp/Book')).toBe(false);
    expect(isWritingRulesPath('/tmp/book/settings/writing-rules.json', '/tmp/Book')).toBe(false);
    expect(isWritingRulesPath('C:\\Book\\Settings\\Writing-Rules.json', 'c:/book')).toBe(true);
  });

  it('preserves distinct-cased markdown companions on POSIX while deduplicating on Windows in flattenInboxMaterials', () => {
    window.closureDesktop = {
      system: { platform: 'linux' },
    } as unknown as typeof window.closureDesktop;

    const posixInbox = flattenInboxMaterials(
      [
        { name: 'Report.pdf', isDir: false, path: '/Report.pdf' },
        { name: 'Report.md', isDir: false, path: '/Report.md' },
        { name: 'report.md', isDir: false, path: '/report.md' },
      ],
      '/tmp/Book',
    );
    expect(posixInbox.map((f) => f.name)).toEqual(['Report.pdf', 'report.md']);

    const winInbox = flattenInboxMaterials(
      [
        { name: 'Report.pdf', isDir: false, path: '/Report.pdf' },
        { name: 'report.md', isDir: false, path: '/report.md' },
      ],
      'C:\\Book',
    );
    expect(winInbox.map((f) => f.name)).toEqual(['Report.pdf']);
  });
});
