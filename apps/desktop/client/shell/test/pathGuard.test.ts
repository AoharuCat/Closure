import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DANGEROUS_EXECUTABLE_EXTENSIONS,
  allowPath,
  assertNotDangerousExecutableFile,
  assertSafePath,
  assertWithinProject,
  isDangerousExecutableExtension,
  revokePath,
} from '../main/ipc/pathGuard';

describe('path guard', () => {
  it('allows paths that were selected by the user for project-scoped operations', () => {
    const projectDir = allowPath(path.resolve('C:/projects/cold-city'));

    expect(() => assertSafePath(projectDir)).not.toThrow();
    expect(() =>
      assertSafePath(path.join(projectDir, 'temp', 'images', 'frame.png')),
    ).not.toThrow();
    expect(() =>
      assertWithinProject(projectDir, path.join(projectDir, 'assets', 'images', 'frame.png')),
    ).not.toThrow();
  });

  it('still rejects sibling directory traversal from an allowed project', () => {
    const projectDir = allowPath(path.resolve('C:/projects/cold-city'));
    const sibling = path.resolve(projectDir, '..', 'other-project', 'frame.png');

    expect(() => assertWithinProject(projectDir, sibling)).toThrow(
      'Path escapes project directory',
    );
  });

  it('revokes explicit access after an external project is deleted', () => {
    const projectDir = allowPath(path.resolve('C:/projects/to-delete'));
    revokePath(projectDir);

    expect(() => assertSafePath(projectDir)).toThrow('Path outside allowed scope');
  });

  it('blocks Linux dangerous executable/launcher extensions while allowing manuscript and asset files', () => {
    const linuxDangerous = ['.desktop', '.appimage', '.so', '.bash', '.zsh', '.fish', '.run'];
    for (const ext of linuxDangerous) {
      expect(DANGEROUS_EXECUTABLE_EXTENSIONS.has(ext)).toBe(true);
      expect(isDangerousExecutableExtension(`/tmp/payload${ext}`)).toBe(true);
      expect(isDangerousExecutableExtension(`/tmp/PAYLOAD${ext.toUpperCase()}.. `)).toBe(true);
      expect(() => assertNotDangerousExecutableFile(`/tmp/payload${ext}`)).toThrow(
        `Refused to write dangerous executable file extension: ${ext}`,
      );
    }
    for (const safeFile of [
      'chapter-1.md',
      'notes.txt',
      'outline.json',
      'cover.png',
      'book.epub',
      'draft.docx',
    ]) {
      expect(isDangerousExecutableExtension(safeFile)).toBe(false);
      expect(() => assertNotDangerousExecutableFile(safeFile)).not.toThrow();
    }
  });
});
