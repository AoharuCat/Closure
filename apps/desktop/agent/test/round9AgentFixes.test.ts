import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  WORKSPACE_DIRECTORY_NAME,
  assetCardsSchema,
  relationshipGraphSchema,
  type AssetCard,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { storySyncApplyRequestSchema } from '@closure/shared-contracts/server';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import {
  buildCompactStorySyncTopLevelArtifact,
  makeStableCompactCardId,
  mapCompactEntityTypeToAssetCardType,
  mapCompactRelationToRelationType,
} from '../src/nodes/compactChapterChain';
import { buildCompactPostWriteNodes } from '../src/nodes/postWriteCompactPipeline';
import {
  buildExtractionSegment,
  createStandardChapterChainNodes,
} from '../src/nodes/chapter-chain';
import { loadChainProjectInput } from '../src/tool/write-chapter';
import { summarizeRunSnapshot } from '../src/runtime/chainRunner';
import {
  closeDb,
  closeProjectSessionDb,
  getSessionIndexHealth,
  listSessions,
  loadContinuationById,
  loadContinuations,
  loadMessagesFromFile,
  loadSessionMeta,
  persistSession,
} from '../src/agent/persistence';
import { parseToolCallArguments } from '../src/gateway/arguments';
import {
  projectStorySyncPatches,
  type CreativeFieldPatch,
} from '../../client/shell/main/ipc/toolHandlers/storySyncHandlers';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRun(projectPath: string, artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run_round9',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function makeSession(projectPath: string): SessionState {
  return {
    id: 'sess_round9',
    agentName: 'chapter-chain',
    projectPath,
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    closeDb(dir);
    rmBestEffort(dir);
  }
});

describe('Round 9 Agent Core Fixes', () => {
  describe('[Micro P1-1] Compact 8-step chain story.sync patch contract & real fieldVersion', () => {
    it('emits per-card asset_cards patches + merged relationship_graph with real fieldVersion accepted by storySyncHandlers without skips', () => {
      const existingCards: AssetCard[] = [
        {
          id: 'char-linzhou',
          type: 'character',
          name: '林舟',
          summary: '青云宗弟子',
          locked: true,
          lockScope: 'core_identity',
          tags: ['主角'],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
        {
          id: 'loc-cangshu',
          type: 'location',
          name: '藏书阁',
          summary: '宗门典籍所在',
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ];
      const existingGraph: RelationshipGraph = {
        nodes: [
          {
            id: 'node-linzhou-existing',
            assetCardId: 'char-linzhou',
            label: '林舟',
            type: 'character',
            locked: false,
          },
          {
            id: 'node-suqing-existing',
            assetCardId: 'char-suqing',
            label: '苏清',
            type: 'character',
            locked: false,
          },
        ],
        edges: [
          {
            id: 'edge-existing-ally',
            from: 'node-linzhou-existing',
            to: 'node-suqing-existing',
            relationType: 'alliance',
            label: '同门盟友',
            sourceRefs: [],
            locked: true,
          },
        ],
        layout: { zoom: 1.25 },
        version: 3,
        updatedBy: 'user',
      };

      const rawStorySync = {
        chapterId: 'ep-10',
        summary: '林舟潜入藏书阁遭遇守阁老者并结识玄机阁秘辛。',
        entityCandidates: [
          { name: '林舟', type: 'character', summary: '夜探藏书阁习得残卷心法' },
          { name: '守阁老者', type: 'character', summary: '守护禁卷的神秘高手' },
          { name: '玄机阁', type: 'faction', summary: '暗中操控古卷流向的隐秘组织' },
          { name: '青铜密印', type: 'item', summary: '开启地宫石门的机关信物' },
          { name: '逆灵潮汐', type: 'concept', summary: '每十年爆发一次的灵脉倒流现象' },
        ],
        relationshipChanges: [
          { from: '林舟', to: '守阁老者', relation: '师徒', changeSummary: '老者暗中指点剑意' },
          { from: '守阁老者', to: '玄机阁', relation: '敌对', changeSummary: '决裂叛出多年' },
          { from: '林舟', to: '苏清', relation: '同盟', changeSummary: '不应覆盖已锁边' },
        ],
      };

      const built = buildCompactStorySyncTopLevelArtifact({
        runId: 'run_r9_1',
        rawStorySync,
        fallbackTitle: '第十章',
        fieldVersions: { asset_cards: 5, relationship_graph: 3 },
        existingAssetCards: existingCards,
        existingRelationshipGraph: existingGraph,
      });

      const patches = built.patches as CreativeFieldPatch[];
      // 5 entity candidates (1 existing update + 4 new cards) + 1 relationship_graph patch = 6 patches
      expect(patches).toHaveLength(6);

      // Must pass shared-contracts storySyncApplyRequestSchema
      const reqValidation = storySyncApplyRequestSchema.safeParse({
        runId: built.runId,
        patches,
      });
      expect(reqValidation.success).toBe(true);

      const cardPatches = patches.filter((p) => p.field === 'asset_cards');
      expect(cardPatches).toHaveLength(5);
      for (const p of cardPatches) {
        expect(p.action).toBe('merge');
        expect(p.fieldVersion).toBe(5);
        const data = p.data as Record<string, unknown>;
        expect(data).not.toHaveProperty('candidates');
        expect(typeof data.id).toBe('string');
        expect((data.id as string).length).toBeGreaterThan(0);
      }

      // Existing core_identity-locked card patch reuses exact id and does not resend protected `name`
      const linzhouPatch = cardPatches.find(
        (p) => (p.data as Record<string, unknown>).id === 'char-linzhou',
      );
      expect(linzhouPatch?.data).toEqual({ id: 'char-linzhou', summary: '夜探藏书阁习得残卷心法' });

      // Mapped entity types satisfy assetCardTypeSchema (faction -> organization, item -> prop, concept -> lore)
      expect(mapCompactEntityTypeToAssetCardType('faction')).toBe('organization');
      expect(mapCompactEntityTypeToAssetCardType('item')).toBe('prop');
      expect(mapCompactEntityTypeToAssetCardType('concept')).toBe('lore');
      expect(mapCompactRelationToRelationType('师徒')).toBe('mentor');
      expect(mapCompactRelationToRelationType('敌对')).toBe('rivalry');

      const graphPatch = patches.find((p) => p.field === 'relationship_graph');
      expect(graphPatch).toBeDefined();
      expect(graphPatch!.fieldVersion).toBe(3);
      const graphData = graphPatch!.data as Record<string, unknown>;
      expect(graphData).not.toHaveProperty('changes');
      expect(Array.isArray(graphData.nodes)).toBe(true);
      expect(Array.isArray(graphData.edges)).toBe(true);

      // End-to-end verification with REAL storySyncHandlers.projectStorySyncPatches!
      const workingDoc: Record<string, unknown> = {
        meta: { name: '测试书' },
        asset_cards: structuredClone(existingCards),
        relationship_graph: structuredClone(existingGraph),
        field_metadata: {
          asset_cards: { version: 5, source: 'user', locked: false, dependsOn: [], stale: false },
          relationship_graph: {
            version: 3,
            source: 'user',
            locked: false,
            dependsOn: [],
            stale: false,
          },
        },
      };
      const projected = projectStorySyncPatches(workingDoc, patches, '第 10 章 story-sync 提取');
      expect(projected.skipped).toEqual([]);
      expect(projected.envelopes).toHaveLength(2);

      const cardsEnvelope = projected.envelopes.find((e) => e.field === 'asset_cards')!;
      expect(cardsEnvelope.fieldVersion).toBe(6);
      const validatedCards = assetCardsSchema.parse(cardsEnvelope.data);
      // 2 existing + 4 new = 6 cards total
      expect(validatedCards).toHaveLength(6);
      expect(validatedCards.find((c) => c.id === 'char-linzhou')?.summary).toBe(
        '夜探藏书阁习得残卷心法',
      );
      expect(validatedCards.find((c) => c.name === '守阁老者')?.type).toBe('character');
      expect(validatedCards.find((c) => c.name === '玄机阁')?.type).toBe('organization');
      expect(validatedCards.find((c) => c.name === '青铜密印')?.type).toBe('prop');
      expect(validatedCards.find((c) => c.name === '逆灵潮汐')?.type).toBe('lore');

      const graphEnvelope = projected.envelopes.find((e) => e.field === 'relationship_graph')!;
      expect(graphEnvelope.fieldVersion).toBe(4);
      const validatedGraph = relationshipGraphSchema.parse(graphEnvelope.data);
      // Prior layout preserved via shallow doc merge, prior nodes/edges preserved, locked edge untouched!
      expect(validatedGraph.layout).toEqual({ zoom: 1.25 });
      expect(validatedGraph.edges.find((e) => e.id === 'edge-existing-ally')?.label).toBe(
        '同门盟友',
      );
      expect(validatedGraph.edges).toHaveLength(3); // 1 existing + 2 new
      const elderCardId = makeStableCompactCardId('character', '守阁老者');
      const elderNode = validatedGraph.nodes.find((n) => n.assetCardId === elderCardId);
      expect(elderNode).toBeDefined();
      const mentorEdge = validatedGraph.edges.find(
        (e) =>
          e.from === 'node-linzhou-existing' &&
          e.to === elderNode!.id &&
          e.relationType === 'mentor',
      );
      expect(mentorEdge).toBeDefined();

      // Deterministic stability across re-runs
      const rebuilt = buildCompactStorySyncTopLevelArtifact({
        runId: 'run_r9_1',
        rawStorySync,
        fallbackTitle: '第十章',
        fieldVersions: { asset_cards: 5, relationship_graph: 3 },
        existingAssetCards: existingCards,
        existingRelationshipGraph: existingGraph,
      });
      expect(rebuilt.patches).toEqual(built.patches);
    });

    it('post-write-settle reads real field_metadata/cards/graph from disk project.yaml and passes storySyncHandlers', async () => {
      const projectDir = createTempDir('round9-compact-proj-');
      const projectDoc = {
        meta: { name: '青云录', version: 2 },
        asset_cards: [
          {
            id: 'char-linzhou',
            type: 'character',
            name: '林舟',
            summary: '青云宗外门弟子',
            tags: [],
            relationships: [],
            sourceRefs: [],
            status: 'active',
          },
        ],
        relationship_graph: {
          nodes: [
            {
              id: 'n-linzhou',
              assetCardId: 'char-linzhou',
              label: '林舟',
              type: 'character',
              locked: false,
            },
          ],
          edges: [],
          version: 4,
          updatedBy: 'user',
        },
        field_metadata: {
          asset_cards: { version: 7, source: 'user', locked: false, dependsOn: [], stale: false },
          relationship_graph: {
            version: 4,
            source: 'user',
            locked: false,
            dependsOn: [],
            stale: false,
          },
        },
      };
      fs.writeFileSync(path.join(projectDir, 'project.yaml'), yaml.stringify(projectDoc), 'utf8');

      // Verify loadChainProjectInput also extracts fieldMetadata for artifact fallback
      const loadedInput = await loadChainProjectInput(projectDir);
      expect(loadedInput?.fieldMetadata?.asset_cards?.version).toBe(7);
      expect(loadedInput?.fieldMetadata?.relationship_graph?.version).toBe(4);

      const generate = vi.fn<GenerateFn>(async (_msgs, system) => {
        if (system.includes('必成通道 #1')) {
          return {
            content: JSON.stringify({
              storyTime: 10,
              title: '密室初遇',
              synopsis: '林舟在密室结识守阁老者。',
              worldPatches: [],
              foreshadowDeltas: [],
              timelineEvents: [],
              emotionDelta: null,
              end: true,
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({
            entityCandidates: [
              { name: '守阁老者', type: 'character', summary: '隐世剑修', paragraphTag: 'P1' },
            ],
            relationshipChanges: [
              {
                from: '林舟',
                to: '守阁老者',
                relation: '试探',
                changeSummary: '剑气相试',
                paragraphTag: 'P1',
              },
            ],
            end: true,
          }),
          finishReason: 'stop',
        };
      });

      // Test via buildExtractionSegment({ compact: true, projectPath }) to verify projectPath forwarding
      const [extractDef, settleDef] = buildExtractionSegment({
        compact: true,
        projectPath: projectDir,
        llmDeps: { generate },
        writeWorldEvents: vi.fn(async () => {}),
        postWriteBudgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      });

      const run = makeRun(projectDir, {
        'draft.initial': {
          title: '第七章',
          text: '林舟推开密室石门，遇见守阁老者。',
          chapterId: 'ep-7',
        },
        chapter_brief_input: { episodeId: 'ep-7' },
        route_decision: { decision: 'accept_as_truth', reason: '终稿通过' },
      });
      const extRes = await extractDef!.node.run({ run, requirement: '写第七章' });
      run.artifacts[extRes.stateKey] = extRes.artifact;
      const setRes = await settleDef!.node.run({ run, requirement: '写第七章' });
      run.artifacts[setRes.stateKey] = setRes.artifact;

      const summary = summarizeRunSnapshot({ ...run, status: 'completed' });
      expect(summary.storySync).toBeDefined();
      const patches = summary.storySync!.patches as CreativeFieldPatch[];
      expect(patches.find((p) => p.field === 'asset_cards')?.fieldVersion).toBe(7);
      expect(patches.find((p) => p.field === 'relationship_graph')?.fieldVersion).toBe(4);

      const projected = projectStorySyncPatches(
        structuredClone(projectDoc),
        patches,
        '第 7 章 story-sync 提取',
      );
      expect(projected.skipped).toEqual([]);
      expect(projected.envelopes).toHaveLength(2);
      expect(projected.envelopes.find((e) => e.field === 'asset_cards')?.fieldVersion).toBe(8);
      expect(projected.envelopes.find((e) => e.field === 'relationship_graph')?.fieldVersion).toBe(
        5,
      );

      // Also verify createStandardChapterChainNodes({ compactMode: true }) wires projectPath through to post-write-settle
      const std = createStandardChapterChainNodes(
        generate,
        undefined,
        makeSession(projectDir),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { compactMode: true },
      );
      const stdExt = std.chain.find((n) => n.id === 'post-write-extract')!;
      const stdSet = std.chain.find((n) => n.id === 'post-write-settle')!;
      const runStd = makeRun('/non-existent-run-path', {
        'draft.initial': {
          title: '第七章',
          text: '林舟推开密室石门，遇见守阁老者。',
          chapterId: 'ep-7',
        },
        chapter_brief_input: { episodeId: 'ep-7' },
      });
      const r1 = await stdExt.node.run({ run: runStd, requirement: '' });
      runStd.artifacts[r1.stateKey] = r1.artifact;
      await stdSet.node.run({ run: runStd, requirement: '' });
      const stdSync = runStd.artifacts['story.sync'] as { patches: CreativeFieldPatch[] };
      expect(stdSync.patches.find((p) => p.field === 'asset_cards')?.fieldVersion).toBe(7);
      expect(stdSync.patches.find((p) => p.field === 'relationship_graph')?.fieldVersion).toBe(4);
    });

    it('falls back to run.artifacts field_metadata when disk project.yaml is unavailable', async () => {
      const generate = vi.fn<GenerateFn>(async (_msgs, system) => {
        if (system.includes('必成通道 #1')) {
          return {
            content: JSON.stringify({
              storyTime: 1,
              title: '无盘测试',
              synopsis: '摘要',
              worldPatches: [],
              foreshadowDeltas: [],
              timelineEvents: [],
              emotionDelta: null,
              end: true,
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({
            entityCandidates: [{ name: '白衣客', type: 'character', summary: '过客' }],
            relationshipChanges: [],
            end: true,
          }),
          finishReason: 'stop',
        };
      });
      const [extractDef, settleDef] = buildCompactPostWriteNodes({
        llmDeps: { generate },
        budgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      });
      const run = makeRun('/nonexistent/project/path', {
        'draft.initial': { title: '第一章', text: '白衣客路过长街。', chapterId: 'ep-1' },
        chapter_brief_input: { episodeId: 'ep-1' },
        field_metadata: { asset_cards: { version: 9 } },
      });
      const extRes = await extractDef!.node.run({ run, requirement: '' });
      run.artifacts[extRes.stateKey] = extRes.artifact;
      await settleDef!.node.run({ run, requirement: '' });
      const sync = run.artifacts['story.sync'] as { patches: CreativeFieldPatch[] };
      expect(sync.patches).toHaveLength(1);
      expect(sync.patches[0]!.fieldVersion).toBe(9);
    });
  });

  describe('[Micro P1-2] persistence.ts listSessions() & getDb(false) strictly read-only zero disk side effects', () => {
    it('creates no .orison directory, no index.db/WAL, and no handles when listing an empty or 00000 readonly project', () => {
      const emptyProj = createTempDir('round9-empty-proj-');
      expect(listSessions(emptyProj)).toEqual([]);
      expect(loadSessionMeta(emptyProj, 'missing')).toBeUndefined();
      expect(loadMessagesFromFile(emptyProj, 'missing')).toEqual([]);
      expect(loadContinuations(emptyProj, 'missing')).toEqual([]);
      expect(loadContinuationById(emptyProj, 'missing', 'c1')).toBeUndefined();
      expect(getSessionIndexHealth(emptyProj).health).toBe('healthy');
      expect(fs.existsSync(path.join(emptyProj, WORKSPACE_DIRECTORY_NAME))).toBe(false);
      // Closing non-existent handle is safe no-op
      expect(() => closeProjectSessionDb(emptyProj)).not.toThrow();
    });

    it('never creates index.db when .orison/sessions/ exists without index.db, and still lists JSONL/.meta.json fallback sessions', () => {
      const proj = createTempDir('round9-fallback-proj-');
      const sessionsDir = path.join(proj, WORKSPACE_DIRECTORY_NAME, 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionsDir, 'legacy-sess.meta.json'),
        JSON.stringify({
          id: 'legacy-sess',
          agentName: 'writer',
          projectPath: proj,
          status: 'idle',
          children: [],
          createdAt: 100,
          updatedAt: 200,
        }),
        'utf8',
      );

      const listed = listSessions(proj);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe('legacy-sess');
      expect(fs.existsSync(path.join(sessionsDir, 'index.db'))).toBe(false);
      expect(fs.existsSync(path.join(sessionsDir, 'index.db-wal'))).toBe(false);
      expect(fs.existsSync(path.join(sessionsDir, 'index.db-shm'))).toBe(false);
    });

    it('reads existing index.db and releases file handle cleanly via closeProjectSessionDb', () => {
      const proj = createTempDir('round9-real-db-proj-');
      persistSession(makeSession(proj), 'Persisted Title');
      closeProjectSessionDb(proj);

      const listed = listSessions(proj);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe('sess_round9');
      expect(listed[0]!.title).toBe('Persisted Title');

      // Release handle cleanly — removing directory immediately afterwards must succeed even on Windows
      closeProjectSessionDb(proj);
      fs.rmSync(proj, { recursive: true, force: true });
      expect(fs.existsSync(proj)).toBe(false);
    });
  });

  describe('[Micro P2-1] parseToolCallArguments nested JSON & string/escape-aware extraction', () => {
    it('extracts full outer object from concatenated malformed objects instead of inner nested brace', () => {
      expect(parseToolCallArguments('{}{"mode":"search","params":{"k":5}}')).toEqual({
        mode: 'search',
        params: { k: 5 },
      });
      expect(
        parseToolCallArguments(
          '{"stale":{"x":1}}{"mode":"search","params":{"k":5,"deep":{"arr":[1,2],"ok":true}}}',
        ),
      ).toEqual({
        mode: 'search',
        params: { k: 5, deep: { arr: [1, 2], ok: true } },
      });
    });

    it('respects double-quoted strings, braces inside strings, escaped quotes, and escaped backslashes', () => {
      const raw =
        '{}{"text":"hello } { \\"quoted\\" \\\\","params":{"k":5,"winPath":"C:\\\\Users\\\\a\\\\"}}';
      expect(parseToolCallArguments(raw)).toEqual({
        text: 'hello } { "quoted" \\',
        params: { k: 5, winPath: 'C:\\Users\\a\\' },
      });
    });

    it('extracts valid top-level object surrounded by garbage or followed by incomplete tail', () => {
      expect(parseToolCallArguments('prefix {"mode":"entry","filter":{"id":"c1"}} suffix')).toEqual(
        {
          mode: 'entry',
          filter: { id: 'c1' },
        },
      );
      expect(
        parseToolCallArguments('{"mode":"list","opts":{"limit":10}}{"broken": {"x":1'),
      ).toEqual({
        mode: 'list',
        opts: { limit: 10 },
      });
    });

    it('never extracts an inner sub-object from a truncated or broken outer JSON object', () => {
      expect(parseToolCallArguments('{"chapterId":"ch-1","meta":{"k":5}')).toEqual({});
      expect(parseToolCallArguments('{"outer": invalid, "inner": {"k": 5}}')).toEqual({});
      expect(parseToolCallArguments('')).toEqual({});
      expect(parseToolCallArguments('not-json')).toEqual({});
    });

    it('preserves standard JSON and double-encoded JSON string unwrapping', () => {
      expect(parseToolCallArguments('{"mode":"read","head":100}')).toEqual({
        mode: 'read',
        head: 100,
      });
      expect(parseToolCallArguments(JSON.stringify('{"mode":"search","params":{"k":5}}'))).toEqual({
        mode: 'search',
        params: { k: 5 },
      });
    });
  });
});
