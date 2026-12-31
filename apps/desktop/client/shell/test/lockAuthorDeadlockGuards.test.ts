import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROJECT_EDIT_LOCK_ERROR_CODES,
  isAssetCardLocked,
  projectDocumentSchema,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { prepareAuthorDomainField } from '@closure/storage-engine/sync/authorDomainField';
import { onFieldEdited, toggleFieldLock } from '@closure/storage-engine/sync/fieldSyncBridge';
import {
  AI_WRITE_COMMIT_MODES,
  ChapterHumanLockedError,
  assertChapterProvenanceWritable,
} from '@closure/storage-engine/fs/chapterProvenanceCasGuard';
import { isSettingWholeDocLocked, parseSettingMd } from '@closure/storage-engine/db/settingMd';
import {
  applyFieldPatchesWithSkipped,
  createEmptyProjectDocument,
  loadProject,
  saveProject,
} from '../main/sync';
import {
  planCardRelationDelta,
  planCharacterGraphCharacterAdmission,
  planCharacterGraphDelta,
  planCharacterGraphLockDelta,
} from '../main/characterGraph/commands';
import { episodeOutlinesUpdateHandler } from '../main/ipc/toolHandlers/episodeOutlinesHandlers';
import { applySettingMdActionsGuarded } from '../main/ipc/toolHandlers/settingMdSurgicalGuardBridge';
import {
  createTempLockProject,
  makeGraphWriteState,
  seedCardLockProject,
  seedEpisodeLockProject,
  seedFieldLockProject,
  seedGraphLockProject,
} from './helpers/lockMatrixFixtures';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

describe('Lock Integrity Matrix — author never self-deadlocks, AI strictly guarded by granularity', () => {
  it('Domain 1: asset_cards (core_identity / full_card / legacy status:locked + custom card-schema)', () => {
    const dir = createTempLockProject(tempDirs, 'cards');
    const { base, schemaSpec } = seedCardLockProject(dir);
    const yamlPath = path.join(dir, 'project.yaml');
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const aiMutate = (cards: unknown, reason: string) =>
      onFieldEdited(dir, 'asset_cards', cards, { source: 'agent', reason });

    // AI blocked on core field, custom locked detail, full_card, deletion, and lock tamper (0 disk writes)
    expect(() =>
      aiMutate(
        base.asset_cards!.map((c) => (c.id === 'hero-core' ? { ...c, name: '篡改名' } : c)),
        'ai-core',
      ),
    ).toThrow('project-edit/card-locked');
    expect(() =>
      aiMutate(
        base.asset_cards!.map((c) =>
          c.id === 'hero-core' ? { ...c, details: { ...c.details, bloodline: '篡改血脉' } } : c,
        ),
        'ai-custom-core',
      ),
    ).toThrow('project-edit/card-locked');
    expect(() =>
      aiMutate(
        base.asset_cards!.map((c) =>
          c.id === 'elder-full' ? { ...c, tags: ['师父', 'AI加标签'] } : c,
        ),
        'ai-full',
      ),
    ).toThrow('project-edit/card-locked');
    expect(() =>
      aiMutate(
        base.asset_cards!.map((c) => (c.id === 'hero-core' ? { ...c, locked: false } : c)),
        'ai-unlock',
      ),
    ).toThrow('project-edit/card-locked');
    expect(() =>
      aiMutate(
        base.asset_cards!.map((c) =>
          c.id === 'elder-full' ? { ...c, lockScope: 'core_identity' } : c,
        ),
        'ai-downgrade',
      ),
    ).toThrow('project-edit/card-locked');
    expect(() =>
      aiMutate(
        base.asset_cards!.filter((c) => c.id !== 'relic-legacy'),
        'ai-del-legacy',
      ),
    ).toThrow('project-edit/card-locked');
    expect(() =>
      prepareAuthorDomainField(
        base,
        'asset_cards',
        base.asset_cards!.map((c) =>
          c.id === 'hero-core' ? { ...c, name: 'story-sync篡改', tags: ['主角', '新增'] } : c,
        ),
        { actor: 'story_sync', cardSchema: schemaSpec },
      ),
    ).toThrow('project-edit/card-locked');
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);

    // AI allowed to append non-core dynamic fields on core_identity card
    aiMutate(
      base.asset_cards!.map((c) =>
        c.id === 'hero-core'
          ? { ...c, tags: ['主角', '断臂'], details: { bloodline: '玄霜', note: '北境负伤' } }
          : c,
      ),
      'ai-core-identity-dynamic-append',
    );
    const afterAi = loadProject(dir)!;
    expect(afterAi.asset_cards![0]!.tags).toEqual(['主角', '断臂']);
    expect(afterAi.asset_cards![0]!.details).toMatchObject({ bloodline: '玄霜', note: '北境负伤' });

    // Author never self-deadlocks: edits locked core fields, switches lockScope, unlocks, and deletes
    onFieldEdited(
      dir,
      'asset_cards',
      [
        {
          ...afterAi.asset_cards![0]!,
          name: '林渊（作者修订）',
          lockScope: 'full_card',
          details: { bloodline: '太阴玄霜', note: '作者改写' },
        },
        { ...afterAi.asset_cards![1]!, locked: false, lockScope: 'core_identity' },
      ],
      { source: 'user', reason: 'author-sovereignty-roundtrip' },
    );
    const afterAuthor = loadProject(dir)!;
    expect(afterAuthor.asset_cards).toHaveLength(2);
    expect(afterAuthor.asset_cards![0]!.name).toBe('林渊（作者修订）');
    expect(afterAuthor.asset_cards![0]!.lockScope).toBe('full_card');
    expect(isAssetCardLocked(afterAuthor.asset_cards![1]!)).toBe(false);

    onFieldEdited(
      dir,
      'asset_cards',
      afterAuthor.asset_cards!.map((c) =>
        c.id === 'hero-core' ? { ...c, locked: false, status: 'active' } : c,
      ),
      { source: 'user', reason: 'author-unlock-hero' },
    );
    expect(isAssetCardLocked(loadProject(dir)!.asset_cards![0]!)).toBe(false);
  });

  it('Domain 2: relationship_graph (node/edge locks, newEdge.locked=true AI refusal, set-*-lock)', () => {
    const dir = createTempLockProject(tempDirs, 'graph');
    seedGraphLockProject(dir);

    // 1. Author locks edge & node via user-only lock command
    let state = makeGraphWriteState(dir, loadProject(dir)!);
    const lockEdge = planCharacterGraphLockDelta(
      state,
      { op: 'set-edge-lock', edgeId: 'e-open', locked: true },
      { kind: 'user', actionId: 'author-lock-edge' },
    );
    onFieldEdited(dir, 'relationship_graph', lockEdge.graph, { source: 'user' });
    state = makeGraphWriteState(dir, loadProject(dir)!);
    expect(state.graph.edges[0]!.locked).toBe(true);

    const lockNode = planCharacterGraphLockDelta(
      state,
      { op: 'set-node-lock', nodeId: 'n-peer', locked: true },
      { kind: 'user', actionId: 'author-lock-node' },
    );
    onFieldEdited(dir, 'relationship_graph', lockNode.graph, { source: 'user' });
    state = makeGraphWriteState(dir, loadProject(dir)!);
    expect(state.graph.nodes[2]!.locked).toBe(true);

    // 2. AI cannot call set-*-lock, unlock, or add a new edge with locked: true
    expect(() =>
      planCharacterGraphLockDelta(
        state,
        { op: 'set-edge-lock', edgeId: 'e-open', locked: false },
        { kind: 'ai-execution', grantId: 'g-1' },
      ),
    ).toThrow('lock-mutation-requires-user');
    expect(() =>
      prepareAuthorDomainField(
        state.document,
        'relationship_graph',
        { ...state.graph, edges: state.graph.edges.map((e) => ({ ...e, locked: false })) },
        { actor: 'agent_tool' },
      ),
    ).toThrow('project-edit/relation-edge-locked');
    expect(() =>
      prepareAuthorDomainField(
        state.document,
        'relationship_graph',
        {
          ...state.graph,
          edges: [
            ...state.graph.edges,
            {
              id: 'e-ai-self-lock',
              from: 'n-core',
              to: 'n-peer',
              relationType: 'alliance',
              locked: true,
              sourceRefs: [],
            },
          ],
        },
        { actor: 'agent_tool' },
      ),
    ).toThrow('project-edit/relation-edge-locked');
    expect(() =>
      prepareAuthorDomainField(
        state.document,
        'relationship_graph',
        {
          ...state.graph,
          nodes: state.graph.nodes.map((n) => (n.id === 'n-peer' ? { ...n, locked: false } : n)),
        },
        { actor: 'agent_tool' },
      ),
    ).toThrow('project-edit/relation-endpoint-locked');

    // 3. AI blocked on locked edge, locked node, and full_card endpoint
    expect(() =>
      planCharacterGraphDelta(
        state,
        { op: 'update-edge', edgeId: 'e-open', patch: { label: 'AI改锁边' } },
        'ai-execution',
      ),
    ).toThrow('edge-locked');
    expect(() =>
      planCharacterGraphDelta(
        state,
        {
          op: 'add-edge',
          edge: {
            id: 'e-to-full',
            from: 'n-core',
            to: 'n-full',
            relationType: 'rivalry',
            actuality: 'established',
            locked: false,
            sourceRefs: [],
          },
        },
        'ai-execution',
      ),
    ).toThrow('endpoint-locked');

    // 4. Author unlocks n-peer -> AI CAN relate core_identity protagonist, but CANNOT set locked:true on update
    const unlockNode = planCharacterGraphLockDelta(
      state,
      { op: 'set-node-lock', nodeId: 'n-peer', locked: false },
      { kind: 'user', actionId: 'author-unlock-node' },
    );
    onFieldEdited(dir, 'relationship_graph', unlockNode.graph, { source: 'user' });
    state = makeGraphWriteState(dir, loadProject(dir)!);

    const aiCoreEdge = planCharacterGraphDelta(
      state,
      {
        op: 'add-edge',
        edge: {
          id: 'e-ai-core-ok',
          from: 'n-core',
          to: 'n-peer',
          relationType: 'alliance',
          actuality: 'established',
          locked: false,
          sourceRefs: [],
        },
      },
      'ai-execution',
    );
    onFieldEdited(dir, 'relationship_graph', aiCoreEdge.graph, { source: 'agent' });
    const afterCoreState = loadProject(dir)!;
    expect(afterCoreState.relationship_graph!.edges.some((e) => e.id === 'e-ai-core-ok')).toBe(
      true,
    );
    expect(() =>
      prepareAuthorDomainField(
        afterCoreState,
        'relationship_graph',
        {
          ...afterCoreState.relationship_graph!,
          edges: afterCoreState.relationship_graph!.edges.map((e) =>
            e.id === 'e-ai-core-ok' ? { ...e, locked: true } : e,
          ),
        },
        { actor: 'agent_tool' },
      ),
    ).toThrow('project-edit/relation-edge-locked');

    // 5. Author edits locked edge, relates full_card, unlocks edge, and admits locked character
    state = makeGraphWriteState(dir, loadProject(dir)!);
    const authorEdit = planCardRelationDelta(
      state,
      { op: 'update-relation', edgeId: 'e-open', patch: { label: '作者改锁边' } },
      'user',
    );
    onFieldEdited(dir, 'relationship_graph', authorEdit.graph, { source: 'user' });
    state = makeGraphWriteState(dir, loadProject(dir)!);
    const authorFull = planCardRelationDelta(
      state,
      {
        op: 'add-relation',
        edgeId: 'e-author-full',
        fromCardId: 'c-core',
        toCardId: 'c-full',
        relation: { relationType: 'rivalry' },
      },
      'user',
    );
    onFieldEdited(dir, 'relationship_graph', authorFull.graph, { source: 'user' });
    state = makeGraphWriteState(dir, loadProject(dir)!);
    const authorUnlock = planCharacterGraphLockDelta(
      state,
      { op: 'set-edge-lock', edgeId: 'e-open', locked: false },
      { kind: 'user', actionId: 'author-unlock-edge' },
    );
    onFieldEdited(dir, 'relationship_graph', authorUnlock.graph, { source: 'user' });
    const finalGraph = loadProject(dir)!.relationship_graph!;
    expect(finalGraph.edges.find((e) => e.id === 'e-open')?.locked).toBe(false);
    expect(finalGraph.edges.find((e) => e.id === 'e-open')?.label).toBe('作者改锁边');
    expect(finalGraph.edges.some((e) => e.id === 'e-author-full')).toBe(true);

    const unmappedDoc = structuredClone(loadProject(dir)!);
    unmappedDoc.asset_cards!.push({
      id: 'c-new-locked',
      type: 'character',
      name: '新锁定主角',
      locked: true,
      lockScope: 'core_identity',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    });
    const rev = unmappedDoc.field_metadata?.relationship_graph?.version ?? 0;
    const admitted: RelationshipGraph = planCharacterGraphCharacterAdmission(
      makeGraphWriteState(dir, unmappedDoc),
      {
        operationId: 'admit-locked-hero',
        context: {
          projectId: 'proj-lock-matrix',
          mode: 'authored',
          horizonRef: 'h',
          storyTimeRef: 't',
          povRef: 'p',
          sourceRevision: 's',
          projectionRevision: 'pr',
          semanticRevision: rev,
        },
        expectedSemanticRevision: rev,
        authority: { kind: 'user', actionId: 'admit' },
        assetCardIds: ['c-new-locked'],
      },
    );
    expect(admitted.nodes.some((n) => n.assetCardId === 'c-new-locked')).toBe(true);
  });

  it('Domain 3: whole-field lock (field_metadata.*.locked + toggleFieldLock) never deadlocks author', () => {
    const dir = createTempLockProject(tempDirs, 'field-lock');
    const doc = seedFieldLockProject(dir);

    toggleFieldLock(dir, 'asset_cards');
    expect(loadProject(dir)!.field_metadata?.asset_cards?.locked).toBe(true);
    expect(() => onFieldEdited(dir, 'asset_cards', doc.asset_cards, { source: 'agent' })).toThrow(
      'project-edit/field-locked:asset_cards',
    );

    const nextGraph = {
      ...doc.relationship_graph!,
      edges: [
        {
          id: 'e1',
          from: 'n1',
          to: 'n2',
          relationType: 'alliance' as const,
          locked: false,
          sourceRefs: [],
        },
      ],
    };
    expect(() => onFieldEdited(dir, 'relationship_graph', nextGraph, { source: 'agent' })).toThrow(
      'project-edit/asset-cards-field-locked',
    );
    onFieldEdited(dir, 'relationship_graph', nextGraph, { source: 'user' });
    expect(loadProject(dir)!.relationship_graph!.edges).toHaveLength(1);

    const patchRes = applyFieldPatchesWithSkipped(dir, {
      runId: 'field-lock-patch',
      createdAt: new Date().toISOString(),
      patches: [
        { field: 'asset_cards', action: 'set', data: [], fieldVersion: 1, generatedBy: 'agent' },
      ],
    });
    expect(patchRes.skipped).toEqual([{ field: 'asset_cards', reason: 'locked' }]);

    toggleFieldLock(dir, 'asset_cards');
    expect(loadProject(dir)!.field_metadata?.asset_cards?.locked).toBe(false);
    onFieldEdited(dir, 'asset_cards', [{ ...doc.asset_cards![0]!, name: '甲（已解锁）' }], {
      source: 'user',
    });
    expect(loadProject(dir)!.asset_cards![0]!.name).toBe('甲（已解锁）');
  });

  it('Domain 4: chapter human_locked blocks all AI write modes, never deadlocks author', () => {
    const lockedChapter = `---\nauthor_provenance: human_locked\n---\n\n这是作者定稿正文。`;
    for (const mode of AI_WRITE_COMMIT_MODES) {
      expect(() =>
        assertChapterProvenanceWritable({
          chapterId: 'ch-1',
          mode,
          existingContent: lockedChapter,
        }),
      ).toThrow(ChapterHumanLockedError);
    }
    expect(() =>
      assertChapterProvenanceWritable({
        chapterId: 'ch-1',
        mode: 'draft_autosave',
        existingContent: lockedChapter,
      }),
    ).not.toThrow();
    const unlockedChapter = `---\nauthor_provenance: ai_draft\n---\n\n作者已解除定稿锁。`;
    expect(() =>
      assertChapterProvenanceWritable({
        chapterId: 'ch-1',
        mode: 'chain_accept',
        existingContent: unlockedChapter,
      }),
    ).not.toThrow();
  });

  it('Domain 5: settings/*.md section blind-ref lock blocks AI overwrite & marker tamper, allows unlocked edits', () => {
    const mdWithSectionLock = [
      '---',
      'title: 世界铁律',
      '---',
      '',
      '<!-- CLOSURE_LOCKED -->',
      '核心铁律：凡人不可逆转生死。',
      '<!-- /CLOSURE_LOCKED -->',
      '',
      '动态补充：北境今冬大雪封山，商旅断绝三旬，各路镖局改走水路南下。',
    ].join('\n');

    expect(
      applySettingMdActionsGuarded(
        mdWithSectionLock,
        [
          {
            op: 'replace_span',
            anchor: { quote: '核心铁律：凡人不可逆转生死。' },
            replacement: 'AI篡改。',
          },
        ],
        { settingId: 'world-law', mode: 'strict' },
      ).ok,
    ).toBe(false);
    expect(
      applySettingMdActionsGuarded(
        mdWithSectionLock,
        [{ op: 'replace_span', anchor: { quote: '<!-- CLOSURE_LOCKED -->' }, replacement: '' }],
        { settingId: 'world-law', mode: 'strict' },
      ).ok,
    ).toBe(false);

    const wholeLockedDoc = `---\ntitle: 铁律\nlocked: true\n---\n\n正文。`;
    expect(isSettingWholeDocLocked(parseSettingMd(wholeLockedDoc).frontmatter)).toBe(true);
    expect(
      applySettingMdActionsGuarded(
        wholeLockedDoc,
        [{ op: 'update_meta', locked: false } as unknown as never],
        { settingId: 'world-law', mode: 'strict', wholeDocLocked: true },
      ).ok,
    ).toBe(false);

    const allowedSpan = applySettingMdActionsGuarded(
      mdWithSectionLock,
      [
        {
          op: 'replace_span',
          anchor: { quote: '北境今冬大雪封山' },
          replacement: '北境暴雪封山',
        },
      ],
      { settingId: 'world-law', mode: 'strict' },
    );
    expect(allowedSpan.ok).toBe(true);
    if (allowedSpan.ok) {
      expect(allowedSpan.content).toContain('核心铁律：凡人不可逆转生死。');
      expect(allowedSpan.content).toContain('北境暴雪封山');
    }
  });

  it('Domain 6: single-episode status:locked blocks AI handler & storage-layer edits, never deadlocks author', async () => {
    const dir = createTempLockProject(tempDirs, 'episodes');
    seedEpisodeLockProject(dir);
    const runTool = (actions: unknown[]) =>
      episodeOutlinesUpdateHandler({
        params: { actions },
        projectDir: dir,
        sessionId: 'sess-ep-lock',
        abort: new AbortController().signal,
      });

    for (const badActions of [
      [{ op: 'update_episode', episodeId: 'ep-1', patch: { title: 'AI 篡改' } }],
      [{ op: 'update_episode', episodeId: 'ep-1', patch: { status: 'planned' } }],
      [
        { op: 'remove_episode', episodeId: 'ep-1' },
        { op: 'add_episode', episode: { id: 'ep-1', index: 0, title: '替换绕过' } },
      ],
    ]) {
      const res = await runTool(badActions);
      expect(res.metadata?.ok).toBe(false);
      expect(res.metadata?.reason).toBe('project-edit/episode-locked');
    }
    expect(PROJECT_EDIT_LOCK_ERROR_CODES).toContain('project-edit/episode-locked');

    const updOpen = await runTool([
      { op: 'update_episode', episodeId: 'ep-2', patch: { title: '第二集（AI润色）' } },
    ]);
    expect(updOpen.metadata?.type).toBe('field_patch');

    // Storage-layer defense-in-depth: AI cannot mutate/delete/lock episodes or smuggle duplicate IDs
    const cur = loadProject(dir)!;
    const ep1Locked = { id: 'ep-1', index: 0, title: '第一集（定稿锁定）', status: 'locked' };
    const ep2Planned = { id: 'ep-2', index: 1, title: '第二集（草稿）', status: 'planned' };
    for (const [payload, expectedErr] of [
      [
        [{ id: 'ep-1', index: 0, title: '第一集（AI直写篡改）', status: 'planned' }, ep2Planned],
        'project-edit/episode-locked',
      ],
      [[ep2Planned], 'project-edit/episode-locked'],
      [
        [{ id: 'ep-1', index: 0, title: '同名绕过', status: 'planned' }, ep1Locked, ep2Planned],
        'project-edit/ambiguous-episode-id',
      ],
      [[ep1Locked, { ...ep2Planned, status: 'locked' }], 'project-edit/episode-locked'],
      [
        [ep1Locked, ep2Planned, { id: 'ep-3', index: 2, title: 'AI新建锁集', status: 'locked' }],
        'project-edit/episode-locked',
      ],
    ] as const) {
      expect(() =>
        prepareAuthorDomainField(cur, 'episode_outlines', payload, { actor: 'story_sync' }),
      ).toThrow(expectedErr);
    }
    expect(() =>
      onFieldEdited(dir, 'episode_outlines', [{ ...ep1Locked, status: 'planned' }, ep2Planned], {
        source: 'agent',
        reason: 'ai-direct-episode-overwrite',
      }),
    ).toThrow('project-edit/episode-locked');

    // Author retains full sovereignty: can unlock ep-1 and lock ep-2 freely
    onFieldEdited(
      dir,
      'episode_outlines',
      [
        { id: 'ep-1', index: 0, title: '第一集（作者修订并解锁）', status: 'planned' },
        { id: 'ep-2', index: 1, title: '第二集（作者锁定）', status: 'locked' },
      ],
      { source: 'user' },
    );
    expect(loadProject(dir)!.episode_outlines).toMatchObject([
      { id: 'ep-1', title: '第一集（作者修订并解锁）', status: 'planned' },
      { id: 'ep-2', title: '第二集（作者锁定）', status: 'locked' },
    ]);
  });
});
