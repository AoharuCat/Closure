import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  WORKSPACE_DIRECTORY_NAME,
  buildNativeReadContext,
  migrateNarrativeDomainProject,
  projectDocumentSchema,
  relationshipGraphSchema,
} from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphRequest,
} from '@closure/shared-contracts/contracts/character-graph';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const fixture = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home || actual.homedir(),
    default: {
      ...actual,
      homedir: () => fixture.home || actual.homedir(),
    },
  };
});

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    app: Object.assign(new EE(), {
      isPackaged: false,
      getPath: () => fixture.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

import { closeAllDbs, closeDb, openManagedSqliteDatabase } from '../main/db/index';
import { openProjectSqliteDatabase } from '../main/db/projectDatabase';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { reindexRelationGraph } from '../main/db/relationIndexer';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { allowPath } from '../main/core/pathGuard';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { readCharacterGraphCharacters } from '../main/characterGraph/characters';
import {
  createCardRelationsPort,
  type NativeCharacterGraphOwner,
} from '../main/characterGraph/commands';
import {
  CHARACTER_GRAPH_LIMITS,
  GraphWorkBudget,
  openCharacterGraphContext,
  openDualTrackGraphContext,
} from '../main/characterGraph/context';
import { createCharacterGraphProducer } from '../main/characterGraph/producer';
import { diffuseStoryGraph, loadPrunedStoryGraphFromDb } from '../main/graphRag/storyGraph';
import {
  loadAssetCardEntitiesSafe,
  materializeStoryGraphFromProjectDb,
} from '../main/graphRag/threeWayProductionBridge';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

const createdDirs: string[] = [];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function setupHome(prefix: string): string {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  fixture.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

function writeWritingRules(
  projectDir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
): void {
  const settingsDir = path.join(projectDir, 'settings');
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    path.join(settingsDir, 'writing-rules.json'),
    JSON.stringify(
      {
        version: 1,
        contentMode: profile === 'adult_native_r18' ? 'adult_r18' : 'all_ages',
        bookDistributionProfile: profile,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    'utf8',
  );
}

function writeAdultCustomCategorySchema(
  projectDir: string,
  categoryId: string,
  baseType: 'character' | 'lore' = 'character',
): void {
  const schemaPath = path.join(projectDir, CARD_SCHEMA_RELATIVE_PATH);
  mkdirSync(path.dirname(schemaPath), { recursive: true });
  writeFileSync(
    schemaPath,
    yaml.stringify({
      schemaVersion: 1,
      customCategories: [
        {
          id: categoryId,
          label: '成人暗线人物',
          baseType,
          adultOnly: true,
          icon: 'lock',
          description: '仅成人轨可见自定义分类',
        },
      ],
      customFields: [],
    }),
    'utf8',
  );
}

interface DualTrackGraphFixtureOptions {
  readonly profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';
  readonly forcedProjectId?: string;
  readonly upgradeNarrativeDomain?: boolean;
  readonly includePureAdultEdgeBetweenPublicNodes?: boolean;
}

function createGraphProjectFixture(
  homeDir: string,
  slug: string,
  opts: DualTrackGraphFixtureOptions,
) {
  const projectDir = path.join(homeDir, slug);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);
  writeWritingRules(projectDir, opts.profile);
  writeAdultCustomCategorySchema(projectDir, 'r18_secret_cast');

  const baseDoc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument(`Graph ${slug}`, 'novel'),
    asset_cards: [
      {
        id: 'char-a',
        type: 'character',
        name: '林夜',
        summary: '公开主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-b',
        type: 'character',
        name: '苏晴',
        summary: '公开搭档',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-camel',
        type: 'character',
        name: '绯红夫人',
        summary: '驼峰 adultOnly 角色',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-scope',
        type: 'character',
        name: '暗影伯爵',
        summary: 'ratingScope 角色',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-dist',
        type: 'character',
        name: '禁阁使者',
        summary: 'distributionMode 角色',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-r18',
        type: 'character',
        name: '夜魅魔女',
        summary: 'R18 tag 角色',
        tags: ['R18'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-cat',
        type: 'character',
        name: '秘境司祭',
        summary: '成人分类角色',
        customCategory: 'r18_secret_cast',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-cr-obj',
        type: 'character',
        name: '红月女爵',
        summary: 'content_rating.r18 对象角色',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-adult-tag-str',
        type: 'character',
        name: '魅影侍从',
        summary: 'adult_only tag 角色',
        tags: ['adult_only'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-node-only-adult',
        type: 'character',
        name: '普通卡仅图节点标成人',
        summary: '卡体无成人标记',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ],
    field_metadata: {
      relationship_graph: {
        version: 3,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
    relationship_graph: {
      version: 2,
      updatedBy: 'user',
      layout: {
        characterGraph: {
          version: 1,
          projectId: opts.forcedProjectId ?? 'pending',
          revision: 1,
          positions: {
            'n-a': { x: 10, y: 20 },
            'n-adult-camel': { x: 99, y: 88 },
          },
          collapsedNodeIds: ['n-adult-r18'],
          hiddenNodeIds: ['n-adult-cat'],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
      nodes: [
        { id: 'n-a', assetCardId: 'char-a', label: '林夜', type: 'character', locked: false },
        { id: 'n-b', assetCardId: 'char-b', label: '苏晴', type: 'character', locked: false },
        {
          id: 'n-adult-camel',
          assetCardId: 'char-adult-camel',
          label: '绯红夫人',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-adult-scope',
          assetCardId: 'char-adult-scope',
          label: '暗影伯爵',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-adult-dist',
          assetCardId: 'char-adult-dist',
          label: '禁阁使者',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-adult-r18',
          assetCardId: 'char-adult-r18',
          label: '夜魅魔女',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-adult-cat',
          assetCardId: 'char-adult-cat',
          label: '秘境司祭',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-adult-cr-obj',
          assetCardId: 'char-adult-cr-obj',
          label: '红月女爵',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-adult-tag-str',
          assetCardId: 'char-adult-tag-str',
          label: '魅影侍从',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-node-only-adult',
          assetCardId: 'char-node-only-adult',
          label: '普通卡仅图节点标成人',
          type: 'character',
          locked: false,
        },
      ],
      edges: [
        {
          id: 'e-ab-mixed',
          from: 'n-a',
          to: 'n-b',
          relationType: 'alliance',
          label: '公开同盟 <!-- ADULT_ONLY -->成人补充<!-- /ADULT_ONLY -->',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'e-a-camel',
          from: 'n-a',
          to: 'n-adult-camel',
          relationType: 'romance',
          label: '绯红私约',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'e-b-cat',
          from: 'n-b',
          to: 'n-adult-cat',
          relationType: 'secret',
          label: '暗线契约',
          locked: false,
          sourceRefs: [],
        },
        ...(opts.includePureAdultEdgeBetweenPublicNodes
          ? [
              {
                id: 'e-ab-pure-adult',
                from: 'n-a',
                to: 'n-b',
                relationType: 'custom' as const,
                label: '[adult_only] 纯成人秘密连线',
                locked: false,
                sourceRefs: [],
              },
              {
                id: 'e-ab-raw-adult-flag',
                from: 'n-b',
                to: 'n-a',
                relationType: 'custom' as const,
                label: '看似普通但原始标成人的边',
                locked: false,
                sourceRefs: [],
              },
              {
                id: 'e-ab-adult-perspective',
                from: 'n-a',
                to: 'n-b',
                relationType: 'custom' as const,
                label: '成人角色视角下的公开连线',
                perspectiveCardId: 'char-adult-camel',
                locked: false,
                sourceRefs: [],
              },
              {
                id: 'e-ab-raw-adult-tag',
                from: 'n-b',
                to: 'n-a',
                relationType: 'custom' as const,
                label: '原始边带 adult_only 标签',
                locked: false,
                sourceRefs: [],
              },
            ]
          : []),
      ],
    },
    episode_outlines: [{ id: 'ep-1', index: 0, title: '第一章' }],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          sections: [{ id: 's-0', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        },
      ],
    },
  });

  const doc = opts.upgradeNarrativeDomain ? migrateNarrativeDomainProject(baseDoc) : baseDoc;
  saveProject(projectDir, doc);

  const ensured = ensureProject({
    ...(opts.forcedProjectId ? { projectId: opts.forcedProjectId } : {}),
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: projectDir,
  });
  const projectId = getProject(path.resolve(projectDir))?.projectId ?? ensured.projectId;

  // Inject pre-Zod raw adult markers directly into project.yaml so we explicitly verify
  // that Zod stripping in assetCardsSchema / relationshipGraphSchema does NOT bypass filtering!
  const yamlPath = path.join(projectDir, 'project.yaml');
  const rawYaml = yaml.parse(readFileSync(yamlPath, 'utf8')) as Record<string, unknown>;
  const rawMeta = (rawYaml.meta ?? {}) as Record<string, unknown>;
  rawMeta.project_id = projectId;
  const rawCards = (rawYaml.asset_cards ?? []) as Array<Record<string, unknown>>;
  for (const card of rawCards) {
    if (card.id === 'char-adult-camel') card.adultOnly = true;
    if (card.id === 'char-adult-scope') card.ratingScope = 'adult_only';
    if (card.id === 'char-adult-dist') card.distributionMode = 'internal_unlocked';
    if (card.id === 'char-adult-cr-obj') card.content_rating = { r18: true };
  }
  const rawGraph = (rawYaml.relationship_graph ?? {}) as Record<string, unknown>;
  const rawLayout = (rawGraph.layout as Record<string, unknown> | undefined)?.characterGraph as
    | Record<string, unknown>
    | undefined;
  if (rawLayout) rawLayout.projectId = projectId;
  const rawNodes = (rawGraph.nodes ?? []) as Array<Record<string, unknown>>;
  for (const node of rawNodes) {
    if (node.id === 'n-node-only-adult') node.adultOnly = true;
  }
  const rawEdges = (rawGraph.edges ?? []) as Array<Record<string, unknown>>;
  for (const edge of rawEdges) {
    if (edge.id === 'e-ab-raw-adult-flag') edge.adultOnly = true;
    if (edge.id === 'e-ab-raw-adult-tag') edge.tags = ['adult_only'];
  }
  writeFileSync(yamlPath, yaml.stringify(rawYaml), 'utf8');
  writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), '第一章正文。', 'utf8');

  if (doc.relationship_graph && projectId !== '00000') {
    reindexRelationGraph(relationshipGraphSchema.parse(rawGraph), projectId);
  }

  return { projectDir, projectId, doc };
}

function buildAuthorHost(
  projectDir: string,
  doc: ReturnType<typeof projectDocumentSchema.parse>,
): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'round19-session',
    originalRequestId: 'round19-req',
    targetEpisodeId: 'ep-1',
    episodeOutlines: doc.episode_outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    characterSubjects: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'round19-fixture' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  return {
    projectDir,
    sessionId: 'round19-session',
    params: {},
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: async () => undefined,
  };
}

afterEach(() => {
  closeAllDbs();
  closeDb();
  resetSqliteVecState();
});

afterAll(() => {
  closeAllDbs();
  closeDb();
  for (const dir of createdDirs) {
    rmBestEffort(dir);
  }
});

describe.skipIf(!sqliteUsable)(
  'Round 19 Macro P1-2: characterGraph read surfaces & card-relations:read dual-track isolation',
  () => {
    it('filters all adult card markers (incl. content_rating.r18, adult_only tag, node-only adult), dangling/adult/perspective edges, and keeps non-sandbox query complete when !allowAdult', async () => {
      const homeDir = setupHome('r19-cg-allages');
      const { projectDir, projectId, doc } = createGraphProjectFixture(homeDir, 'book-public', {
        profile: 'public_serialized',
        includePureAdultEdgeBetweenPublicNodes: true,
      });
      const host = buildAuthorHost(projectDir, doc);

      // 1. openCharacterGraphContext directly (node-only adult card char-node-only-adult MUST also be removed from cards)
      const opened = await openCharacterGraphContext(
        projectId,
        'authored',
        host,
        new GraphWorkBudget(1200, host.abort),
      );
      expect(opened.cards.map((c) => c.id)).toEqual(['char-a', 'char-b']);
      expect(opened.graph?.nodes.map((n) => n.id)).toEqual(['n-a', 'n-b']);
      expect(opened.graph?.edges.map((e) => e.id)).toEqual(['e-ab-mixed']);
      expect(opened.graph?.edges[0]?.label).toBe('公开同盟');
      expect(opened.excludedEdgeIds.has('e-ab-pure-adult')).toBe(true);
      expect(opened.excludedEdgeIds.has('e-ab-raw-adult-flag')).toBe(true);
      expect(opened.excludedEdgeIds.has('e-ab-adult-perspective')).toBe(true);
      expect(opened.excludedEdgeIds.has('e-ab-raw-adult-tag')).toBe(true);
      const cgLayout = opened.graph?.layout?.characterGraph as {
        positions: Record<string, unknown>;
        collapsedNodeIds: string[];
        hiddenNodeIds: string[];
      };
      expect(Object.keys(cgLayout.positions)).toEqual(['n-a']);
      expect(cgLayout.collapsedNodeIds).toEqual([]);
      expect(cgLayout.hiddenNodeIds).toEqual([]);

      // openDualTrackGraphContext also drops node-only adult card & content_rating.r18 / tags:['adult_only'] cards
      const dualCtx = openDualTrackGraphContext({ projectPath: projectDir, viewMode: 'authored' });
      expect([...dualCtx.actorsById.keys()]).toEqual(['char-a', 'char-b']);
      expect(dualCtx.adultActorIds.has('char-node-only-adult')).toBe(true);
      expect(dualCtx.adultActorIds.has('char-adult-cr-obj')).toBe(true);
      expect(dualCtx.adultActorIds.has('char-adult-tag-str')).toBe(true);

      // 2. readCharacterGraphCharacters (character-graph:read-characters) — char-node-only-adult NOT leaked in unmappedCharacters
      const nativeHost = { resolveHost: async () => host };
      const choices = await readCharacterGraphCharacters(nativeHost, opened.context, {
        signal: host.abort,
      });
      expect(choices.characters.map((c) => c.card.id)).toEqual(['char-a', 'char-b']);
      expect(choices.unmappedCharacters).toEqual([]);

      // 3. producer.query (character-graph:query) — MUST NOT throw authored-index-basis-missing or degrade completeness to partial
      const producer = createCharacterGraphProducer(nativeHost);
      const req: GraphRequest = {
        requestId: 'r19-q-1',
        context: opened.context,
        focusNodeIds: ['n-a'],
        direction: 'both',
        budget: { ...CHARACTER_GRAPH_LIMITS },
      };
      const queryRes = await producer.query(req, { signal: host.abort });
      expect(queryRes.completeness).toBe('complete');
      expect(
        queryRes.diagnostics.some((d) => d.code === 'authored-local-materialization-incomplete'),
      ).toBe(false);
      expect(queryRes.nodes.map((n) => n.assetCardId).sort()).toEqual(['char-a', 'char-b']);
      expect(queryRes.edges.map((e) => e.id)).toEqual(['e-ab-mixed']);
      expect(queryRes.edges[0]?.label).toBe('公开同盟');
      expect(JSON.stringify(queryRes)).not.toContain('成人补充');
      expect(JSON.stringify(queryRes)).not.toContain('绯红夫人');
      expect(JSON.stringify(queryRes)).not.toContain('秘境司祭');
      expect(JSON.stringify(queryRes)).not.toContain('红月女爵');
      expect(JSON.stringify(queryRes)).not.toContain('魅影侍从');
      expect(JSON.stringify(queryRes)).not.toContain('普通卡仅图节点标成人');
      expect(JSON.stringify(queryRes)).not.toContain('成人角色视角下的公开连线');

      // Adult anchor query is rejected fail-closed
      await expect(
        producer.query(
          { ...req, requestId: 'r19-q-adult', focusNodeIds: ['n-adult-camel'] },
          { signal: host.abort },
        ),
      ).rejects.toThrow('authored-focus-unavailable');
      await expect(
        producer.query(
          { ...req, requestId: 'r19-q-cat', focusNodeIds: ['n-adult-cat'] },
          { signal: host.abort },
        ),
      ).rejects.toThrow('authored-focus-unavailable');
      await expect(
        producer.query(
          { ...req, requestId: 'r19-q-node-adult', focusNodeIds: ['n-node-only-adult'] },
          { signal: host.abort },
        ),
      ).rejects.toThrow('authored-focus-unavailable');
    });

    it('enforces !allowAdult in 00000 showcase sandbox even when writing-rules claims adult_native_r18, including pure-adult edges', async () => {
      const homeDir = setupHome('r19-cg-sandbox');
      const { projectDir, projectId, doc } = createGraphProjectFixture(homeDir, 'book-00000', {
        profile: 'adult_native_r18',
        forcedProjectId: '00000',
        includePureAdultEdgeBetweenPublicNodes: true,
      });
      expect(projectId).toBe('00000');
      const host = buildAuthorHost(projectDir, doc);

      const opened = await openCharacterGraphContext(
        '00000',
        'authored',
        host,
        new GraphWorkBudget(1200, host.abort),
      );
      expect(opened.cards.map((c) => c.id)).toEqual(['char-a', 'char-b']);
      expect(opened.graph?.nodes.map((n) => n.id)).toEqual(['n-a', 'n-b']);
      expect(opened.graph?.edges.map((e) => e.id)).toEqual(['e-ab-mixed']);
      expect(opened.graph?.edges[0]?.label).toBe('公开同盟');

      // Sandbox traversal reads current.graph directly without SQLite relation index
      const producer = createCharacterGraphProducer({ resolveHost: async () => host });
      const res = await producer.query(
        {
          requestId: 'r19-sandbox-q',
          context: opened.context,
          focusNodeIds: ['n-a'],
          direction: 'both',
          budget: { ...CHARACTER_GRAPH_LIMITS },
        },
        { signal: host.abort },
      );
      expect(res.nodes.map((n) => n.id).sort()).toEqual(['n-a', 'n-b']);
      expect(res.edges.map((e) => e.id)).toEqual(['e-ab-mixed']);
      expect(res.edges[0]?.label).toBe('公开同盟');
    });

    it('preserves full cards, adult nodes, and unpruned edges on adult_native_r18 track (allowAdult === true)', async () => {
      const homeDir = setupHome('r19-cg-adult');
      const { projectDir, projectId, doc } = createGraphProjectFixture(homeDir, 'book-adult', {
        profile: 'adult_native_r18',
        includePureAdultEdgeBetweenPublicNodes: false,
      });
      const host = buildAuthorHost(projectDir, doc);

      const opened = await openCharacterGraphContext(
        projectId,
        'authored',
        host,
        new GraphWorkBudget(1200, host.abort),
      );
      expect(opened.cards).toHaveLength(10);
      expect(opened.graph?.nodes).toHaveLength(10);
      expect(opened.graph?.edges.map((e) => e.id).sort()).toEqual([
        'e-a-camel',
        'e-ab-mixed',
        'e-b-cat',
      ]);
      expect(opened.graph?.edges.find((e) => e.id === 'e-ab-mixed')?.label).toContain('成人补充');

      const nativeHost = { resolveHost: async () => host };
      const choices = await readCharacterGraphCharacters(nativeHost, opened.context, {
        signal: host.abort,
      });
      expect(choices.characters).toHaveLength(10);

      const producer = createCharacterGraphProducer(nativeHost);
      const res = await producer.query(
        {
          requestId: 'r19-adult-q',
          context: opened.context,
          focusNodeIds: ['n-a'],
          direction: 'both',
          budget: { ...CHARACTER_GRAPH_LIMITS },
        },
        { signal: host.abort },
      );
      expect(res.nodes.map((n) => n.assetCardId)).toEqual(
        expect.arrayContaining(['char-a', 'char-b', 'char-adult-camel', 'char-adult-cat']),
      );
      expect(res.edges.map((e) => e.id)).toEqual(
        expect.arrayContaining(['e-ab-mixed', 'e-a-camel', 'e-b-cat']),
      );
    });

    it('filters adult cards/nodes/edges in createCardRelationsPort.read when !allowAdult (public_serialized & 00000) and keeps all when allowAdult === true', async () => {
      const makeOwner = (context: GraphContext): NativeCharacterGraphOwner => ({
        assertCurrent: async () => undefined,
        resolveContext: async () => context,
        inspectAuthority: async () => ({ kind: 'user', actionId: 'a1' }),
        run: async () => undefined,
        qualifyOriginalInTx: () => ({ kind: 'user', actionId: 'a1' }),
        assertNotStartedInTx: () => undefined,
      });

      // 1. All-ages public_serialized -> filters all 5 adult card variants + raw adult edge + pure adult-text edge
      const homePublic = setupHome('r19-cardrel-pub');
      const pub = createGraphProjectFixture(homePublic, 'cardrel-pub', {
        profile: 'public_serialized',
        upgradeNarrativeDomain: true,
        includePureAdultEdgeBetweenPublicNodes: true,
      });
      const pubHost = buildAuthorHost(pub.projectDir, pub.doc);
      const pubCtx = (
        await openCharacterGraphContext(
          pub.projectId,
          'authored',
          pubHost,
          new GraphWorkBudget(1200, pubHost.abort),
        )
      ).context;
      const pubRead = await createCardRelationsPort(makeOwner(pubCtx)).read(pub.projectId);
      expect(pubRead.status).toBe('ready');
      if (pubRead.status !== 'ready') throw new Error('expected ready');
      expect(pubRead.cards.map((c) => c.id)).toEqual(['char-a', 'char-b']);
      expect(pubRead.graph.nodes.map((n) => n.id)).toEqual(['n-a', 'n-b']);
      expect(pubRead.graph.edges.map((e) => e.id)).toEqual(['e-ab-mixed']);
      expect(pubRead.graph.edges[0]?.label).toBe('公开同盟');

      // 2. 00000 sandbox even with adult_native_r18 rules -> still filtered
      closeAllDbs();
      closeDb();
      const homeSandbox = setupHome('r19-cardrel-00000');
      const sb = createGraphProjectFixture(homeSandbox, 'cardrel-00000', {
        profile: 'adult_native_r18',
        forcedProjectId: '00000',
        upgradeNarrativeDomain: true,
        includePureAdultEdgeBetweenPublicNodes: true,
      });
      const sbHost = buildAuthorHost(sb.projectDir, sb.doc);
      const sbCtx = (
        await openCharacterGraphContext(
          '00000',
          'authored',
          sbHost,
          new GraphWorkBudget(1200, sbHost.abort),
        )
      ).context;
      const sbRead = await createCardRelationsPort(makeOwner(sbCtx)).read('00000');
      expect(sbRead.status).toBe('ready');
      if (sbRead.status !== 'ready') throw new Error('expected ready');
      expect(sbRead.cards.map((c) => c.id)).toEqual(['char-a', 'char-b']);
      expect(sbRead.graph.nodes.map((n) => n.id)).toEqual(['n-a', 'n-b']);
      expect(sbRead.graph.edges.map((e) => e.id)).toEqual(['e-ab-mixed']);

      // 3. Adult native R18 track -> full unfiltered return
      closeAllDbs();
      closeDb();
      const homeAdult = setupHome('r19-cardrel-r18');
      const r18 = createGraphProjectFixture(homeAdult, 'cardrel-r18', {
        profile: 'adult_native_r18',
        upgradeNarrativeDomain: true,
        includePureAdultEdgeBetweenPublicNodes: true,
      });
      const r18Host = buildAuthorHost(r18.projectDir, r18.doc);
      const r18Ctx = (
        await openCharacterGraphContext(
          r18.projectId,
          'authored',
          r18Host,
          new GraphWorkBudget(1200, r18Host.abort),
        )
      ).context;
      const r18Read = await createCardRelationsPort(makeOwner(r18Ctx)).read(r18.projectId);
      expect(r18Read.status).toBe('ready');
      if (r18Read.status !== 'ready') throw new Error('expected ready');
      expect(r18Read.cards).toHaveLength(10);
      expect(r18Read.graph.nodes).toHaveLength(10);
      expect(r18Read.graph.edges).toHaveLength(7);
      expect(r18Read.graph.edges.find((e) => e.id === 'e-ab-mixed')?.label).toContain('成人补充');
    });
  },
);

describe.skipIf(!sqliteUsable)(
  'Round 19 Macro P2-1: StoryGraph three-way materialization full isAdultOnlyAssetCard + resolveAssetCardRatingScope classification',
  () => {
    it('classifies camelCase adultOnly, R18/adult_only tags, content_rating.r18 object, distributionMode internal_unlocked, and adult customCategories as adult_only in project_graph_nodes & project_story_graph_edges', () => {
      const homeDir = setupHome('r19-storygraph');
      const projectDir = path.join(homeDir, 'sg-book');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      writeAdultCustomCategorySchema(projectDir, 'r18_lore', 'lore');

      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        yaml.stringify({
          meta: { id: 'sg-work-1', name: 'StoryGraph 双轨测试' },
          chapters: [{ id: 'ch-1', sort_order: 0 }],
          asset_cards: [
            {
              id: 'ent-general',
              type: 'prop',
              name: '青铜古剑',
              aliases: ['古剑'],
              tags: ['武器'],
            },
            { id: 'ent-camel', type: 'character', name: '绯红禁术', adultOnly: true, tags: [] },
            { id: 'ent-r18-tag', type: 'character', name: '夜魅魔女', tags: ['R18'] },
            {
              id: 'ent-dist',
              type: 'lore',
              name: '暗阁秘卷',
              distributionMode: 'internal_unlocked',
              tags: [],
            },
            {
              id: 'ent-customcat',
              type: 'lore',
              name: '禁域契约',
              customCategory: 'r18_lore',
              tags: [],
            },
            {
              id: 'ent-cr-obj',
              type: 'character',
              name: '红月女爵',
              content_rating: { r18: true },
              tags: [],
            },
            { id: 'ent-tag-adultonly', type: 'lore', name: '魅影残章', tags: ['adult_only'] },
          ],
        }),
        'utf8',
      );

      // Direct unit check on loadAssetCardEntitiesSafe
      const loaded = loadAssetCardEntitiesSafe(projectDir);
      const scopeById = new Map(loaded.map((e) => [e.id, e.ratingScope]));
      expect(scopeById.get('ent-general')).toBe('general');
      expect(scopeById.get('ent-camel')).toBe('adult_only');
      expect(scopeById.get('ent-r18-tag')).toBe('adult_only');
      expect(scopeById.get('ent-dist')).toBe('adult_only');
      expect(scopeById.get('ent-customcat')).toBe('adult_only');
      expect(scopeById.get('ent-cr-obj')).toBe('adult_only');
      expect(scopeById.get('ent-tag-adultonly')).toBe('adult_only');

      // End-to-end DB materialization via materializeStoryGraphFromProjectDb
      const db = openProjectSqliteDatabase(projectDir);
      const projectId = 'sg_proj_1';
      const now = Date.now();
      db.prepare(
        `INSERT INTO derived_index_files (project_id, generation_id, file_rel_path, chapter_id, rating_scope, content_hash, size_bytes, mtime_ms, updated_at_ms)
       VALUES (?, 1, 'chapters/ch-1.md', 'ch-1', 'general', 'h1', 128, ?, ?)`,
      ).run(projectId, now, now);
      db.prepare(
        `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES (?, ?, 1, 'chapters/ch-1.md', 'ch-1', 0, 0, 120, 'chash1', 'none', 'general', ?, NULL, 0, ?)`,
      ).run(
        'ch-1#0',
        projectId,
        '主角拔出青铜古剑，面对绯红禁术、夜魅魔女、暗阁秘卷、禁域契约、红月女爵与魅影残章。',
        now,
      );

      materializeStoryGraphFromProjectDb({
        db,
        projectDir,
        projectId,
        generationId: 1,
        nextGraphGeneration: 1,
        dirtyUnits: 1,
        totalUnits: 1,
        signal: new AbortController().signal,
      });

      const fullSnapshot = loadPrunedStoryGraphFromDb(db, {
        projectId,
        graphGeneration: 1,
        chapterTimeHorizon: 1,
        targetTrack: 'adult_only',
      });
      const nodeScope = new Map(fullSnapshot.nodes.map((n) => [n.nodeId, n.ratingScope]));
      expect(nodeScope.get('file:chapters/ch-1.md')).toBe('general');
      expect(nodeScope.get('entity:ent-general')).toBe('general');
      expect(nodeScope.get('entity:ent-camel')).toBe('adult_only');
      expect(nodeScope.get('entity:ent-r18-tag')).toBe('adult_only');
      expect(nodeScope.get('entity:ent-dist')).toBe('adult_only');
      expect(nodeScope.get('entity:ent-customcat')).toBe('adult_only');
      expect(nodeScope.get('entity:ent-cr-obj')).toBe('adult_only');
      expect(nodeScope.get('entity:ent-tag-adultonly')).toBe('adult_only');

      const adultEntityNodes = new Set([
        'entity:ent-camel',
        'entity:ent-r18-tag',
        'entity:ent-dist',
        'entity:ent-customcat',
        'entity:ent-cr-obj',
        'entity:ent-tag-adultonly',
      ]);
      for (const edge of fullSnapshot.edges) {
        const touchesAdult =
          adultEntityNodes.has(edge.srcNodeId) || adultEntityNodes.has(edge.tgtNodeId);
        if (touchesAdult) {
          expect(edge.ratingScope).toBe('adult_only');
        } else {
          expect(edge.ratingScope).toBe('general');
        }
      }

      // All-ages DB load omits all 4 adult entities & their edges completely
      const allAgesSnapshot = loadPrunedStoryGraphFromDb(db, {
        projectId,
        graphGeneration: 1,
        chapterTimeHorizon: 1,
        targetTrack: 'all_ages',
      });
      expect(allAgesSnapshot.nodes.map((n) => n.nodeId).sort()).toEqual([
        'entity:ent-general',
        'file:chapters/ch-1.md',
      ]);
      expect(allAgesSnapshot.edges.every((e) => e.ratingScope === 'general')).toBe(true);

      // All-ages 2-hop diffusion from general seed NEVER activates any adult entity
      const allAgesDiff = diffuseStoryGraph(fullSnapshot.nodes, fullSnapshot.edges, {
        seedNodeIds: ['entity:ent-general'],
        chapterTimeHorizon: 1,
        targetTrack: 'all_ages',
      });
      const allAgesActivatedIds = new Set(allAgesDiff.activatedNodes.map((n) => n.nodeId));
      expect(allAgesActivatedIds.has('file:chapters/ch-1.md')).toBe(true);
      for (const adultId of adultEntityNodes) {
        expect(allAgesActivatedIds.has(adultId)).toBe(false);
      }

      // Adult track diffusion DOES allow reaching all 4 adult entities
      const adultDiff = diffuseStoryGraph(fullSnapshot.nodes, fullSnapshot.edges, {
        seedNodeIds: ['entity:ent-general'],
        chapterTimeHorizon: 1,
        targetTrack: 'adult_only',
      });
      const adultActivatedIds = new Set(adultDiff.activatedNodes.map((n) => n.nodeId));
      for (const adultId of adultEntityNodes) {
        expect(adultActivatedIds.has(adultId)).toBe(true);
      }
    });
  },
);
