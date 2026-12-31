import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import type { PiNativeOperationRef, SourceRef } from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA ?? tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import { saveProjectSharded } from '@closure/storage-engine/sync/localProjectRepository';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../main/fs/sourceObserver';
import { readNativeEnhancedChapterMaterial } from '../main/runtime/piDurable/nativeEnhancedChapter';
import { createNativeEnhancedFileQualifier } from '../main/runtime/piDurable/nativeEnhancedVisibility';
import { createEmptyProjectDocument } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const dirs: string[] = [];

function makeProjectDir(prefix: string): string {
  const root = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ?? tmpdir();
  const dir = realpathSync.native(mkdtempSync(path.join(root, prefix)));
  dirs.push(dir);
  allowPath(dir);
  return dir;
}

function makeSampleProject(name: string) {
  const project = createEmptyProjectDocument(name);
  project.novel = {
    chapters: [
      {
        id: 'ch1',
        title: 'Opening',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch1.md' }],
      },
    ],
    story_decisions: [],
  };
  project.asset_cards = [
    {
      id: 'card-lin',
      type: 'character',
      name: 'Lin Shen',
      summary: 'Shard-resident protagonist card',
      details: { role: 'protagonist' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
  ];
  return project;
}

function makeGoalRef(projectPath: string): { operation: PiNativeOperationRef; goalKey: string } {
  return {
    operation: {
      projectPath,
      sessionId: 'native-chapter-v2',
      originalRequestId: 'req-v2-1',
    },
    goalKey: `chapter:${JSON.stringify({ sessionId: 'owner', runId: 'run-v2-1' })}`,
  };
}

async function observeProjectDocument(projectPath: string): Promise<SourceRef> {
  const work = resolveProjectWorkIdentity(projectPath);
  expect(work.ok).toBe(true);
  if (!work.ok) throw new Error(work.errorKind);
  const observed = await sourceLifecycleReadPort.observeSource({
    projectPath,
    identity: { work: work.identity, domain: 'project-document', sourceId: 'project.yaml' },
  });
  expect(observed.ok).toBe(true);
  if (!observed.ok) throw new Error(observed.message);
  return observed.observation.ref;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  closeDb();
  for (const dir of dirs) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('readNativeEnhancedChapterMaterial v2 sharded & v1 monolithic compatibility', () => {
  it('reads merged document text and composite hash cleanly on v2 sharded 5-file projects', async () => {
    const projectPath = makeProjectDir('enhanced-v2-shard-');
    const project = makeSampleProject('Sharded Book');
    saveProjectSharded(projectPath, project);
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'Chapter one prose.', 'utf8');
    ensureProject({
      name: 'Sharded Book',
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });

    expect(existsSync(path.join(projectPath, 'canon/cards.yaml'))).toBe(true);
    expect(existsSync(path.join(projectPath, 'canon/outline.yaml'))).toBe(true);

    const bareRootYaml = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
    expect(bareRootYaml).not.toContain('Lin Shen');

    const source = await observeProjectDocument(projectPath);
    const expectedComposite = readNativeChapterProjectDocumentWithSha(projectPath).sha256;
    expect(source.contentHash).toBe(expectedComposite);

    const material = await readNativeEnhancedChapterMaterial({
      ref: makeGoalRef(projectPath),
      source,
    });
    expect(material.complete).toBe(true);
    expect(material.source).toEqual(source);
    expect(material.text).toContain('Lin Shen');
    expect(material.text).toContain('Shard-resident protagonist card');
    expect(material.text).toContain('chapters/ch1.md');

    const docRead = readNativeChapterProjectDocumentWithSha(projectPath);
    const qualify = createNativeEnhancedFileQualifier({
      projectPath,
      revisions: { native_chapter_source_basis: JSON.stringify({ document: docRead.source }) },
      materials: [{ source, text: material.text }],
    });
    expect(qualify(projectPath, path.join(projectPath, 'project.yaml'))).toBe(true);

    const cardsPath = path.join(projectPath, 'canon/cards.yaml');
    writeFileSync(cardsPath, `${readFileSync(cardsPath, 'utf8')}\n# shard-edited\n`, 'utf8');
    expect(qualify(projectPath, path.join(projectPath, 'project.yaml'))).toBe(false);
  });

  it('still succeeds on v1 monolithic projects and returns verbatim project.yaml bytes', async () => {
    const projectPath = makeProjectDir('enhanced-v1-mono-');
    const project = makeSampleProject('Monolithic Book');
    const rawV1 = yaml.stringify(project);
    writeFileSync(path.join(projectPath, 'project.yaml'), rawV1, 'utf8');
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'Legacy v1 prose.', 'utf8');
    ensureProject({
      name: 'Monolithic Book',
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });

    expect(existsSync(path.join(projectPath, 'canon/cards.yaml'))).toBe(false);
    const source = await observeProjectDocument(projectPath);
    const material = await readNativeEnhancedChapterMaterial({
      ref: makeGoalRef(projectPath),
      source,
    });
    expect(material.complete).toBe(true);
    expect(material.text).toBe(rawV1);
  });

  it('strictly refuses with material-bytes-changed when project.yaml mutates mid-read on v2', async () => {
    const projectPath = makeProjectDir('enhanced-v2-root-mut-');
    saveProjectSharded(projectPath, makeSampleProject('Root Mutate Book'));
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'Chapter prose.', 'utf8');
    ensureProject({
      name: 'Root Mutate Book',
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });

    const source = await observeProjectDocument(projectPath);
    const rootPath = path.join(projectPath, 'project.yaml');
    const originalQualify = sourceLifecycleReadPort.qualifySource.bind(sourceLifecycleReadPort);
    let calls = 0;
    vi.spyOn(sourceLifecycleReadPort, 'qualifySource').mockImplementation(async (args) => {
      calls += 1;
      const res = await originalQualify(args);
      if (calls === 1) {
        writeFileSync(
          rootPath,
          `${readFileSync(rootPath, 'utf8')}\n# mid-read-root-edit\n`,
          'utf8',
        );
      }
      return res;
    });

    await expect(
      readNativeEnhancedChapterMaterial({ ref: makeGoalRef(projectPath), source }),
    ).rejects.toThrow('native-enhanced-chapter:material-bytes-changed');
  });

  it('strictly refuses with material-bytes-changed when canon/cards.yaml mutates mid-read on v2', async () => {
    const projectPath = makeProjectDir('enhanced-v2-card-mut-');
    saveProjectSharded(projectPath, makeSampleProject('Card Mutate Book'));
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'Chapter prose.', 'utf8');
    ensureProject({
      name: 'Card Mutate Book',
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });

    const source = await observeProjectDocument(projectPath);
    const cardsPath = path.join(projectPath, 'canon/cards.yaml');
    const originalQualify = sourceLifecycleReadPort.qualifySource.bind(sourceLifecycleReadPort);
    let calls = 0;
    vi.spyOn(sourceLifecycleReadPort, 'qualifySource').mockImplementation(async (args) => {
      calls += 1;
      const res = await originalQualify(args);
      if (calls === 1) {
        writeFileSync(
          cardsPath,
          `${readFileSync(cardsPath, 'utf8')}\n# mid-read-shard-edit\n`,
          'utf8',
        );
      }
      return res;
    });

    await expect(
      readNativeEnhancedChapterMaterial({ ref: makeGoalRef(projectPath), source }),
    ).rejects.toThrow('native-enhanced-chapter:material-bytes-changed');
  });
});
