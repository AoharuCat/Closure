import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  afterRead: undefined as undefined | (() => void),
  redirectOpen: undefined as undefined | { from: string; to: string },
  bytes: 0,
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (
      file: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2],
    ) =>
      actual.openSync(
        hooks.redirectOpen && String(file) === hooks.redirectOpen.from
          ? hooks.redirectOpen.to
          : file,
        flags,
        mode,
      ),
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const count = actual.readSync(...args);
      hooks.bytes += count;
      const after = hooks.afterRead;
      hooks.afterRead = undefined;
      after?.();
      return count;
    },
  };
});
import { allowPath } from '@closure/shell-core/core/pathGuard';
// This pure-reader suite never opens the application DB. Avoid the global
// cleanup hook importing the entire unused DB graph after all assertions pass.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';

const LIMIT = 16 * 1024 * 1024;
const yaml =
  'meta:\n  id: owned-work\nepisode_outlines:\n  - id: ep\n    index: 0\nnovel:\n  chapters:\n    - id: chapter\n      sort_order: 0\n';
function fixture() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'read-facts-review-')));
  const project = path.join(root, 'project');
  mkdirSync(project);
  allowPath(project);
  const file = path.join(project, 'project.yaml');
  writeFileSync(file, yaml);
  return { root, project, file };
}
afterEach(() => {
  hooks.afterRead = undefined;
  hooks.redirectOpen = undefined;
  hooks.bytes = 0;
});

it('reads actual project facts without rewriting the source or creating repair artifacts', () => {
  const f = fixture();
  const before = readFileSync(f.file);
  expect(readReadContextProjectFacts(f.project)).toMatchObject({
    workId: 'owned-work',
    episodeOutlines: [{ id: 'ep', index: 0 }],
  });
  expect(readFileSync(f.file)).toEqual(before);
});
it('refuses an initially oversized file before reading any bytes', () => {
  const f = fixture();
  truncateSync(f.file, LIMIT + 1);
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
  expect(hooks.bytes).toBe(0);
});
it('preserves the existing inclusive 16 MiB limit for a valid source', () => {
  const f = fixture();
  writeFileSync(f.file, yaml + '#' + ' '.repeat(LIMIT - Buffer.byteLength(yaml) - 1));
  expect(readReadContextProjectFacts(f.project)?.workId).toBe('owned-work');
  expect(hooks.bytes).toBe(LIMIT);
});
it('bounds growth during a real descriptor read to the existing cap plus sentinel byte', () => {
  const f = fixture();
  hooks.afterRead = () => appendFileSync(f.file, Buffer.alloc(LIMIT, 32));
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
  expect(hooks.bytes).toBeLessThanOrEqual(LIMIT + 1);
});
it('refuses same-content replacement after a real descriptor has started reading', () => {
  const f = fixture();
  hooks.afterRead = () => {
    renameSync(f.file, f.file + '.retained-original');
    writeFileSync(f.file, yaml);
  };
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
});
it('refuses an open redirected to a genuine foreign file despite matching content', () => {
  const f = fixture();
  const outside = path.join(f.root, 'foreign.yaml');
  writeFileSync(outside, yaml);
  // Emulate the exact open-time redirection race; both descriptors and lstat
  // observations remain real. Equal bytes do not make foreign identity current.
  hooks.redirectOpen = { from: f.file, to: outside };
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
});
it('refuses hard-linked project.yaml without reading bytes', () => {
  const f = fixture();
  linkSync(f.file, path.join(f.root, 'retained-hardlink.yaml'));
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
  expect(hooks.bytes).toBe(0);
});
it('refuses an actual symlinked project.yaml even when the destination is in the project', () => {
  const f = fixture();
  renameSync(f.file, path.join(f.project, 'original.yaml'));
  symlinkSync(path.join(f.project, 'original.yaml'), f.file, 'file');
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
});
it('refuses an actual directory junction replacement during the descriptor read', () => {
  const f = fixture();
  const foreign = path.join(f.root, 'foreign-project');
  mkdirSync(foreign);
  writeFileSync(path.join(foreign, 'project.yaml'), yaml);
  hooks.afterRead = () => {
    renameSync(f.project, f.project + '.retained-original');
    symlinkSync(foreign, f.project, 'junction');
  };
  expect(readReadContextProjectFacts(f.project)).toBeUndefined();
});
