import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRef, PiNativeOperationRef, PiNativeToolCall } from '@closure/shared-contracts';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://physical.invalid/v1',
      apiKey: 'synthetic-not-a-real-key',
      capability: 'text',
      limits: { contextWindow: 32768, maxOutputTokens: 4096 },
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  buildReadContextCandidates,
  scopeCopy,
} from '@closure/pi-runtime-host/runtime/piDurable/readContextCandidateHeadlines';
import {
  buildCharacterDisplayNameMap,
  formatAvailableCharacterCardsHint,
  loadProjectCharacterCardDirectory,
  normalizeReadContextQuestionInput,
  resolveUniqueCharacterCardId,
  type ReadContextCharacterCardInfo,
} from '../../main/runtime/piDurable/dialogueHost/workflow/readContextCharacterAlias';

const hosts: ClosureDialogueHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  while (roots.length) {
    const root = roots.pop()!;
    revokePath(root);
    rmSync(root, { recursive: true, force: true });
  }
});

const model = { keyId: 'owned', modelId: 'bounded' };
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callIndex: call.callIndex,
  callId: call.callId,
  toolName: call.toolName,
});

describe('BUG-P1-27b: readContextQuestions character:<slug> vs char-<slug> alias resolution', () => {
  const sampleCards: ReadContextCharacterCardInfo[] = [
    {
      id: 'char-mila',
      name: '米拉',
      aliases: ['Mila Koval'],
      subjectIds: ['character:mila-koval'],
    },
    { id: 'char-ivan', name: '伊万', aliases: [], subjectIds: [] },
  ];

  it('resolves unique character aliases deterministically and rejects 0-match or ambiguous multi-match fail-closed', () => {
    expect(resolveUniqueCharacterCardId('char-mila', sampleCards)).toEqual({
      status: 'resolved',
      cardId: 'char-mila',
      exact: true,
    });
    expect(resolveUniqueCharacterCardId('character:mila-koval', sampleCards)).toEqual({
      status: 'resolved',
      cardId: 'char-mila',
      exact: false,
    });
    expect(resolveUniqueCharacterCardId('character:mila', sampleCards)).toEqual({
      status: 'resolved',
      cardId: 'char-mila',
      exact: false,
    });
    expect(resolveUniqueCharacterCardId('character:ivan-petrov', sampleCards)).toEqual({
      status: 'resolved',
      cardId: 'char-ivan',
      exact: false,
    });
    expect(resolveUniqueCharacterCardId('米拉', sampleCards)).toEqual({
      status: 'resolved',
      cardId: 'char-mila',
      exact: false,
    });

    const ambiguousCards: ReadContextCharacterCardInfo[] = [
      { id: 'char-mila-a', name: '米拉A', aliases: [], subjectIds: [] },
      { id: 'char-mila-b', name: '米拉B', aliases: [], subjectIds: [] },
    ];
    expect(resolveUniqueCharacterCardId('character:mila', ambiguousCards)).toEqual({
      status: 'ambiguous',
      candidates: ['char-mila-a', 'char-mila-b'],
    });
    expect(resolveUniqueCharacterCardId('character:ghost', sampleCards)).toEqual({
      status: 'not-found',
    });

    const choice = {
      episodeId: 'ep-1',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'character' as const,
        characterSubjectId: 'character:ghost',
      },
    };
    expect(() =>
      normalizeReadContextQuestionInput(
        {
          operation: { projectPath: '/p', sessionId: 's', originalRequestId: 'r' },
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'pi@1',
            callId: 'c',
            callIndex: 0,
            toolName: 'ask_author',
          },
          params: { question: 'Scope', readContextChoices: [choice] },
          questionId: 'q1',
          choices: [choice],
        },
        sampleCards,
      ),
    ).toThrow(`available character cards: ${formatAvailableCharacterCardsHint(sampleCards)}`);
  });

  it('excludes adult_only cards on all_ages track and resolves character:mila-koval end-to-end in dialogueHost', async () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), 'read-ctx-alias-'));
    roots.push(projectPath);
    allowPath(projectPath);
    const doc = createEmptyProjectDocument('Read Context Alias Host', 'novel');
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第一章' },
    ] as typeof doc.episode_outlines;
    doc.novel = { chapters: [{ id: 'ch-001', title: '第一章', sort_order: 0, sections: [] }] };
    doc.asset_cards = [
      { id: 'char-mila', type: 'character', name: '米拉', aliases: ['Mila Koval'] },
      { id: 'char-secret', type: 'character', name: '暗影', rating_scope: 'adult_only' },
    ] as unknown as typeof doc.asset_cards;
    saveProject(projectPath, doc);
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    const { projectId } = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });
    getDb()
      .prepare(
        `INSERT INTO closure_world_subject (project_id, id, type, name, source_card_id, first_seen_story_time)
         VALUES (?, 'character:mila-koval', 'character', '米拉', 'char-mila', 0)`,
      )
      .run(projectId);

    const dir = loadProjectCharacterCardDirectory(projectPath);
    expect(dir.map((c) => c.id)).toEqual(['char-mila']);

    setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
    const tools = [{ id: 'ask_author', description: 'ask', parametersJson: { type: 'object' } }];
    const aliasChoice = {
      episodeId: 'ep-1',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'character' as const,
        characterSubjectId: 'character:mila-koval',
      },
    };
    let step = 0;
    const usage = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        if (step++ === 0) {
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage,
            toolCalls: [
              {
                id: 'ask-alias',
                name: 'ask_author',
                arguments: JSON.stringify({ question: 'Scope', readContextChoices: [aliasChoice] }),
              },
            ],
          };
        }
        return { model: model.modelId, text: 'done', finishReason: 'stop', usage };
      },
    });
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'alias-fixture',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const operation: PiNativeOperationRef = {
      projectPath,
      sessionId: 'sess-alias',
      originalRequestId: 'req-alias',
    };
    const captured = captureNativeAuthorOperation(
      { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'plan-alias' },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    captureNativeOrdinarySource(captured!, projectPath);
    const turn = await host.ports.runNativeTurn(
      {
        ...operation,
        requestId: 'req-alias',
        userContent: 'Ask with alias',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: captured!,
        runPlan: { planId: 'plan-alias' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async (call) => {
        const published = await host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: occurrence(call),
          params: call.args,
          questionId: 'q-alias',
          choices: [aliasChoice],
        });
        expect(published.choices[0]!.selection.characterSubjectId).toBe('char-mila');
        expect(published.candidates[0]!.headline).toContain('仅看角色「米拉」已知信息');
        expect(published.candidates[0]!.headline).not.toContain('char-mila');
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: published.candidates[0]!.headline,
        };
        await host.ports.answerNativeReadContextQuestion!({
          projectPath,
          sessionId: operation.sessionId,
          ref: published.ref,
          answer,
        });
        return { output: 'answered', metadata: { authorAnswer: answer } };
      },
    );
    expect(turn.status).toBe('completed');
    const resolved = await host.ports.readNativeReadContext!({ ...operation, source: 'ordinary' });
    expect(resolved.status).toBe('qualified');
    let resolvedCardId: string | undefined;
    let resolvedSubjectId: string | undefined;
    if (resolved.status === 'qualified' && resolved.context.pov.kind === 'character') {
      resolvedCardId = resolved.context.pov.cardId;
      resolvedSubjectId = resolved.context.pov.subjectId;
    }
    expect(resolvedCardId).toBe('char-mila');
    expect(resolvedSubjectId).toBe('character:mila-koval');
  }, 30000);

  it('allows adult_only character cards in dual_track_hybrid adult sessions while keeping public sessions strictly Fail-Closed', async () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), 'read-ctx-hybrid-'));
    roots.push(projectPath);
    allowPath(projectPath);
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    mkdirSync(path.join(projectPath, '.closure', 'sessions'), { recursive: true });
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', 'writing-rules.json'),
      JSON.stringify({ version: 1, bookDistributionProfile: 'dual_track_hybrid' }),
      'utf-8',
    );
    writeFileSync(
      path.join(projectPath, '.closure', 'sessions', 'sess-hybrid-adult.meta.json'),
      JSON.stringify({ trackScope: 'adult' }),
      'utf-8',
    );
    writeFileSync(
      path.join(projectPath, '.closure', 'sessions', 'sess-hybrid-public.meta.json'),
      JSON.stringify({ trackScope: 'public' }),
      'utf-8',
    );

    const doc = createEmptyProjectDocument('Hybrid Dual Track Alias', 'novel');
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第一章' },
    ] as typeof doc.episode_outlines;
    doc.novel = { chapters: [{ id: 'ch-001', title: '第一章', sort_order: 0, sections: [] }] };
    doc.asset_cards = [
      { id: 'char-mila', type: 'character', name: '米拉', aliases: ['Mila Koval'] },
      {
        id: 'char-secret',
        type: 'character',
        name: '暗影',
        aliases: ['Shadow'],
        rating_scope: 'adult_only',
      },
    ] as unknown as typeof doc.asset_cards;
    saveProject(projectPath, doc);

    const { projectId } = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });
    getDb()
      .prepare(
        `INSERT INTO closure_world_subject (project_id, id, type, name, source_card_id, first_seen_story_time)
         VALUES (?, 'character:mila-koval', 'character', '米拉', 'char-mila', 0),
                (?, 'character:shadow-adult', 'character', '暗影', 'char-secret', 0)`,
      )
      .run(projectId, projectId);

    // 1. Directory filtering respects sessionTrackScope on dual_track_hybrid
    expect(
      loadProjectCharacterCardDirectory(projectPath, { sessionId: 'sess-hybrid-adult' }).map(
        (c) => c.id,
      ),
    ).toEqual(['char-mila', 'char-secret']);
    expect(
      loadProjectCharacterCardDirectory(projectPath, { sessionId: 'sess-hybrid-public' }).map(
        (c) => c.id,
      ),
    ).toEqual(['char-mila']);
    // Unscoped default remains Fail-Closed on dual_track_hybrid
    expect(loadProjectCharacterCardDirectory(projectPath).map((c) => c.id)).toEqual(['char-mila']);

    setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
    const tools = [{ id: 'ask_author', description: 'ask', parametersJson: { type: 'object' } }];
    const adultAliasChoice = {
      episodeId: 'ep-1',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'character' as const,
        characterSubjectId: 'character:shadow-adult',
      },
    };
    const usage = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
    let step = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        if (step++ === 0) {
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage,
            toolCalls: [
              {
                id: 'ask-hybrid',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: 'Scope',
                  readContextChoices: [adultAliasChoice],
                }),
              },
            ],
          };
        }
        return { model: model.modelId, text: 'done', finishReason: 'stop', usage };
      },
    });
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'hybrid-fixture',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    // 2. Adult session resolves adult_only character alias end-to-end through publish + capture
    const adultOp: PiNativeOperationRef = {
      projectPath,
      sessionId: 'sess-hybrid-adult',
      originalRequestId: 'req-hybrid-adult',
    };
    const adultCaptured = captureNativeAuthorOperation(
      { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'plan-hybrid-adult' },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    captureNativeOrdinarySource(adultCaptured!, projectPath);
    const adultTurn = await host.ports.runNativeTurn(
      {
        ...adultOp,
        requestId: 'req-hybrid-adult',
        userContent: 'Adult session alias',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: adultCaptured!,
        runPlan: { planId: 'plan-hybrid-adult' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async (call) => {
        const published = await host.ports.publishNativeReadContextQuestion!({
          operation: adultOp,
          toolOccurrence: occurrence(call),
          params: call.args,
          questionId: 'q-hybrid-adult',
          choices: [adultAliasChoice],
        });
        expect(published.choices[0]!.selection.characterSubjectId).toBe('char-secret');
        expect(published.candidates[0]!.headline).toContain('仅看角色「暗影」已知信息');
        expect(published.candidates[0]!.headline).not.toContain('char-secret');
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: published.candidates[0]!.headline,
        };
        await host.ports.answerNativeReadContextQuestion!({
          projectPath,
          sessionId: adultOp.sessionId,
          ref: published.ref,
          answer,
        });
        return { output: 'answered', metadata: { authorAnswer: answer } };
      },
    );
    expect(adultTurn.status).toBe('completed');
    const adultResolved = await host.ports.readNativeReadContext!({
      ...adultOp,
      source: 'ordinary',
    });
    expect(adultResolved.status).toBe('qualified');
    if (adultResolved.status === 'qualified' && adultResolved.context.pov.kind === 'character') {
      expect(adultResolved.context.pov.cardId).toBe('char-secret');
      expect(adultResolved.context.pov.subjectId).toBe('character:shadow-adult');
    }

    // 3. Public session on the same dual_track_hybrid project rejects adult_only character without leaking it
    step = 0;
    const pubOp: PiNativeOperationRef = {
      projectPath,
      sessionId: 'sess-hybrid-public',
      originalRequestId: 'req-hybrid-public',
    };
    const pubCaptured = captureNativeAuthorOperation(
      { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'plan-hybrid-public' },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    captureNativeOrdinarySource(pubCaptured!, projectPath);
    let pubErrorMessage = '';
    await host.ports.runNativeTurn(
      {
        ...pubOp,
        requestId: 'req-hybrid-public',
        userContent: 'Public session alias',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: pubCaptured!,
        runPlan: { planId: 'plan-hybrid-public' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async (call) => {
        try {
          await host.ports.publishNativeReadContextQuestion!({
            operation: pubOp,
            toolOccurrence: occurrence(call),
            params: call.args,
            questionId: 'q-hybrid-public',
            choices: [adultAliasChoice],
          });
        } catch (err) {
          pubErrorMessage = err instanceof Error ? err.message : String(err);
        }
        return { output: pubErrorMessage || 'unexpected-success', metadata: { ok: false } };
      },
    );
    expect(pubErrorMessage).toContain('read-context-character-subject-unstable');
    expect(pubErrorMessage).toContain('char-mila');
    expect(pubErrorMessage).not.toContain('char-secret');
    expect(pubErrorMessage).not.toContain('暗影');
  }, 30000);

  it('BUG-P1-34b: renders readable character names in readContext headlines with zero adult_only leakage on public tracks', () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), 'read-ctx-names-34b-'));
    roots.push(projectPath);
    allowPath(projectPath);
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', 'writing-rules.json'),
      JSON.stringify({ version: 1, bookDistributionProfile: 'public_serialized' }),
      'utf-8',
    );
    const doc = createEmptyProjectDocument('Read Context Names', 'novel');
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第一章' },
    ] as typeof doc.episode_outlines;
    doc.asset_cards = [
      { id: 'char-mila', type: 'character', name: '米拉·科瓦尔', aliases: [] },
      { id: 'char-adult-only', type: 'character', name: '禁忌角色名', rating_scope: 'adult_only' },
    ] as unknown as typeof doc.asset_cards;
    saveProject(projectPath, doc);

    const publicNames = buildCharacterDisplayNameMap(
      loadProjectCharacterCardDirectory(projectPath),
    );
    expect(publicNames['char-mila']).toBe('米拉·科瓦尔');
    expect(publicNames['char-adult-only']).toBeUndefined();
    expect(Object.values(publicNames)).not.toContain('禁忌角色名');

    const facts = {
      workId: 'w-34b',
      episodeOutlines: [{ id: 'ep-1', index: 0, title: '第一章' }],
      novelChapters: [{ id: 'ch-001', sort_order: 0 }],
      characterCardIds: ['char-mila'],
      characterSubjects: [{ cardId: 'char-mila', subjectId: 'character:mila-koval' }],
    };
    const mk = (pov: 'author' | 'reader' | 'character', characterSubjectId?: string) => ({
      episodeId: 'ep-1',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov,
        ...(characterSubjectId ? { characterSubjectId } : {}),
      },
    });
    const choices = [mk('author'), mk('reader'), mk('character', 'char-mila')];
    const candidates = buildReadContextCandidates({
      facts,
      choices,
      contexts: choices.map(() => ({ t: { kind: 'unknown' as const } })) as never,
      characterDisplayNames: publicNames,
    });
    expect(candidates[2]!.headline).toBe('3. 仅看角色「米拉·科瓦尔」已知信息（防开天眼）');
    expect(candidates[2]!.detail).toContain('只读「米拉·科瓦尔」截至当前已知的内容');
    expect(candidates[2]!.headline).not.toContain('char-mila');

    const [adultMode] = scopeCopy(facts, mk('character', 'char-adult-only').selection, publicNames);
    expect(adultMode).not.toContain('禁忌角色名');
    expect(adultMode).toContain('char-adult-only');
    const [protoMode] = scopeCopy(facts, mk('character', 'toString').selection, publicNames);
    expect(protoMode).toContain('toString');
  });
});
