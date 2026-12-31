import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  buildNativeReadContext,
  projectDocumentSchema,
  type NativeReadContext,
  type PublishedSourceSpan,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import {
  cognitionTimeWithinReadBound,
  NarrativeReadScope,
} from '../main/db/narrativeReadQualification';
import { readPackageBOrdinalDomainRegistrations } from '../main/narrativeTime/packageBOrdinalDomains';
import type { PackageBCapturedActualTimeFact } from '../main/narrativeTime/packageBSourceCapture';

let projectDir: string;
let projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const text = 'Hidden neighbouring prose. Mira learned the key was hidden. Later unqualified prose.';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'accepted-disclosure-consumer-'));
  mkdirSync(path.join(fixture.home, '.orison', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'project');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  const empty = createEmptyProjectDocument('Disclosure consumer', 'novel');
  doc = projectDocumentSchema.parse({
    ...empty,
    episode_outlines: [
      { id: 'past', index: 2, title: 'past' },
      { id: 'target', index: 10, title: 'target' },
    ],
    novel: {
      chapters: ['past-source', 'target-source'].map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        sections: [{ id: `section-${index}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
    scene_graph: {
      narrativeTime: {
        workId: empty.meta.id,
        revision: '1',
        calendars: [],
        plans: [],
        anchors: [
          {
            anchorId: 'registration-only',
            revision: '1',
            domain: { workId: empty.meta.id, domainId: 'actual-order', revision: '1' },
            original: { text: 'ordinal registration', unit: 'ordinal', precision: 'ordinal' },
            value: { kind: 'exact', tick: '777', quantum: '1' },
          },
        ],
      },
    },
  });
  allowPath(projectDir);
  saveProject(projectDir, doc);
  projectId = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: path.resolve(projectDir),
    localFingerprint: path.resolve(projectDir),
  }).projectId;
  writeFileSync(path.join(projectDir, 'chapters/past-source.md'), text);
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  resetSqliteVecState();
  revokePath(projectDir);
  rmBestEffort(fixture.home);
});

function inputs() {
  const registration = readPackageBOrdinalDomainRegistrations(projectDir);
  const ref = registration.registrations[0];
  const source = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
    domain: 'chapter-file',
    sourceId: 'past-source',
  });
  if (!source.ok) throw new Error(source.message);
  const start = text.indexOf('Mira'),
    end = text.indexOf(' Later');
  const span: PublishedSourceSpan = {
    kind: 'published-source-span',
    version: 1,
    sourceRef: source.observation.ref,
    episodeId: 'past',
    span: {
      coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
      bodyStart: start,
      bodyEnd: end,
      fullStart: start,
      fullEnd: end,
      spanSha256: createHash('sha256').update(text.slice(start, end)).digest('hex'),
    },
  };
  // A raw time assertion is a comparator input, not an accepted fact bundle.
  const assertion: PackageBCapturedActualTimeFact['assertion'] = {
    domain: { workId: ref.workId, domainId: ref.domainId, revision: ref.revision },
    original: { text: 'at actual ordinal', unit: 'ordinal', precision: 'ordinal' },
    value: { kind: 'exact', tick: '9007199254740993', quantum: '1' },
    basisRefs: [registration.source],
    source: span,
  };
  const t: NativeReadContext['t'] = {
    kind: 'actual-ordinal-bound',
    ordinalDomainRef: ref,
    point: '9007199254740993',
  };
  return { registration, t, assertion };
}

describe('accepted disclosure consumer time boundary', () => {
  it('compares explicit ordinal assertions exactly, without treating the registration anchor value as T', () => {
    const { t, assertion, registration } = inputs();
    expect(registration.metadata.status).toBe('available');
    expect(cognitionTimeWithinReadBound(t, assertion)).toBe(true);
    expect(cognitionTimeWithinReadBound({ ...t, point: '9007199254740992' }, assertion)).toBe(
      false,
    );
    expect(cognitionTimeWithinReadBound({ ...t, point: '777' }, assertion)).toBe(false);
    expect(
      cognitionTimeWithinReadBound(t, {
        ...assertion,
        value: { kind: 'approximate', upper: '9007199254740993', quantum: '1' },
      }),
    ).toBe(true);
    expect(
      cognitionTimeWithinReadBound(t, {
        ...assertion,
        value: { kind: 'approximate', upper: '9007199254740994', quantum: '1' },
      }),
    ).toBe(false);
  });

  it('refuses legacy, unknown, foreign/revised domains, calendar dates and times without an upper bound', () => {
    const { t, assertion } = inputs();
    expect(cognitionTimeWithinReadBound({ kind: 'ordinal-bound', ceiling: 900 }, assertion)).toBe(
      false,
    );
    expect(cognitionTimeWithinReadBound({ kind: 'unknown', reason: 'unbound' }, assertion)).toBe(
      false,
    );
    for (const domain of [
      { ...assertion.domain, domainId: 'other' },
      { ...assertion.domain, revision: '2' },
      { ...assertion.domain, workId: 'foreign' },
    ])
      expect(cognitionTimeWithinReadBound(t, { ...assertion, domain })).toBe(false);
    expect(
      cognitionTimeWithinReadBound(t, {
        ...assertion,
        calendar: { calendarId: 'calendar', revision: '1' },
      }),
    ).toBe(false);
    expect(
      cognitionTimeWithinReadBound(t, {
        ...assertion,
        original: { ...assertion.original, precision: 'tick' },
      }),
    ).toBe(false);
    expect(
      cognitionTimeWithinReadBound(t, {
        ...assertion,
        value: { kind: 'unknown', reason: 'not captured' },
      }),
    ).toBe(false);
    expect(
      cognitionTimeWithinReadBound(t, {
        ...assertion,
        value: { kind: 'approximate', lower: '1', quantum: '1' },
      }),
    ).toBe(false);
  });

  it('does not turn a current filesystem registration and indexed chapter into native disclosure authority', async () => {
    const { registration } = inputs();
    await reindexChapter(projectId, projectDir, 'past-source', { resolveModel: () => null });
    // Pure builder/host boundary fixture: deliberately no native original/tool
    // occurrence and no accepted bundle. It cannot mint even one covered entry.
    const built = buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
        characterSubjectId: 'card-mira',
        ordinalDomainRef: registration.registrations[0],
        ordinalPoint: '9007199254740993',
      },
      ordinalDomainRegistrations: registration.registrations,
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 'no-native-authority',
      originalRequestId: 'no-native-original',
      targetEpisodeId: 'target',
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel!.chapters,
      characterCardIds: ['card-mira'],
      characterSubjects: [{ cardId: 'card-mira', subjectId: 'character:mira' }],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'pure-negative-fixture' },
      hash,
    });
    if (!built.ok) throw new Error(built.reason);
    const scope = await NarrativeReadScope.open(projectId, {
      projectDir,
      sessionId: 'no-native-authority',
      params: {},
      abort: new AbortController().signal,
      readContext: built.context,
      validateReadContext: async () => undefined,
    });
    expect(await scope.prepareEntries()).toEqual([]);
    expect(scope.coveredEntries.size).toBe(0);
    expect(scope.diagnostics.exclusions['character-disclosure-span-unverified']).toBeGreaterThan(0);
  });
});
