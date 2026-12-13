import { beforeEach, describe, expect, it, vi } from 'vitest';

const filesApi = vi.hoisted(() => ({
  readDirectory: vi.fn(),
  readFile: vi.fn(),
  readFileBinary: vi.fn(),
}));
vi.mock('../src/shared/api/filesystem', () => filesApi);

import {
  filterPaletteFiles,
  listPaletteFiles,
  readPaletteFile,
} from '../src/features/command-palette/filePalette';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Ctrl+P project files', () => {
  it('lists nested previewable files, filters by path, and opens the selected project file', async () => {
    filesApi.readDirectory.mockResolvedValue([
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [
          { name: 'one.md', path: '/chapters/one.md', isDir: false },
          { name: 'draft.pdf', path: '/chapters/draft.pdf', isDir: false },
        ],
      },
      { name: 'cover.png', path: '/assets/cover.png', isDir: false },
    ]);
    filesApi.readFile.mockResolvedValue('# One');
    const files = await listPaletteFiles('C:/novel');
    expect(files.map((file) => file.path)).toEqual(['/chapters/one.md', '/assets/cover.png']);
    expect(filterPaletteFiles(files, 'one')).toEqual([files[0]]);
    expect(await readPaletteFile('C:/novel', files[0])).toEqual({
      path: 'C:/novel/chapters/one.md',
      content: '# One',
    });
  });

  it('rejects paths that escape the selected project', async () => {
    filesApi.readDirectory.mockResolvedValue([
      { name: 'secret.md', path: '/../secret.md', isDir: false },
    ]);
    expect(await listPaletteFiles('C:/novel')).toEqual([]);
    expect(
      await readPaletteFile('C:/novel', { name: 'secret.md', path: '/../secret.md', image: false }),
    ).toBeNull();
    expect(filesApi.readFile).not.toHaveBeenCalled();
  });
});
