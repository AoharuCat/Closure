import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';
import { DrawVariantsScheduler, mergePreservedFrontmatter } from '../src/runtime/drawVariants';
import { createProposalOverlayManager } from '../src/runtime/proposalOverlay';
import { TurnWriteJournal } from '../src/runtime/turnReverseUndo';
import {
  CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
  CHAPTER_CHAIN_LOOPS,
  CHAPTER_CHAIN_NODE_IDS,
  createStandardChapterChainNodes,
  resolveChapterChainCompactMode,
  resolveChapterChainNodeRoles,
} from '../src/nodes/chapter-chain';
import { runChain } from '../src/runtime/chainRunner';
import { RunStateStore } from '../src/runtime/runState';
import {
  createFiniteChapterWorkflowFixture,
  finiteWriterPrelude,
} from './finiteChapterWorkflowFixture';
import type { GenerateFn } from '../src/types';
import type { SessionState } from '../src/agent/session';

function makeSession(): SessionState {
  return {
    id: 'sess-p1m1',
    agentName: 'leader',
    projectPath: 'C:/tmp/p1m1-test',
    permissionMode: 'execution',
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as SessionState;
}

describe('P1M1 Write-Chain Agent Runtime Regression Tests (Items 1, 2, 4, 5)', () => {
  it('Item 1: DrawVariants preserves authoritative YAML frontmatter and strips accidental variant frontmatter', async () => {
    const existing = [
      '---',
      'order: 12',
      'chapter_kind: interlude_bonus',
      'display_number: "12.5"',
      'distribution_mode: internal_unlocked',
      'canon_memory_policy: facts_only_sanitized',
      'source_mainline_chapter_id: ch_012',
      '---',
      '# 第12.5章 旧正文',
      '',
      '旧内容。',
    ].join('\n');

    expect(mergePreservedFrontmatter(existing, '---\norder: 999\n---\n# 新正文\n\n新内容。')).toBe(
      [
        '---',
        'order: 12',
        'chapter_kind: interlude_bonus',
        'display_number: "12.5"',
        'distribution_mode: internal_unlocked',
        'canon_memory_policy: facts_only_sanitized',
        'source_mainline_chapter_id: ch_012',
        '---',
        '# 新正文',
        '',
        '新内容。',
      ].join('\n'),
    );

    const scheduler = new DrawVariantsScheduler();
    const session = await scheduler.draw({
      projectPath: 'C:/tmp/p1m1-draw',
      targetChapterId: 'ch_012_bonus',
      basePrompt: '改写氛围',
      baselineText: existing,
      effectiveRatingTrack: 'all_ages',
      directions: [
        { id: 'v1', label: 'A', stylePrompt: '克制' },
        { id: 'v2', label: 'B', stylePrompt: '抒情' },
      ],
      generator: async ({ direction }) =>
        direction.id === 'v1' ? '---\norder: 1\n---\n新变体A正文。' : '新变体B正文。',
    });

    let written = '';
    await scheduler.commitWinner({
      drawSessionId: session.drawSessionId,
      winnerVariantId: 'v1',
      projectPath: 'C:/tmp/p1m1-draw',
      permissionMode: 'execution',
      writer: {
        readCurrentContent: async () => existing,
        writeWinner: async (content) => {
          written = content;
        },
      },
    });

    expect(written).toContain('order: 12');
    expect(written).toContain('chapter_kind: interlude_bonus');
    expect(written).toContain('display_number: "12.5"');
    expect(written).toContain('distribution_mode: internal_unlocked');
    expect(written).toContain('canon_memory_policy: facts_only_sanitized');
    expect(written).toContain('source_mainline_chapter_id: ch_012');
    expect(written).toContain('新变体A正文。');
    expect(written).not.toContain('order: 1\n');
  });

  it('Item 2: CLOSURE_CHAPTER_CHAIN_COMPACT=1 pairs 8-step nodes with COMPACT_CHAPTER_CHAIN_LOOPS and passes chainRunner validation', async () => {
    const prevEnv = process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
    try {
      delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      expect(resolveChapterChainCompactMode()).toBe(false);

      const gen = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
      const legacy = createStandardChapterChainNodes(
        gen,
        undefined,
        makeSession(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { compactMode: resolveChapterChainCompactMode() },
      );
      expect(legacy.compactMode).toBe(false);
      expect(legacy.chain.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_NODE_IDS]);
      expect(legacy.loops).toEqual(CHAPTER_CHAIN_LOOPS);
      expect(legacy.roles.route).toBe('route-agent');

      process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
      expect(resolveChapterChainCompactMode()).toBe(true);

      const compact = createStandardChapterChainNodes(
        gen,
        undefined,
        makeSession(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { compactMode: resolveChapterChainCompactMode() },
      );
      expect(compact.compactMode).toBe(true);
      expect(compact.postWriteMode).toBe('compact_budgeted');
      expect(compact.chain.map((n) => n.id)).toEqual([
        ...CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
      ]);
      expect(compact.loops).toEqual(CHAPTER_CHAIN_LOOPS);
      expect(compact.roles).toEqual({
        briefPlan: 'brief-compiler-node',
        draftWriter: 'draft-writer-agent',
        revisionGuard: 'revision-guard-agent',
        qualityReview: 'multi-review-agent',
        route: 'route-agent',
        worldMerge: 'post-write-settle',
      });

      // Verify chainRunner accepts the single-track compact_budgeted chain + CHAPTER_CHAIN_LOOPS
      const stubChain = compact.chain.map((def) => ({
        ...def,
        node: {
          contract: { name: def.id, requires: [], produces: [] },
          run: async () =>
            def.id === 'brief-reviewer-node'
              ? { stateKey: 'plan_review', artifact: { verdict: 'pass', findings: [] } }
              : def.id === 'route-agent'
                ? {
                    stateKey: 'route_decision',
                    artifact: { decision: 'accept_as_truth', reason: 'ok' },
                  }
                : { stateKey: `stub_${def.id}`, artifact: { ok: true } },
        },
      }));
      const snap = await runChain(
        {
          chain: stubChain,
          loops: compact.loops,
          requirement: '测试紧凑链',
          initialArtifacts: {},
        },
        {
          signal: new AbortController().signal,
          sessionContext: { projectPath: 'C:/tmp/p1m1-test', sessionId: 'sess-p1m1' },
        },
      );
      expect(snap.status).toBe('completed');
      expect(snap.completedNodes).toEqual([...CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS]);
    } finally {
      if (prevEnv === undefined) delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      else process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = prevEnv;
    }
  });

  it('Item 4: TurnWriteJournal resolves correlated originalRequestId / turnRequestId aliases and cleans up on clear/evict', () => {
    const journal = new TurnWriteJournal();
    journal.recordWrite({
      sessionId: 'sess-1',
      turnId: 'req-abc-123',
      aliasTurnIds: ['turn:sess-1:req-abc-123'],
      projectPath: 'C:/tmp/proj-a',
      toolId: 'chapter_write',
      targetPath: 'chapters/ch01.md',
      targetKind: 'chapter',
      existedBefore: true,
      beforeSnapshot: 'old',
      afterContent: 'new',
    });

    expect(journal.getTurnEntries('sess-1', 'req-abc-123', 'C:/tmp/proj-a')).toHaveLength(1);
    expect(
      journal.getTurnEntries('sess-1', 'turn:sess-1:req-abc-123', 'C:/tmp/proj-a'),
    ).toHaveLength(1);

    journal.linkTurnAlias('sess-1', 'req-abc-123', 'entry-42');
    expect(journal.getTurnEntries('sess-1', 'entry-42', 'C:/tmp/proj-a')).toHaveLength(1);

    journal.evictProject('C:/tmp/proj-a');
    expect(journal.getTurnEntries('sess-1', 'entry-42')).toHaveLength(0);
    expect(journal.getTurnEntries('sess-1', 'req-abc-123')).toHaveLength(0);
  });

  it('Item 5: ProposalOverlay rollback deletes newly created files via removeContent instead of writing 0-byte ghost files', async () => {
    const overlay = createProposalOverlayManager();
    overlay.stageProposal('turn-rb', {
      projectPath: 'C:/tmp/proj-ov',
      toolId: 'write_file',
      targetPath: 'chapters/new_ch.md',
      targetKind: 'chapter',
      summary: 'Create new chapter',
      beforeContent: '',
      afterContent: 'Brand new prose',
      existedBefore: false,
      selected: true,
    });
    overlay.stageProposal('turn-rb', {
      projectPath: 'C:/tmp/proj-ov',
      toolId: 'write_file',
      targetPath: 'chapters/failing_ch.md',
      targetKind: 'chapter',
      summary: 'Failing write',
      beforeContent: 'orig',
      afterContent: 'updated',
      existedBefore: true,
      selected: true,
    });

    const files = new Map<string, string>([['chapters/failing_ch.md', 'orig']]);
    const removed: string[] = [];
    const res = await overlay.commitSelected(
      'turn-rb',
      {
        readCurrentContent: async (p) => files.get(p),
        writeContent: async (p, content) => {
          if (p === 'chapters/failing_ch.md') throw new Error('disk-io-failed');
          files.set(p, content);
        },
        removeContent: async (p) => {
          removed.push(p);
          files.delete(p);
        },
      },
      { projectPath: 'C:/tmp/proj-ov' },
    );

    expect(res.ok).toBe(false);
    expect(res.rolledBackIds).toHaveLength(1);
    expect(removed).toEqual(['chapters/new_ch.md']);
    expect(files.has('chapters/new_ch.md')).toBe(false);
  });

  it('Item 2 (P1 #3): compact 8-step redo removes revision-guard on revisionIntent/guardOverride and authorReplan removes brief-plan', async () => {
    const prevEnv = process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
    process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
    const projDir = mkdtempSync(path.join(os.tmpdir(), 'closure-p1m1-compact-'));
    const runState = new RunStateStore();
    const generate = vi.fn<GenerateFn>(async (msgs, sys) => {
      const s = sys ?? '';
      const prelude = finiteWriterPrelude(msgs, s);
      if (prelude) return prelude;
      if (s.includes('路由判决'))
        return {
          content: JSON.stringify({ decision: 'accept_as_truth', reason: 'ok' }),
          finishReason: 'stop',
        };
      if (s.includes('Reader-Audit') || s.includes('多维度') || s.includes('审核')) {
        return {
          content: JSON.stringify({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] }),
          finishReason: 'stop',
        };
      }
      return {
        content: JSON.stringify({
          title: '第一章 紧凑测试',
          text: '测试正文内容。',
          wordCount: 7,
          chapterId: 'ep-compact',
        }),
        finishReason: 'stop',
      };
    });
    const fixture = createFiniteChapterWorkflowFixture({
      projectPath: projDir,
      generate,
      runState,
    });
    try {
      const compactRoles = resolveChapterChainNodeRoles(true);
      expect(compactRoles.briefPlan).toBe('brief-compiler-node');
      expect(compactRoles.revisionGuard).toBe('revision-guard-agent');
      expect(compactRoles.worldMerge).toBe('post-write-settle');

      const rt = fixture.runtime;
      const initialArtifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep-compact', storyTime: 10 }] },
        episode_outlines: [{ id: 'ep-compact', index: 0, title: '第一章' }],
        chapter_brief_input: { episodeId: 'ep-compact', brief: { goal: 'old-goal', tone: '紧张' } },
        settings_context: 'PREFIX_SETTINGS_TEXT',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      const sess = rt.createSession({
        agentName: 'creative-director',
        projectPath: projDir,
        mode: 'execution',
      });
      await fixture.admit(sess.id, initialArtifacts);

      // 1. Real compact_budgeted run pausing at `draft`, then redoFrom strips brief-compiler-node (even via legacy alias 'brief-plan')
      const draftPaused = await rt.runChapterChain(sess.id, initialArtifacts, {
        requirement: '测试紧凑链 draft pause',
        mode: { pauseStages: ['draft'], escalateMode: 'ask' },
      });
      expect(draftPaused.status).toBe('paused');
      expect(draftPaused.pausedStage).toBe('draft');

      const pausedSnap1 = runState.getChainSnapshot(sess.id);
      expect(pausedSnap1?.completedNodes).toContain('brief-compiler-node');
      expect(pausedSnap1?.completedNodes).toContain('draft-writer-agent');

      await rt.claimChapterSnapshotForResume(sess.id, projDir, draftPaused.runId!);

      // 1b. Resume with legacy alias `redoFrom: 'brief-plan'` maps to `brief-compiler-node` and pauses at `final`
      const doneAfterReplan: string[] = [];
      const finalPaused = await rt.runChapterChain(
        sess.id,
        {},
        {
          requirement: '测试紧凑链 brief-plan redo',
          resume: { fromSnapshot: true, redoFrom: 'brief-plan' },
          mode: { pauseStages: ['final'], escalateMode: 'ask' },
          emitChainEvent: (ev) => {
            if (ev.type === 'chain-node-done' && ev.data.status === 'done')
              doneAfterReplan.push(ev.data.nodeId);
          },
        },
      );
      expect(doneAfterReplan).toContain('brief-compiler-node');
      expect(doneAfterReplan).toContain('draft-writer-agent');
      expect(doneAfterReplan).toContain('revision-guard-agent');
      expect(finalPaused.status).toBe('paused');
      const snapBeforeGuardRedo = runState.getChainSnapshot(sess.id);
      expect(snapBeforeGuardRedo?.completedNodes).toContain('brief-compiler-node');
      expect(snapBeforeGuardRedo?.completedNodes).toContain('revision-guard-agent');

      // 2. Resume from `final` pause with `redo: { nodeId: 'draft-writer-agent', guardOverride: 'force-accept' }`
      await rt.claimChapterSnapshotForResume(sess.id, projDir, finalPaused.runId!);
      const { logger } = await import('../src/logger');
      const infoSpy = vi.spyOn(logger, 'info');
      const doneAfterGuardRedo: string[] = [];
      try {
        await rt.runChapterChain(
          sess.id,
          {},
          {
            requirement: '测试紧凑链 guardOverride',
            resume: { fromSnapshot: true },
            redo: { nodeId: 'draft-writer-agent', guardOverride: 'force-accept' },
            mode: { pauseStages: ['final'], escalateMode: 'ask' },
            emitChainEvent: (ev) => {
              if (ev.type === 'chain-node-done' && ev.data.status === 'done')
                doneAfterGuardRedo.push(ev.data.nodeId);
            },
          },
        );
        expect(doneAfterGuardRedo).toContain('draft-writer-agent');
        expect(doneAfterGuardRedo).toContain('revision-guard-agent');
        expect(
          infoSpy.mock.calls.some((args) =>
            args.some((a) => typeof a === 'string' && a.includes('revision-guard will rerun')),
          ),
        ).toBe(true);
      } finally {
        infoSpy.mockRestore();
      }
    } finally {
      fixture.dispose();
      closeDb(projDir);
      rmBestEffort(projDir);
      if (prevEnv === undefined) delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      else process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = prevEnv;
    }
  });
});
