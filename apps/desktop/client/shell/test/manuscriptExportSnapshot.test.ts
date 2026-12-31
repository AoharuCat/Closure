import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { describe, expect, it, vi } from 'vitest';
import {
  projectDocumentSchema,
  sourceLifecycleRefSchema,
  manuscriptExportRequestSchema,
  manuscriptExportSnapshotSchema,
} from '@closure/shared-contracts';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertManuscriptExportSnapshotCurrent,
  captureManuscriptExportSnapshot,
  MANUSCRIPT_EXPORT_LIMITS,
  type ManuscriptExportReadPorts,
  type ManuscriptExportRequest,
} from '@closure/media-research/fs/manuscriptExportSnapshot';

const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
function observingReadSync(observe: (fd: number, count: number) => void): typeof fs.readSync {
  function read(
    fd: number,
    buffer: NodeJS.ArrayBufferView,
    offset: number,
    length: number,
    position: fs.ReadPosition | null,
  ): number;
  function read(fd: number, buffer: NodeJS.ArrayBufferView, options?: fs.ReadOptions): number;
  function read(
    fd: number,
    buffer: NodeJS.ArrayBufferView,
    offsetOrOptions?: number | fs.ReadOptions,
    length?: number,
    position?: fs.ReadPosition | null,
  ): number {
    let count: number;
    if (typeof offsetOrOptions === 'number') {
      if (length === undefined) throw new Error('Missing read length');
      count = fs.readSync(fd, buffer, offsetOrOptions, length, position ?? null);
    } else count = fs.readSync(fd, buffer, offsetOrOptions);
    observe(fd, count);
    return count;
  }
  return read;
}
type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;
function chapter(
  fileName: string,
  sortOrder: number,
): NonNullable<ProjectDocument['novel']>['chapters'][number] {
  const id = fileName.replace(/\.md$/i, '');
  return {
    id,
    title: `第${sortOrder + 1}章 中文标题`,
    sort_order: sortOrder,
    sections: [
      { id: `${id}_main`, title: '正文节', sort_order: 0, content_file: `chapters/${fileName}` },
    ],
  };
}
function fixture(
  files: Array<{ name: string; bytes: Buffer }> = [
    { name: 'chapter1.md', bytes: Buffer.from('---\norder: 0\n---\n# 原始标题\n\n正文甲。\n') },
  ],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manuscript-export-snapshot-'));
  allowPath(root);
  fs.mkdirSync(path.join(root, 'chapters'));
  for (const file of files) fs.writeFileSync(path.join(root, 'chapters', file.name), file.bytes);
  const doc = projectDocumentSchema.parse({
    meta: {
      id: 'real-work-a',
      project_id: '00001',
      name: '稿件甲',
      type: 'novel',
      version: 4,
      created_at: '2026-10-21T00:00:00.000Z',
      updated_at: '2026-10-21T00:00:00.000Z',
    },
    storyboard: { shots: [] },
    novel: { chapters: files.map((file, index) => chapter(file.name, index)) },
  });
  const writeProject = () =>
    fs.writeFileSync(path.join(root, 'project.yaml'), yaml.stringify(doc, { schema: 'json' }));
  writeProject();
  const readProjectRegistration = vi.fn((_projectPath: string) => {
    expect(isProjectLockHeld(root)).toBe(true);
    return { projectId: '00001', path: root };
  });
  const input: ManuscriptExportRequest = {
    projectPath: root,
    registryId: '00001',
    workId: 'real-work-a',
  };
  const ports: ManuscriptExportReadPorts = { readProjectRegistration };
  return {
    root,
    doc,
    input,
    ports,
    readProjectRegistration,
    writeProject,
    source: path.join(root, 'chapters', files[0]?.name ?? 'chapter1.md'),
  };
}
// Every fixture remains beneath the runner's private TEMP/profile. No fixture/profile directory is deleted.
describe('fixed manuscript export snapshot from actual project files', () => {
  it('rejects a restored directory junction swap before consuming outside descriptor bytes', async () => {
    const f = fixture();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-manuscript-'));
    const outsideBytes = Buffer.from('outside-project manuscript bytes');
    fs.writeFileSync(path.join(outside, 'chapter1.md'), outsideBytes);
    const chapters = path.join(f.root, 'chapters');
    const retained = path.join(f.root, 'retained-chapters');
    const foreignDescriptors = new Set<number>();
    let swaps = 0;
    let foreignReads = 0;
    const openSync: typeof fs.openSync = (target, flags, mode) => {
      if (String(target) !== f.source) return fs.openSync(target, flags, mode);
      fs.renameSync(chapters, retained);
      fs.symlinkSync(outside, chapters, 'junction');
      try {
        const fd = fs.openSync(target, flags, mode);
        foreignDescriptors.add(fd);
        return fd;
      } finally {
        fs.renameSync(chapters, path.join(f.root, `retained-junction-${++swaps}`));
        fs.renameSync(retained, chapters);
      }
    };
    const readSync = observingReadSync((fd) => {
      if (foreignDescriptors.has(fd)) foreignReads++;
    });
    await expect(
      captureManuscriptExportSnapshot(f.input, { ...f.ports, fs: { openSync, readSync } }),
    ).rejects.toMatchObject({ code: 'source-changed', relativePath: 'chapters/chapter1.md' });
    expect(swaps).toBe(1);
    expect(foreignReads).toBe(0);
    expect(fs.readFileSync(path.join(outside, 'chapter1.md'))).toEqual(outsideBytes);
    expect(fs.realpathSync(chapters)).toBe(chapters);
  });

  it('rejects replacement after open before reading the pinned descriptor', async () => {
    const f = fixture();
    const raw = fs.readFileSync(f.source);
    const descriptors = new Set<number>();
    let reads = 0;
    let replacements = 0;
    const openSync: typeof fs.openSync = (target, flags, mode) => {
      const fd = fs.openSync(target, flags, mode);
      if (String(target) === f.source) {
        descriptors.add(fd);
        fs.renameSync(f.source, path.join(f.root, `retained-before-open-${++replacements}.md`));
        fs.writeFileSync(f.source, raw);
      }
      return fd;
    };
    const readSync = observingReadSync((fd) => {
      if (descriptors.has(fd)) reads++;
    });
    await expect(
      captureManuscriptExportSnapshot(f.input, { ...f.ports, fs: { openSync, readSync } }),
    ).rejects.toMatchObject({ code: 'source-changed' });
    expect(reads).toBe(0);
    expect(fs.readFileSync(f.source)).toEqual(raw);
  });

  it('refuses distinct chapter paths hardlinked to one physical manuscript', async () => {
    const f = fixture([{ name: 'chapter1.md', bytes: Buffer.from('same physical manuscript') }]);
    const alias = path.join(f.root, 'chapters/chapter2.md');
    fs.linkSync(f.source, alias);
    f.doc.novel!.chapters.push(chapter('chapter2.md', 1));
    f.writeProject();
    expect(fs.statSync(f.source, { bigint: true }).ino).toBe(
      fs.statSync(alias, { bigint: true }).ino,
    );
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'path-rejected',
    });
    expect(fs.readFileSync(alias)).toEqual(fs.readFileSync(f.source));
  });

  it('rejects same-byte physical source replacement between the two capture passes', async () => {
    const f = fixture();
    const raw = fs.readFileSync(f.source);
    let registrations = 0;
    const ports: ManuscriptExportReadPorts = {
      readProjectRegistration: () => {
        if (++registrations === 2) {
          fs.renameSync(f.source, path.join(f.root, 'retained-first-pass.md'));
          fs.writeFileSync(f.source, raw);
        }
        return { projectId: '00001', path: f.root };
      },
    };
    await expect(captureManuscriptExportSnapshot(f.input, ports)).rejects.toMatchObject({
      code: 'source-changed',
    });
    expect(registrations).toBe(2);
    expect(fs.readFileSync(f.source)).toEqual(raw);
  });

  it('lets a finite event-loop marker run between real read chunks while retaining the writer lock', async () => {
    const f = fixture([{ name: 'chapter1.md', bytes: Buffer.alloc(160 * 1024, 0x61) }]);
    const runAsIndependentCaller = AsyncLocalStorage.snapshot();
    const descriptors = new Set<number>();
    let chapterReads = 0;
    let markerRan = false;
    let secondReadObservedMarker = false;
    let writerEntered = false;
    let writer: Promise<void> | undefined;
    const openSync: typeof fs.openSync = (target, flags, mode) => {
      const fd = fs.openSync(target, flags, mode);
      if (String(target) === f.source) descriptors.add(fd);
      else descriptors.delete(fd);
      return fd;
    };
    const readSync = observingReadSync((fd) => {
      if (descriptors.has(fd)) {
        if (++chapterReads === 1)
          setImmediate(() => {
            markerRan = true;
            expect(isProjectLockHeld(f.root)).toBe(true);
            writer = runAsIndependentCaller(() =>
              withProjectLock(f.root, () => {
                writerEntered = true;
              }),
            );
          });
        if (chapterReads === 2) secondReadObservedMarker = markerRan;
        expect(writerEntered).toBe(false);
      }
    });
    await captureManuscriptExportSnapshot(f.input, { ...f.ports, fs: { openSync, readSync } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await writer;
    expect(secondReadObservedMarker).toBe(true);
    expect(writerEntered).toBe(true);
  });

  it('rejects an external same-size rewrite during a yielded chunk read', async () => {
    const f = fixture([{ name: 'chapter1.md', bytes: Buffer.alloc(160 * 1024, 0x61) }]);
    const descriptors = new Set<number>();
    let scheduled = false;
    let rewritten = false;
    const openSync: typeof fs.openSync = (target, flags, mode) => {
      const fd = fs.openSync(target, flags, mode);
      if (String(target) === f.source) descriptors.add(fd);
      else descriptors.delete(fd);
      return fd;
    };
    const readSync = observingReadSync((fd) => {
      if (descriptors.has(fd) && !scheduled) {
        scheduled = true;
        setImmediate(() => {
          fs.writeFileSync(f.source, Buffer.alloc(160 * 1024, 0x62));
          rewritten = true;
        });
      }
    });
    await expect(
      captureManuscriptExportSnapshot(f.input, { ...f.ports, fs: { openSync, readSync } }),
    ).rejects.toMatchObject({ code: 'source-changed' });
    expect(rewritten).toBe(true);
    expect(fs.readFileSync(f.source)).toEqual(Buffer.alloc(160 * 1024, 0x62));
  });

  it.each(['chapters', 'sections'] as const)(
    'bounds raw YAML alias %s arrays before schema traversal',
    async (kind) => {
      const f = fixture();
      const raw: Record<string, unknown> = structuredClone(f.doc);
      const entry = chapter('chapter1.md', 0);
      raw.novel = {
        chapters:
          kind === 'chapters'
            ? [entry, entry, entry]
            : [{ ...entry, sections: [entry.sections[0], entry.sections[0]] }],
      };
      fs.writeFileSync(path.join(f.root, 'project.yaml'), yaml.stringify(raw, { schema: 'json' }));
      const parse = vi.spyOn(projectDocumentSchema, 'parse');
      try {
        await expect(
          captureManuscriptExportSnapshot(f.input, f.ports, { chapterCount: 2 }),
        ).rejects.toMatchObject({
          code: kind === 'chapters' ? 'limit-exceeded' : 'chapter-list-mismatch',
        });
        expect(parse).not.toHaveBeenCalled();
      } finally {
        parse.mockRestore();
      }
    },
  );

  it('freezes the exact verified work, complete manuscript text and original-byte proofs without effects', async () => {
    const raw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('---\r\norder: 0\r\n---\r\n# 原始标题\r\n\r\n正文甲。\r\n'),
    ]);
    const f = fixture([{ name: 'chapter1.md', bytes: raw }]);
    const documentBytes = fs.readFileSync(path.join(f.root, 'project.yaml'));
    const before = fs.readdirSync(f.root);
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    expect(snapshot.work).toEqual({
      namespace: 'project',
      registryId: '00001',
      workId: 'real-work-a',
    });
    expect(snapshot.project).toEqual({ name: '稿件甲', type: 'novel', version: 4 });
    expect(snapshot.realProjectPath).toBe(fs.realpathSync(f.root));
    const section = snapshot.chapters[0].sections[0];
    expect(section.content).toBe('---\norder: 0\n---\n# 原始标题\n\n正文甲。\n');
    expect(snapshot.chapters[0].body).toBe(section.content);
    expect(section.proof).toMatchObject({
      byteLength: raw.length,
      sha256: sha(raw),
      relativePath: 'chapters/chapter1.md',
      absolutePath: f.source,
      realPath: fs.realpathSync(f.source),
      sourceRef: {
        domain: 'chapter-file',
        sourceId: 'chapter1',
        clock: 'chapter-file-sha',
        revision: sha(raw),
      },
    });
    expect(section.proof.sha256).not.toBe(sha(Buffer.from(section.content)));
    expect(snapshot.document).toMatchObject({
      sha256: sha(documentBytes),
      byteLength: documentBytes.length,
      sourceRef: {
        clock: 'project-document-version',
        revision: '4',
        contentHash: sha(documentBytes),
      },
    });
    for (const ref of [snapshot.document.sourceRef, section.proof.sourceRef])
      sourceLifecycleRefSchema.parse(ref);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(section.proof.sourceRef.work)).toBe(true);
    expect(() => {
      (snapshot.chapters as unknown[]).push({});
    }).toThrow();
    expect(fs.readdirSync(f.root)).toEqual(before);
    expect(fs.readFileSync(f.source)).toEqual(raw);
    expect(fs.readFileSync(path.join(f.root, 'project.yaml'))).toEqual(documentBytes);
    await expect(assertManuscriptExportSnapshotCurrent(snapshot, f.ports)).resolves.toBeUndefined();
  });

  it('uses disk frontmatter/natural ordering and canonical metadata positions, regardless of array insertion order', async () => {
    const f = fixture([
      { name: 'chapter10.md', bytes: Buffer.from('裸正文10') },
      { name: 'chapter2.md', bytes: Buffer.from('裸正文2') },
      { name: 'explicit.Md', bytes: Buffer.from('---\norder: 5\n---\n原始正文') },
    ]);
    f.doc.novel!.chapters = [
      chapter('chapter10.md', 2),
      chapter('explicit.Md', 0),
      chapter('chapter2.md', 1),
    ];
    f.writeProject();
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    expect(snapshot.chapters.map((item) => [item.id, item.sortOrder])).toEqual([
      ['explicit', 0],
      ['chapter2', 1],
      ['chapter10', 2],
    ]);
    expect(snapshot.chapters[0].sections[0].contentFile).toBe('chapters/explicit.Md');
  });

  it.each([
    'wrong-order',
    'gapped-position',
    'extra-disk-file',
    'duplicate',
    'zero-section',
    'multiple-sections',
    'wrong-id',
    'nested-directory',
  ])('explicitly rejects the non-converged %s chapter model', async (reason) => {
    const f =
      reason === 'wrong-order'
        ? fixture([
            { name: 'chapter1.md', bytes: Buffer.from('---\norder: 0\n---\n甲') },
            { name: 'chapter2.md', bytes: Buffer.from('---\norder: 1\n---\n乙') },
          ])
        : fixture();
    if (reason === 'wrong-order' || reason === 'gapped-position')
      f.doc.novel!.chapters[0].sort_order = 1;
    if (reason === 'wrong-order') f.doc.novel!.chapters[1].sort_order = 0;
    if (reason === 'extra-disk-file')
      fs.writeFileSync(path.join(f.root, 'chapters/omitted.md'), '未列入元数据的真实正文');
    if (reason === 'duplicate')
      f.doc.novel!.chapters.push(structuredClone(f.doc.novel!.chapters[0]));
    if (reason === 'zero-section') f.doc.novel!.chapters[0].sections = [];
    if (reason === 'multiple-sections')
      f.doc.novel!.chapters[0].sections.push({
        ...f.doc.novel!.chapters[0].sections[0],
        id: 'second',
      });
    if (reason === 'wrong-id') f.doc.novel!.chapters[0].id = 'another-id';
    if (reason === 'nested-directory') fs.mkdirSync(path.join(f.root, 'chapters/nested'));
    f.writeProject();
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'chapter-list-mismatch',
    });
  });

  it('rejects registered missing manuscripts instead of silently omitting them', async () => {
    const f = fixture([]);
    f.doc.novel!.chapters.push(chapter('missing.md', 0));
    f.writeProject();
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'chapter-read-failed',
      relativePath: 'chapters/missing.md',
    });
  });

  it('reports a real fs read denial without turning it into empty content', async () => {
    const f = fixture();
    const openSync: typeof fs.openSync = (target, flags, mode) => {
      if (String(target) === f.source)
        throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
      return fs.openSync(target, flags, mode);
    };
    await expect(
      captureManuscriptExportSnapshot(f.input, { ...f.ports, fs: { openSync } }),
    ).rejects.toMatchObject({ code: 'chapter-read-failed' });
  });

  it.each([
    'no-registration',
    'registry',
    'work',
    'disk-registration',
    'missing-disk-registration',
    'deleted-registration',
  ])('rejects %s without registering, migrating or granting paths', async (reason) => {
    const f = fixture();
    let input = f.input;
    let ports = f.ports;
    if (reason === 'no-registration') ports = { readProjectRegistration: () => undefined };
    if (reason === 'registry') input = { ...input, registryId: '00002' };
    if (reason === 'work') input = { ...input, workId: 'another-work' };
    if (reason === 'disk-registration') {
      f.doc.meta.project_id = '00002';
      f.writeProject();
    }
    if (reason === 'missing-disk-registration') {
      delete f.doc.meta.project_id;
      f.writeProject();
    }
    if (reason === 'deleted-registration')
      ports = {
        readProjectRegistration: () => ({
          projectId: '00001',
          path: f.root,
          deletedAt: 'yesterday',
        }),
      };
    await expect(captureManuscriptExportSnapshot(input, ports)).rejects.toMatchObject({
      code:
        reason === 'no-registration' || reason === 'deleted-registration'
          ? 'work-unregistered'
          : 'identity-mismatch',
    });
  });

  it('rejects invalid YAML without quarantine, recovery writes or backup renames', async () => {
    const f = fixture();
    const raw = Buffer.from('meta: [unclosed');
    fs.writeFileSync(path.join(f.root, 'project.yaml'), raw);
    const before = fs.readdirSync(f.root);
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'project-read-failed',
    });
    expect(fs.readdirSync(f.root)).toEqual(before);
    expect(fs.readFileSync(path.join(f.root, 'project.yaml'))).toEqual(raw);
  });

  it('accepts empty source files and an empty manuscript; materials/world are not read dependencies', async () => {
    const f = fixture([{ name: 'chapter1.md', bytes: Buffer.alloc(0) }]);
    fs.mkdirSync(path.join(f.root, 'materials'));
    fs.writeFileSync(path.join(f.root, 'materials/unreadable.bin'), Buffer.from([0xff]));
    const openSync = vi.fn(fs.openSync);
    const snapshot = await captureManuscriptExportSnapshot(f.input, {
      ...f.ports,
      fs: { openSync },
    });
    expect(snapshot.chapters[0].body).toBe('');
    expect(snapshot.totalManuscriptBytes).toBe(0);
    expect(
      openSync.mock.calls.every(([target]) =>
        /(?:project\.yaml|chapter1\.md)$/.test(String(target)),
      ),
    ).toBe(true);
    const empty = fixture([]);
    expect((await captureManuscriptExportSnapshot(empty.input, empty.ports)).chapters).toEqual([]);
  });

  it.each(['gbk', 'utf16'])(
    'decodes real %s Chinese bytes through the shared decoder and hashes the original bytes',
    async (encoding) => {
      const raw =
        encoding === 'gbk'
          ? Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
          : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]);
      const f = fixture([{ name: 'chapter1.md', bytes: raw }]);
      const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
      expect(snapshot.chapters[0].body).toBe('中文');
      expect(snapshot.chapters[0].sections[0].proof.sha256).toBe(sha(raw));
    },
  );

  it('detects a same-size, same-mtime external body rewrite while meta.version remains unchanged', async () => {
    const f = fixture();
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    const before = fs.statSync(f.source);
    const oldBody = snapshot.chapters[0].body;
    fs.writeFileSync(f.source, oldBody.replace('正文甲', '正文乙'));
    fs.utimesSync(f.source, before.atime, before.mtime);
    await expect(assertManuscriptExportSnapshotCurrent(snapshot, f.ports)).rejects.toMatchObject({
      code: 'source-changed',
    });
    expect(snapshot.project.version).toBe(f.doc.meta.version);
    expect(snapshot.chapters[0].body).toBe(oldBody);
  });

  it('detects changed document bytes even if meta.version and all chapter bodies are unchanged', async () => {
    const f = fixture();
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    fs.appendFileSync(
      path.join(f.root, 'project.yaml'),
      '\n# external edit without version bump\n',
    );
    await expect(assertManuscriptExportSnapshotCurrent(snapshot, f.ports)).rejects.toMatchObject({
      code: 'source-changed',
    });
  });

  it.each(['rewrite', 'missing', 'new-file', 'order', 'work', 'registry'])(
    'rejects %s during the paired capture rather than reporting a latest manuscript',
    async (reason) => {
      const f = fixture([
        { name: 'chapter1.md', bytes: Buffer.from('---\norder: 0\n---\n甲') },
        { name: 'chapter2.md', bytes: Buffer.from('---\norder: 1\n---\n乙') },
      ]);
      let calls = 0;
      const ports: ManuscriptExportReadPorts = {
        readProjectRegistration: () => {
          if (++calls === 2) {
            if (reason === 'rewrite') fs.appendFileSync(f.source, '\n外部改稿');
            if (reason === 'missing')
              fs.renameSync(f.source, path.join(f.root, 'retained-missing-chapter.md'));
            if (reason === 'new-file')
              fs.writeFileSync(path.join(f.root, 'chapters/new.md'), '外部新增');
            if (reason === 'order')
              fs.writeFileSync(f.source, '---\norder: 3\n---\n改过章序的原文');
            if (reason === 'work') {
              f.doc.meta.id = 'new-work';
              f.writeProject();
            }
          }
          return {
            projectId: reason === 'registry' && calls >= 2 ? '00002' : '00001',
            path: f.root,
          };
        },
      };
      await expect(captureManuscriptExportSnapshot(f.input, ports)).rejects.toMatchObject({
        code: 'source-changed',
      });
    },
  );

  it('waits for the existing project writer and captures its committed source instead of the queued old bytes', async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writer = withProjectLock(f.root, async () => {
      entered();
      await gate;
      fs.writeFileSync(f.source, '锁内已保存的新正文');
    });
    await ready;
    const pending = captureManuscriptExportSnapshot(f.input, f.ports);
    expect(f.readProjectRegistration).not.toHaveBeenCalled();
    release();
    await writer;
    expect((await pending).chapters[0].body).toBe('锁内已保存的新正文');
  });

  it.each([
    'chapterFileBytes',
    'projectDocumentBytes',
    'totalManuscriptBytes',
    'chapterCount',
    'directoryEntries',
  ] as const)('fails explicitly on %s exhaustion without truncation', async (key) => {
    const f = fixture([
      { name: 'chapter1.md', bytes: Buffer.from('正文一') },
      { name: 'chapter2.md', bytes: Buffer.from('正文二') },
    ]);
    await expect(
      captureManuscriptExportSnapshot(f.input, f.ports, { [key]: 1 }),
    ).rejects.toMatchObject({ code: 'limit-exceeded' });
  });

  it('does not allow raised or invalid read limits', async () => {
    const f = fixture();
    await expect(
      captureManuscriptExportSnapshot(f.input, f.ports, {
        chapterCount: MANUSCRIPT_EXPORT_LIMITS.chapterCount + 1,
      }),
    ).rejects.toMatchObject({ code: 'limit-exceeded' });
    await expect(
      captureManuscriptExportSnapshot(f.input, f.ports, { chapterFileBytes: 0 }),
    ).rejects.toMatchObject({ code: 'limit-exceeded' });
  });

  it('does not read an escaped metadata source or grant an unauthorized project path', async () => {
    const f = fixture();
    f.doc.novel!.chapters[0].sections[0].content_file = '../../foreign.md';
    f.writeProject();
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'path-rejected',
    });
    const denied = fs.mkdtempSync(path.join(os.tmpdir(), 'unapproved-manuscript-'));
    await expect(
      captureManuscriptExportSnapshot({ ...f.input, projectPath: denied }, f.ports),
    ).rejects.toMatchObject({ code: 'path-rejected' });
  });

  it('checks a transported snapshot independent of object property order and rejects changed captured text', async () => {
    const f = fixture();
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    const transported = JSON.parse(JSON.stringify(snapshot));
    transported.work = {
      workId: snapshot.work.workId,
      registryId: snapshot.work.registryId,
      namespace: 'project',
    };
    await expect(
      assertManuscriptExportSnapshotCurrent(transported, f.ports),
    ).resolves.toBeUndefined();
    transported.chapters[0].body = '伪造正文';
    await expect(assertManuscriptExportSnapshotCurrent(transported, f.ports)).rejects.toMatchObject(
      { code: 'snapshot-invalid' },
    );
  });

  it.each([
    'unknown-field',
    'wrong-work',
    'wrong-source',
    'wrong-hash',
    'wrong-total',
    'over-limit',
    'wrong-position',
  ])('rejects a transported %s proof packet', async (reason) => {
    const f = fixture();
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    const packet = JSON.parse(JSON.stringify(snapshot));
    if (reason === 'unknown-field') packet.authorityGranted = true;
    if (reason === 'wrong-work') packet.document.sourceRef.work.workId = 'foreign-work';
    if (reason === 'wrong-source')
      packet.chapters[0].sections[0].proof.sourceRef.sourceId = 'different-chapter';
    if (reason === 'wrong-hash') packet.document.sourceRef.contentHash = '0'.repeat(64);
    if (reason === 'wrong-total') packet.totalManuscriptBytes++;
    if (reason === 'over-limit') packet.limits.chapterFileBytes = 1;
    if (reason === 'wrong-position') packet.chapters[0].sortOrder = 1;
    expect(manuscriptExportSnapshotSchema.safeParse(packet).success).toBe(false);
    await expect(assertManuscriptExportSnapshotCurrent(packet, f.ports)).rejects.toMatchObject({
      code: 'snapshot-invalid',
    });
  });

  it('keeps the public input strict and never accepts renderer chapter lists or supplied content', () => {
    expect(
      manuscriptExportRequestSchema.safeParse({ projectPath: '/fixture', registryId: '00001' })
        .success,
    ).toBe(true);
    expect(
      manuscriptExportRequestSchema.safeParse({ projectPath: '/fixture', registryId: 'work-id' })
        .success,
    ).toBe(false);
    expect(
      manuscriptExportRequestSchema.safeParse({
        projectPath: '/fixture',
        registryId: '00001',
        chapters: [],
      }).success,
    ).toBe(false);
  });
});
