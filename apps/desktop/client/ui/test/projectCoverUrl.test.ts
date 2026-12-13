import { describe, expect, it } from 'vitest';
import {
  isAbsoluteCoverPath,
  resolveProjectCoverPath,
  resolveProjectCoverUrl,
} from '../src/shared/utils/projectCoverUrl';

describe('projectCoverUrl — relative & absolute cover resolution', () => {
  it('resolves relative showcase cover against Windows projectPath into valid orison-file:/// URL', () => {
    const projectPath =
      'C:\\Users\\demo\\AppData\\Roaming\\Closure\\showcase-sandbox\\magical-girl-rice-shower';
    expect(resolveProjectCoverPath(projectPath, 'assets/images/cover.webp')).toBe(
      'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower/assets/images/cover.webp',
    );
    expect(resolveProjectCoverUrl(projectPath, 'assets/images/cover.webp', 0)).toBe(
      'orison-file:///C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower/assets/images/cover.webp?v=0',
    );
  });

  it('normalizes backslashes and percent-encodes CJK, spaces, hash, and percent segments without encoding drive colon', () => {
    const projectPath = 'C:\\Books\\魔法少女 #1\\100% 示范书\\';
    const url = resolveProjectCoverUrl(projectPath, './assets\\images\\封面 #2.webp', 3);
    expect(url).toBe(
      'orison-file:///C:/Books/%E9%AD%94%E6%B3%95%E5%B0%91%E5%A5%B3%20%231/100%25%20%E7%A4%BA%E8%8C%83%E4%B9%A6/assets/images/%E5%B0%81%E9%9D%A2%20%232.webp?v=3',
    );
    const parsed = new URL(url!);
    expect(parsed.protocol).toBe('orison-file:');
    expect(parsed.host).toBe('');
    expect(decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:)/, '$1')).toBe(
      'C:/Books/魔法少女 #1/100% 示范书/assets/images/封面 #2.webp',
    );
  });

  it('handles absolute Windows and POSIX paths cleanly without doubling projectPath', () => {
    expect(isAbsoluteCoverPath('C:\\Projects\\Kept\\cover.png')).toBe(true);
    expect(isAbsoluteCoverPath('/Users/writer/Novel/cover.png')).toBe(true);
    expect(isAbsoluteCoverPath('assets/images/cover.webp')).toBe(false);

    expect(resolveProjectCoverPath('C:\\Other', 'C:\\Projects\\Kept\\cover.png')).toBe(
      'C:\\Projects\\Kept\\cover.png',
    );
    expect(resolveProjectCoverUrl('C:\\Other', 'C:\\Projects\\Kept\\cover.png')).toBe(
      'orison-file:///C:/Projects/Kept/cover.png',
    );
    expect(resolveProjectCoverUrl('/Users/other', '/Users/writer/My Novel/cover.png', 2)).toBe(
      'orison-file:///Users/writer/My%20Novel/cover.png?v=2',
    );
  });

  it('rejects path traversal and unresolved relative paths without projectPath', () => {
    expect(resolveProjectCoverPath('C:\\Projects\\Book', '../secret.png')).toBeNull();
    expect(resolveProjectCoverUrl('C:\\Projects\\Book', 'assets/../../secret.png')).toBeNull();
    expect(resolveProjectCoverPath(undefined, 'assets/images/cover.webp')).toBeNull();
    expect(resolveProjectCoverUrl(undefined, 'assets/images/cover.webp')).toBeNull();
    expect(resolveProjectCoverUrl('C:\\Projects\\Book', '   ')).toBeNull();
  });

  it('passes through explicit data/blob and protocol URLs', () => {
    expect(resolveProjectCoverUrl('C:\\Book', 'data:image/png;base64,AAA', 1)).toBe(
      'data:image/png;base64,AAA',
    );
    expect(resolveProjectCoverUrl('C:\\Book', 'orison-file:///C:/Book/cover.webp', 5)).toBe(
      'orison-file:///C:/Book/cover.webp?v=5',
    );
  });
});
