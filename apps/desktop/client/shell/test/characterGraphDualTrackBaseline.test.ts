import { cpSync, mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  WORKSPACE_DIRECTORY_NAME,
  projectDocumentSchema,
  type AssetCard,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const ipcState = vi.hoisted(() => ({
  home: '',
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => ipcState.home || actual.homedir(),
    default: {
      ...actual,
      homedir: () => ipcState.home || actual.homedir(),
    },
  };
});

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    app: Object.assign(new EE(), {
      isPackaged: false,
      getPath: () => ipcState.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(),
      removeHandler: vi.fn(),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { readDualTrackCharacterGraphSnapshot } from '../main/characterGraph/producer';

const createdDirs: string[] = [];

function measureDirBytes(rootDir: string): number {
  let total = 0;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      total += measureDirBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}

function setupFreshHome(prefix: string): string {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  ipcState.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

afterEach(() => {
  closeDb();
});

afterAll(() => {
  closeDb();
  for (const dir of createdDirs) {
    rmBestEffort(dir);
  }
});

describe('characterGraph four-layer dual-track protocol & official showcase seed', () => {
  it('merges established authored baseline into actual_with_undercurrent without leaking planned spoilers or zeroing out new books', () => {
    const homeDir = setupFreshHome('cg-four-layer');
    const projectDir = mkdtempSync(path.join(homeDir, 'new-book-'));
    allowPath(projectDir);

    const cards: AssetCard[] = [
      {
        id: 'char-a',
        type: 'character',
        name: '甲',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-b',
        type: 'character',
        name: '乙',
        summary: '搭档',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-c',
        type: 'character',
        name: '丙',
        summary: '暗线对手',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];

    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('新书四层协议验证', 'novel'),
      episode_outlines: [
        { id: 'ep01', index: 0, title: '第一章' },
        { id: 'ep02', index: 1, title: '第二章' },
      ],
      asset_cards: cards,
      relationship_graph: {
        version: 1,
        nodes: [
          { id: 'node-a', assetCardId: 'char-a', label: '甲', type: 'character', locked: false },
          { id: 'node-b', assetCardId: 'char-b', label: '乙', type: 'character', locked: false },
          { id: 'node-c', assetCardId: 'char-c', label: '丙', type: 'character', locked: false },
        ],
        edges: [
          {
            id: 'edge-established-public',
            from: 'node-a',
            to: 'node-b',
            relationType: 'alliance',
            label: '开篇结盟',
            visibility: 'public',
            actuality: 'established',
            locked: false,
            sourceRefs: [],
          },
          {
            id: 'edge-established-secret',
            from: 'node-b',
            to: 'node-c',
            relationType: 'rivalry',
            label: '隐秘宿怨',
            visibility: 'secret',
            actuality: 'established',
            locked: false,
            sourceRefs: [],
          },
          {
            id: 'edge-planned-spoiler',
            from: 'node-a',
            to: 'node-c',
            relationType: 'secret',
            label: '远期大纲剧透绝不可泄漏',
            visibility: 'secret',
            actuality: 'planned',
            locked: false,
            sourceRefs: [],
          },
        ],
      },
    });
    saveProject(projectDir, doc);
    const { projectId } = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      path: projectDir,
      localFingerprint: projectDir,
    });
    doc.meta.project_id = projectId;
    saveProject(projectDir, doc);

    // 1. No world_patches and no simEdges: actual_with_undercurrent MUST NOT be empty!
    const actualRes = readDualTrackCharacterGraphSnapshot({
      projectPath: projectDir,
      viewMode: 'actual_with_undercurrent',
    });
    expect(actualRes.ok).toBe(true);
    const actualSnap = actualRes.snapshot!;
    expect(actualSnap.actualEdges).toHaveLength(2);
    expect(
      actualSnap.actualEdges.some((e) => e.edgeId === 'authored-baseline:edge-established-public'),
    ).toBe(true);
    expect(
      actualSnap.actualEdges.some((e) => e.edgeId === 'authored-baseline:edge-established-secret'),
    ).toBe(true);
    expect(actualSnap.actualEdges.some((e) => e.summary?.includes('远期大纲剧透'))).toBe(false);

    // 2. Observer Mask: char-a sees public baseline, NOT secret baseline & NOT planned spoiler.
    const beliefRes = readDualTrackCharacterGraphSnapshot({
      projectPath: projectDir,
      viewMode: 'observer_belief_diff',
      observerId: 'char-a',
    });
    expect(beliefRes.ok).toBe(true);
    const beliefSnap = beliefRes.snapshot!;
    expect(beliefSnap.beliefEdges.map((e) => `${e.fromActorId}->${e.toActorId}`)).toEqual([
      'char-a->char-b',
    ]);

    // 3. Derived (priority 0) overrides Authored Baseline (priority -1) cleanly.
    insertWorldSlice(
      projectId,
      { id: 'slice-ep02', storyTime: 2, episodeId: 'ep02', title: '反目演化' },
      [
        {
          subjectId: 'char-a',
          axis: 'relational',
          path: '/relations/char-b',
          op: 'replace',
          value: {
            toActorId: 'char-b',
            relationType: 'hostile',
            sentiment: 'hostile',
            summary: '第二章正面决裂',
          },
          summary: '第二章正面决裂',
        },
      ],
      [],
      'derived',
    );
    const derivedRes = readDualTrackCharacterGraphSnapshot({
      projectPath: projectDir,
      viewMode: 'actual_with_undercurrent',
      asOfEpisodeId: 'ep02',
    });
    expect(derivedRes.ok).toBe(true);
    const abEdge = derivedRes.snapshot!.actualEdges.find(
      (e) => e.fromActorId === 'char-a' && e.toActorId === 'char-b',
    )!;
    expect(abEdge.edgeId.startsWith('derived:')).toBe(true);
    expect(abEdge.polarity).toBe('negative');
  });

  it('populates official showcase project with non-empty actual & belief dual-track discrepancies and keeps template < 650 KB', () => {
    const showcaseResourceDir = path.resolve(__dirname, '../resources/showcase-project');
    const totalBytes = measureDirBytes(showcaseResourceDir);
    expect(totalBytes).toBeLessThan(650 * 1024);

    const homeDir = setupFreshHome('cg-showcase-dual');
    const sandboxDir = mkdtempSync(path.join(homeDir, 'showcase-sandbox-'));
    cpSync(showcaseResourceDir, sandboxDir, { recursive: true });
    allowPath(sandboxDir);

    ensureProject({
      projectId: '00000',
      name: '魔法少女米浴',
      type: 'novel',
      path: sandboxDir,
      localFingerprint: sandboxDir,
    });

    // 1. actual_with_undercurrent at default/latest horizon MUST show authored baseline + undercurrent discrepancies
    const actualRes = readDualTrackCharacterGraphSnapshot({
      projectPath: sandboxDir,
      viewMode: 'actual_with_undercurrent',
    });
    expect(actualRes.ok).toBe(true);
    const actualSnap = actualRes.snapshot!;
    expect(actualSnap.actualEdges.length).toBeGreaterThanOrEqual(4);
    const actualKinds = new Set(actualSnap.dramaticDiscrepancies.map((d) => d.kind));
    expect(actualKinds.has('secret_maneuver')).toBe(true);
    expect(actualKinds.has('offstage_undercurrent')).toBe(true);

    // 2. observer_belief_diff for Rice Shower: sees Bourbon as surveillance while actual is secret_pact (secret_maneuver), no Aoi belief leak
    const riceRes = readDualTrackCharacterGraphSnapshot({
      projectPath: sandboxDir,
      viewMode: 'observer_belief_diff',
      asOfEpisodeId: 'ep-03',
      observerId: 'char-rice-shower',
    });
    expect(riceRes.ok).toBe(true);
    const riceSnap = riceRes.snapshot!;
    expect(
      riceSnap.beliefEdges.some(
        (e) =>
          e.fromActorId === 'char-mihono-bourbon' &&
          e.toActorId === 'char-rice-shower' &&
          e.relationType === 'surveillance',
      ),
    ).toBe(true);
    expect(riceSnap.beliefEdges.some((e) => e.edgeId.includes('aoi-belief'))).toBe(false);
    expect(
      riceSnap.dramaticDiscrepancies.some(
        (d) =>
          d.kind === 'secret_maneuver' &&
          d.fromActorId === 'char-mihono-bourbon' &&
          d.toActorId === 'char-rice-shower',
      ),
    ).toBe(true);

    // 3. observer_belief_diff for Hoshino Aoi: sees Remnant as rumor_curiosity vs actual tense (one_way_misjudgment), no Rice belief leak
    const aoiRes = readDualTrackCharacterGraphSnapshot({
      projectPath: sandboxDir,
      viewMode: 'observer_belief_diff',
      asOfEpisodeId: 'ep-03',
      observerId: 'char-hoshino-aoi',
    });
    expect(aoiRes.ok).toBe(true);
    const aoiSnap = aoiRes.snapshot!;
    expect(
      aoiSnap.beliefEdges.some(
        (e) =>
          e.fromActorId === 'char-stardust-remnant' &&
          e.toActorId === 'char-hoshino-aoi' &&
          e.relationType === 'rumor_curiosity',
      ),
    ).toBe(true);
    expect(aoiSnap.beliefEdges.some((e) => e.edgeId.includes('rice-belief'))).toBe(false);
    expect(
      aoiSnap.beliefEdges.some(
        (e) => e.fromActorId === 'char-rice-shower' && e.toActorId === 'char-stardust-remnant',
      ),
    ).toBe(false);
    expect(
      aoiSnap.dramaticDiscrepancies.some(
        (d) =>
          d.kind === 'one_way_misjudgment' &&
          d.fromActorId === 'char-stardust-remnant' &&
          d.toActorId === 'char-hoshino-aoi',
      ),
    ).toBe(true);

    // 4. Temporal horizon at ep-01 hides ep-03 undercurrent edges while keeping established authored baseline visible
    const ep01Res = readDualTrackCharacterGraphSnapshot({
      projectPath: sandboxDir,
      viewMode: 'actual_with_undercurrent',
      asOfEpisodeId: 'ep-01',
    });
    expect(ep01Res.ok).toBe(true);
    expect(ep01Res.snapshot!.actualEdges.length).toBeGreaterThanOrEqual(3);
    expect(ep01Res.snapshot!.actualEdges.some((e) => e.displayOrigin === 'undercurrent')).toBe(
      false,
    );
  });
});
