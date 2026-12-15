import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FINAL_CONTEXT_INSPECTOR_MAX_SLOTS,
  FinalContextInspector,
  buildZeroLlmRecallPreview,
  redactSensitiveText,
} from '../src/runtime/finalContextInspector';
import { createRunSteeringManager } from '../src/runtime/runSteering';
import { createProposalOverlayManager } from '../src/runtime/proposalOverlay';
import { DrawVariantsError, DrawVariantsScheduler } from '../src/runtime/drawVariants';
import {
  EntityRenameError,
  executeEntityRename,
  previewEntityRename,
  replaceProtectedEntityOccurrences,
  undoEntityRename,
} from '../src/runtime/entityRenameEngine';
import {
  TurnWriteJournal,
  computeTurnContentHash,
  createFsTurnUndoStorage,
} from '../src/runtime/turnReverseUndo';
import { registerBuiltinTools } from '../src/tool/builtin';
import { getLocalToolDefinition, registry } from '../src/tool/registry';
import { isRemoteProxyTool } from '../src/tool/remote';

describe('W3A Phase 2 & 3: Co-Creation Backend Kernels (#2 Inspector, #3 Steering/Overlay, #6 Draw Mode, #7 Rename & Reverse Undo)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#2 Zero-LLM Recall Preview enforces Fail-Closed horizon/rating/POV & 5-slot RAM FinalContextInspector scrubs all secrets', () => {
    const preview = buildZeroLlmRecallPreview({
      query: '林渊 青铜钥匙',
      tokenBudget: 500,
      allowAdultTrack: false,
      readContext: {
        h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: true },
        pov: { kind: 'character', characterId: 'char-a' },
        t: { kind: 'unknown', reason: 'none' },
      } as never,
      candidates: [
        {
          id: 'card-lin',
          tier: 'tier2_story_canon_memory',
          kind: 'asset_card',
          title: '林渊人物卡',
          content:
            '林渊随身携带青铜钥匙。\n<!-- ADULT_ONLY -->\n成人隐藏段落\n<!-- /ADULT_ONLY -->',
          tags: ['主角', '青铜钥匙'],
        },
        {
          id: 'ch-future',
          tier: 'tier4_recent_dialogue_tail',
          kind: 'chapter',
          title: '第 5 章 未来剧透',
          content: '林渊在第五章打开地宫。',
          chapterOrdinal: 5,
        },
        {
          id: 'card-r18',
          tier: 'tier2_story_canon_memory',
          kind: 'asset_card',
          title: '成人轨设定',
          content: '仅成人轨可见。',
          ratingScope: 'adult',
        },
        {
          id: 'author-secret',
          tier: 'tier3_active_task_tools',
          kind: 'outline',
          title: '作者隐藏大纲',
          content: '林渊最终背叛师门。',
          authorOnly: true,
        },
      ],
    });

    expect(preview.llmCalls).toBe(0);
    expect(preview.included.map((i) => i.id)).toEqual(['card-lin']);
    expect(preview.included[0]?.snippet).not.toContain('成人隐藏段落');
    expect(preview.excluded.map((e) => ({ id: e.id, reason: e.reason }))).toEqual([
      { id: 'ch-future', reason: 'spoiler-horizon' },
      { id: 'card-r18', reason: 'rating-track-general' },
      { id: 'author-secret', reason: 'pov-restricted' },
    ]);

    // Strict 5-slot RAM-only ring buffer + mandatory secret redaction
    const inspector = new FinalContextInspector(10); // capped at 5!
    expect(inspector.maxSlots).toBe(FINAL_CONTEXT_INSPECTOR_MAX_SLOTS);

    for (let i = 1; i <= 7; i += 1) {
      inspector.record({
        sessionId: 'sess-insp',
        projectPath: 'C:/workspace/projects/insp-demo',
        turnId: `turn-${i}`,
        compactionEpoch: i,
        contextWindowTokens: 100_000,
        tiers: [
          { tier: 'tier1_system_rules', tokens: 2000, itemCount: 1, labels: ['system'] },
          { tier: 'tier2_story_canon_memory', tokens: 8000, itemCount: 3, labels: ['cards'] },
          { tier: 'tier3_active_task_tools', tokens: 3000, itemCount: 2, labels: ['tools'] },
          { tier: 'tier4_recent_dialogue_tail', tokens: 7000, itemCount: 6, labels: ['tail'] },
        ],
        prunedItems: [{ label: 'stale-read', reason: '50%-prune', savedTokens: 1500 }],
        rawPayloadPreview:
          `Turn ${i} Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload ` +
          `api_key=sk-ant-1234567890abcdefghij Cookie: sid=topsecret123 vault=csv1:YWJjZGVmZ2hpamts`,
      });
    }

    const slots = inspector.listSlots('sess-insp');
    expect(slots).toHaveLength(5);
    expect(slots.map((s) => s.turnId)).toEqual(['turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7']);
    const latest = inspector.getLatestSlot('sess-insp')!;
    expect(latest.redactionCount).toBeGreaterThanOrEqual(4);
    expect(latest.payloadDigest).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(latest.payloadDigest).not.toContain('sk-ant-1234567890');
    expect(latest.payloadDigest).not.toContain('topsecret123');
    expect(latest.payloadDigest).not.toContain('csv1:YWJjZGVmZ2hpamts');
    expect(latest.payloadDigest).toContain('[REDACTED_SECRET]');
    expect(redactSensitiveText('AIzaSyA123456789012345678901234567').text).toBe(
      '[REDACTED_SECRET]',
    );
  });

  it('#3 RunSteering preserves monotonic seq & blocks interruption during in-flight tool settlement; ProposalOverlay detects conflicts and commits selected atomically', async () => {
    const steering = createRunSteeringManager();
    const e1 = steering.enqueue('s-steer', { text: '这一段对话节奏再紧凑一点' });
    const e2 = steering.enqueue('s-steer', { text: '保留师兄的冷笑细节' });
    expect(e2.seq).toBeGreaterThan(e1.seq);

    // Mid-tool settlement -> MUST NOT interrupt
    steering.beginToolSettlement('s-steer');
    expect(steering.isSafeBoundary('s-steer')).toBe(false);
    const blocked = steering.consumeAtSafeBoundary('s-steer', 'turn-1');
    expect(blocked.consumed).toBe(false);
    expect(blocked.reason).toBe('tool-settlement-in-flight');
    expect(steering.peekPending('s-steer')).toHaveLength(2);

    // Tool settled -> safe boundary atomic consumption in monotonic order
    steering.endToolSettlement('s-steer');
    expect(steering.isSafeBoundary('s-steer')).toBe(true);
    const consumed = steering.consumeAtSafeBoundary('s-steer', 'turn-2');
    expect(consumed.consumed).toBe(true);
    expect(consumed.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(consumed.injectedPrompt).toContain('(#1) 这一段对话节奏再紧凑一点');
    expect(consumed.injectedPrompt).toContain('(#2) 保留师兄的冷笑细节');
    expect(steering.peekPending('s-steer')).toHaveLength(0);

    // ProposalOverlay: conflict detection, per-item selection, atomic rollback & selective commit
    const overlay = createProposalOverlayManager();
    const p1 = overlay.stageProposal('turn-ov-1', {
      toolId: 'rewrite_passage',
      targetPath: 'chapters/ch-0001.md',
      targetKind: 'chapter',
      summary: '改写第 1 段',
      beforeContent: '旧第1段',
      afterContent: '新第1段A',
      lineRange: { startLine: 1, endLine: 5 },
    });
    const p2 = overlay.stageProposal('turn-ov-1', {
      toolId: 'rewrite_passage',
      targetPath: 'chapters/ch-0001.md',
      targetKind: 'chapter',
      summary: '冲突改写第 1 段',
      beforeContent: '旧第1段',
      afterContent: '新第1段B',
      lineRange: { startLine: 3, endLine: 8 },
    });
    const p3 = overlay.stageProposal('turn-ov-1', {
      toolId: 'asset_cards_update',
      targetPath: 'settings/hero.md',
      targetKind: 'setting_md',
      summary: '补充主角设定',
      beforeContent: '旧设定',
      afterContent: '新设定',
    });

    const previewConflict = overlay.buildPreview('turn-ov-1');
    expect(previewConflict.hasBlockingConflicts).toBe(true);
    expect(previewConflict.conflicts[0]?.kind).toBe('same-target-overlap');

    // Unselect conflicting p2 -> conflicts resolved, p1 + p3 commit cleanly, p2 rejected
    overlay.setProposalSelection('turn-ov-1', p2.proposalId, false);
    expect(overlay.buildPreview('turn-ov-1').hasBlockingConflicts).toBe(false);

    const store = new Map<string, string>([
      ['chapters/ch-0001.md', '旧第1段'],
      ['settings/hero.md', '旧设定'],
    ]);
    const commitRes = await overlay.commitSelected('turn-ov-1', {
      readCurrentContent: async (k) => store.get(k),
      writeContent: async (k, v) => {
        store.set(k, v);
      },
    });
    expect(commitRes.ok).toBe(true);
    expect(commitRes.appliedIds).toEqual([p1.proposalId, p3.proposalId]);
    expect(commitRes.rejectedIds).toEqual([p2.proposalId]);
    expect(store.get('chapters/ch-0001.md')).toBe('新第1段A');
    expect(store.get('settings/hero.md')).toBe('新设定');
  });

  it('#6 Draw Mode runs 2-4 parallel variants, computes metrics/diffs, enforces 00000 sandbox & EffectiveRatingTrack, and commits only the chosen winner', async () => {
    const scheduler = new DrawVariantsScheduler();

    // 00000 Showcase Sandbox blocked Fail-Closed
    await expect(
      scheduler.draw({
        projectPath: 'C:/workspace/projects/00000',
        basePrompt: '写开篇',
        directions: [
          { label: '冷峻', stylePrompt: '冷峻克制' },
          { label: '高燃', stylePrompt: '快节奏' },
        ],
        generator: async () => 'x',
      }),
    ).rejects.toThrow(DrawVariantsError);

    // Non-adult track blocks requireAdultTrack=true and strips ADULT_ONLY blocks
    await expect(
      scheduler.draw({
        projectPath: 'C:/workspace/projects/10001',
        basePrompt: '写亲密戏',
        directions: [
          { label: 'A', stylePrompt: 'A' },
          { label: 'B', stylePrompt: 'B' },
        ],
        effectiveRatingTrack: 'all_ages',
        requireAdultTrack: true,
        generator: async () => 'x',
      }),
    ).rejects.toMatchObject({ code: 'rating-track-blocked' });

    // Parallel 3-variant draw with zero disk writes
    let activeConcurrency = 0;
    let maxConcurrency = 0;
    const session = await scheduler.draw({
      projectPath: 'C:/workspace/projects/10001',
      targetChapterId: 'ch-0002',
      basePrompt: '主角推开古宅铁门',
      baselineText: '他推开了铁门。',
      effectiveRatingTrack: 'all_ages',
      directions: [
        { id: 'v-cold', label: '冷峻悬疑', stylePrompt: '短句白描' },
        { id: 'v-dialog', label: '对话驱动', stylePrompt: '高对话占比' },
        { id: 'v-lyrical', label: '意象抒情', stylePrompt: '氛围感' },
      ],
      generator: async ({ direction }) => {
        activeConcurrency += 1;
        maxConcurrency = Math.max(maxConcurrency, activeConcurrency);
        await new Promise((r) => setTimeout(r, 10));
        activeConcurrency -= 1;
        if (direction.id === 'v-cold') {
          return '铁门锈死。他抬脚踹开。\n<!-- ADULT_ONLY -->\n不应出现的成人内容\n<!-- /ADULT_ONLY -->';
        }
        if (direction.id === 'v-dialog') {
          return '“别进去！”苏晚拉住他袖口。“已经晚了。”他反手推门。';
        }
        return '秋雨顺着铜环滑落，门轴发出漫长而低沉的呻吟。';
      },
    });

    expect(maxConcurrency).toBe(3);
    expect(session.variants).toHaveLength(3);
    expect(session.committed).toBe(false);
    expect(session.variants[0]?.text).not.toContain('不应出现的成人内容');
    expect(session.variants[1]!.metrics.dialogueRatio).toBeGreaterThan(
      session.variants[0]!.metrics.dialogueRatio,
    );
    expect(session.pairwiseDivergence).toHaveLength(3);

    // Discussion mode cannot commit winner; execution mode commits ONLY winner
    const written: string[] = [];
    await expect(
      scheduler.commitWinner({
        drawSessionId: session.drawSessionId,
        winnerVariantId: 'v-dialog',
        permissionMode: 'discussion',
        writer: {
          writeWinner: async (c) => {
            written.push(c);
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });

    const commitRes = await scheduler.commitWinner({
      drawSessionId: session.drawSessionId,
      winnerVariantId: 'v-dialog',
      permissionMode: 'execution',
      writer: {
        writeWinner: async (c) => {
          written.push(c);
        },
      },
    });
    expect(commitRes.ok).toBe(true);
    expect(commitRes.winnerVariantId).toBe('v-dialog');
    expect(commitRes.discardedVariantIds).toEqual(['v-cold', 'v-lyrical']);
    expect(written).toEqual(['“别进去！”苏晚拉住他袖口。“已经晚了。”他反手推门。']);
  });

  it('#7 MIT entityRenameEngine enforces preview/protected-terms/CAS/atomic-rollback/UndoPatch and turnReverseUndo safely skips user-edited files', async () => {
    // 1. Protected term test: renaming "林" MUST NOT corrupt "林渊"
    const shielded = replaceProtectedEntityOccurrences('林和林渊一起走进林家大院。', '林', '沈', [
      '林',
      '林渊',
    ]);
    expect(shielded.text).toBe('沈和林渊一起走进沈家大院。');
    expect(shielded.count).toBe(2);

    // 2. Full project disk test for entityRenameEngine
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w3a-rename-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'novel:',
        '  title: 测试卷',
        '  chapters:',
        '    - id: ch-0001',
        '      title: 第一章',
        'asset_cards:',
        '  - id: char-lin',
        '    type: character',
        '    name: 林渊',
        '  - id: char-lin-senior',
        '    type: character',
        '    name: 林渊明',
        'outline:',
        '  central_conflict: 林渊对抗宗门黑幕',
        '  phases:',
        '    - id: p-1',
        '      title: 第一卷',
        '      goal: 林渊查明真相',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 初入雨夜',
        '    summary: 林渊与林渊明在长街交锋',
        'promise_registry:',
        '  promises:',
        '    - id: pr-1',
        '      title: 林渊的身世',
        '      description: 林渊为何持有钥匙',
        'scene_graph:',
        '  nodes:',
        '    - id: sc-1',
        '      title: 林渊夜探地库',
        '      summary: 林渊拿到密信',
        'relationship_graph:',
        '  nodes:',
        '    - id: rn-1',
        '      assetCardId: char-lin',
        '      label: 林渊',
        '  edges: []',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ch-0001.md'),
      '# 第一章\n林渊推开木门，看见林渊明正站在灯下。\n林渊冷笑一声。\n',
      'utf8',
    );

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      requestedName: '沈砚',
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.chapterReplacementCount).toBe(2); // "林渊明" protected!
    expect(preview.chapterMatches[0]?.locations).toHaveLength(2);
    expect(preview.structuredCounts.length).toBeGreaterThanOrEqual(4);

    // Wrong baselineHash rejected Fail-Closed
    await expect(
      executeEntityRename({
        projectPath: dir,
        target: { entityId: 'char-lin' },
        newName: '沈砚',
        expectedBaselineHash: 'bad-hash',
        permissionMode: 'execution',
      }),
    ).rejects.toThrow(EntityRenameError);

    // Atomic rollback if a mid-batch write throws!
    const originalChapter = readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8');
    const originalYaml = readFileSync(path.join(dir, 'project.yaml'), 'utf8');
    let writeCalls = 0;
    await expect(
      executeEntityRename({
        projectPath: dir,
        target: { entityId: 'char-lin' },
        newName: '沈砚',
        expectedBaselineHash: preview.baselineHash,
        permissionMode: 'execution',
        storage: {
          readText: async (rel) => {
            try {
              return readFileSync(path.join(dir, rel), 'utf8');
            } catch {
              return undefined;
            }
          },
          writeText: async (rel, content) => {
            writeCalls += 1;
            if (writeCalls === 2) throw new Error('simulated-disk-full');
            writeFileSync(path.join(dir, rel), content, 'utf8');
          },
          listChapterFiles: async () => ['chapters/ch-0001.md'],
          listSettingFiles: async () => [],
        },
      }),
    ).rejects.toMatchObject({ code: 'transaction-rolled-back' });
    // Rolled back cleanly to original state!
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8')).toBe(originalChapter);
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(originalYaml);

    // Genuine transactional execute
    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-lin' },
      newName: '沈砚',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
    });
    expect(execRes.ok).toBe(true);
    expect(execRes.chapterReplacements).toBe(2);
    const renamedChapter = readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8');
    expect(renamedChapter).toContain('沈砚推开木门，看见林渊明正站在灯下。');
    expect(renamedChapter).toContain('沈砚冷笑一声。');

    // One-click UndoPatch restores cleanly
    const undoRes = await undoEntityRename({
      patch: execRes.undoPatch,
      permissionMode: 'execution',
    });
    expect(undoRes.ok).toBe(true);
    expect(undoRes.skippedFiles).toHaveLength(0);
    expect(readFileSync(path.join(dir, 'chapters', 'ch-0001.md'), 'utf8')).toBe(originalChapter);

    // 3. TurnReverseUndo: LIFO multi-edit + safe skip when user manually edits a file after turn!
    const undoDir = mkdtempSync(path.join(tmpdir(), 'closure-w3a-undo-'));
    tempDirs.push(undoDir);
    mkdirSync(path.join(undoDir, 'chapters'), { recursive: true });
    writeFileSync(path.join(undoDir, 'chapters', 'a.md'), 'A-v0', 'utf8');
    writeFileSync(path.join(undoDir, 'chapters', 'b.md'), 'B-v0', 'utf8');

    const journal = new TurnWriteJournal();
    // Agent turn edits a.md twice (v0 -> v1 -> v2), edits b.md (v0 -> v1), and creates c.md
    writeFileSync(path.join(undoDir, 'chapters', 'a.md'), 'A-v1', 'utf8');
    journal.recordWrite({
      sessionId: 's-undo',
      turnId: 'turn-7',
      toolId: 'rewrite_passage',
      targetPath: 'chapters/a.md',
      existedBefore: true,
      beforeSnapshot: 'A-v0',
      afterContent: 'A-v1',
    });
    writeFileSync(path.join(undoDir, 'chapters', 'a.md'), 'A-v2', 'utf8');
    journal.recordWrite({
      sessionId: 's-undo',
      turnId: 'turn-7',
      toolId: 'rewrite_passage',
      targetPath: 'chapters/a.md',
      existedBefore: true,
      beforeSnapshot: 'A-v1',
      afterContent: 'A-v2',
    });
    writeFileSync(path.join(undoDir, 'chapters', 'b.md'), 'B-v1', 'utf8');
    journal.recordWrite({
      sessionId: 's-undo',
      turnId: 'turn-7',
      toolId: 'chapter_write',
      targetPath: 'chapters/b.md',
      existedBefore: true,
      beforeSnapshot: 'B-v0',
      afterContent: 'B-v1',
    });
    writeFileSync(path.join(undoDir, 'chapters', 'c.md'), 'C-new', 'utf8');
    journal.recordWrite({
      sessionId: 's-undo',
      turnId: 'turn-7',
      toolId: 'write_file',
      targetPath: 'chapters/c.md',
      existedBefore: false,
      beforeSnapshot: null,
      afterContent: 'C-new',
    });

    // User manually edits b.md AFTER the Agent turn!
    writeFileSync(path.join(undoDir, 'chapters', 'b.md'), 'B-user-manual-edit', 'utf8');

    const storage = createFsTurnUndoStorage(undoDir);
    const report = await journal.undoTurn('s-undo', 'turn-7', storage);
    expect(report.status).toBe('partial_with_skips');
    // Strictly LIFO order: seq 4 -> 3 -> 2 -> 1
    expect(report.processedOrder).toEqual([4, 3, 2, 1]);
    // a.md restored through LIFO (v2 -> v1 -> v0), c.md removed, b.md SAFELY SKIPPED!
    expect(readFileSync(path.join(undoDir, 'chapters', 'a.md'), 'utf8')).toBe('A-v0');
    expect(await storage.read('chapters/c.md')).toBeUndefined();
    expect(readFileSync(path.join(undoDir, 'chapters', 'b.md'), 'utf8')).toBe('B-user-manual-edit');
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]?.targetPath).toBe('chapters/b.md');
    expect(report.skipped[0]?.reason).toBe('user-modified-after-turn');
    expect(report.skipped[0]?.actualCurrentHash).toBe(computeTurnContentHash('B-user-manual-edit'));
  });

  it('R1 P0 regressions: adult_only Fail-Closed, extended secret patterns, nested settings & YAML comments, Draw commit/abort/CAS, TurnUndo A->B->C->B & missing snapshot, Overlay conflict recovery', async () => {
    // 1. finalContextInspector: canonical 'adult_only' + unknown scope Fail-Closed + title/session/turn redaction + new secret patterns + non-finite guards
    const preview = buildZeroLlmRecallPreview({
      query: 'test',
      tokenBudget: 1000,
      allowAdultTrack: false,
      candidates: [
        {
          id: 'c-adult-canonical',
          tier: 'tier2_story_canon_memory',
          kind: 'asset_card',
          title: 'Secret https://u:p@host.com',
          content: 'adult body',
          ratingScope: 'adult_only',
        },
        {
          id: 'c-unknown-scope',
          tier: 'tier2_story_canon_memory',
          kind: 'asset_card',
          title: 'BadScope',
          content: 'mystery',
          ratingScope: 'weird_scope' as never,
        },
        {
          id: 'c-ok',
          tier: 'tier2_story_canon_memory',
          kind: 'asset_card',
          title: 'Key ghp_123456789012345678901234',
          content:
            'AKIAIOSFODNN7EXAMPLE xoxb-1234567890-abcdef x-api-key: mysecretvalue123 -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
          ratingScope: 'general',
        },
      ],
    });
    expect(preview.included.map((i) => i.id)).toEqual(['c-ok']);
    expect(preview.excluded.map((e) => e.id)).toEqual(['c-adult-canonical', 'c-unknown-scope']);
    expect(preview.excluded[0]?.title).not.toContain('u:p@');
    expect(preview.included[0]?.title).not.toContain('ghp_');
    expect(preview.included[0]?.snippet).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(preview.included[0]?.snippet).not.toContain('xoxb-');
    expect(preview.included[0]?.snippet).not.toContain('PRIVATE KEY');

    expect(
      buildZeroLlmRecallPreview({
        query: 'x',
        tokenBudget: Number.NaN,
        candidates: [
          {
            id: 'a',
            tier: 'tier1_system_rules',
            kind: 'writing_rule',
            title: 't',
            content: 'hello',
          },
        ],
      }).tokenBudget,
    ).toBe(0);
    const insp = new FinalContextInspector(Number.NaN);
    expect(insp.maxSlots).toBe(FINAL_CONTEXT_INSPECTOR_MAX_SLOTS);
    const longPad = 'A'.repeat(2500);
    const snap = insp.record({
      sessionId: 'sess-sk-ant-1234567890abcdefghij',
      projectPath: 'C:/workspace/projects/insp-r1',
      turnId: 'turn-ghp_123456789012345678901234',
      compactionEpoch: 1,
      contextWindowTokens: 10000,
      tiers: [{ tier: 'tier1_system_rules', tokens: 100, itemCount: 1, labels: ['ok'] }],
      rawPayloadPreview: `${longPad} Bearer secret_beyond_2000_chars_token`,
    });
    expect(snap.sessionId).not.toContain('sk-ant-');
    expect(snap.turnId).not.toContain('ghp_');
    expect(snap.redactionCount).toBeGreaterThanOrEqual(3);

    // 2. entityRenameEngine: recursive settings/characters/*.md, status:'locked', YAML comment preservation + meta.version/updated_at, showcase-sandbox detection, structured codes
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w3a-r1-rename-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings', 'characters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        '# Top project comment MUST be preserved',
        'meta:',
        '  version: 3',
        'asset_cards:',
        '  - id: char-a',
        '    type: character',
        '    name: 阿青',
        '  - id: char-locked',
        '    type: character',
        '    name: 锁角',
        '    status: locked',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'settings', 'characters', 'char-a.md'),
      '# 阿青\n阿青出身江南。',
      'utf8',
    );

    const lockedPreview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-locked' },
      requestedName: '新锁角',
      actor: 'agent_tool',
    });
    expect(lockedPreview.blockers).toContain('entity_rename.blocker.locked_card_protected');
    expect(lockedPreview.blockerDetails[0]?.code).toBe(
      'entity_rename.blocker.locked_card_protected',
    );

    const okPreview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-a' },
      requestedName: '沈青',
      actor: 'agent_tool',
    });
    expect(okPreview.fileChanges.some((f) => f.filePath === 'settings/characters/char-a.md')).toBe(
      true,
    );
    const execOk = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-a' },
      newName: '沈青',
      expectedBaselineHash: okPreview.baselineHash,
      permissionMode: 'execution',
    });
    expect(execOk.ok).toBe(true);
    const updatedYaml = readFileSync(path.join(dir, 'project.yaml'), 'utf8');
    expect(updatedYaml).toContain('# Top project comment MUST be preserved');
    expect(updatedYaml).toContain('version: 4');
    expect(updatedYaml).toContain('updated_at:');
    expect(readFileSync(path.join(dir, 'settings', 'characters', 'char-a.md'), 'utf8')).toContain(
      '沈青出身江南',
    );

    // Showcase sandbox alias path blocked
    await expect(
      executeEntityRename({
        projectPath: 'C:/workspace/projects/showcase-sandbox/magical-girl-rice-shower',
        target: { entityId: 'char-a' },
        newName: 'X',
        expectedBaselineHash: 'abc',
        permissionMode: 'execution',
      }),
    ).rejects.toMatchObject({ code: 'showcase-sandbox-readonly' });

    // 3. DrawVariantsScheduler: duplicate direction.id, non-Error abort, CAS fail on deleted target, project-mismatch
    const drawSched = new DrawVariantsScheduler();
    await expect(
      drawSched.draw({
        projectPath: 'C:/workspace/projects/p1',
        basePrompt: 'test',
        directions: [
          { id: 'dup', label: 'A', stylePrompt: 'A' },
          { id: 'dup', label: 'B', stylePrompt: 'B' },
        ],
        generator: async () => 'x',
      }),
    ).rejects.toMatchObject({ code: 'duplicate-direction-id' });

    const abortCtrl = new AbortController();
    abortCtrl.abort('string-abort-reason');
    await expect(
      drawSched.draw({
        projectPath: 'C:/workspace/projects/p1',
        basePrompt: 'test',
        abort: abortCtrl.signal,
        directions: [
          { label: 'A', stylePrompt: 'A' },
          { label: 'B', stylePrompt: 'B' },
        ],
        generator: async () => 'x',
      }),
    ).rejects.toBe('string-abort-reason');

    const drawSess = await drawSched.draw({
      projectPath: 'C:/workspace/projects/p1',
      basePrompt: 'test',
      baselineText: 'original',
      directions: [
        { id: 'v1', label: 'A', stylePrompt: 'A' },
        { id: 'v2', label: 'B', stylePrompt: 'B' },
      ],
      generator: async ({ direction }) => `out-${direction.id}`,
    });
    await expect(
      drawSched.commitWinner({
        drawSessionId: drawSess.drawSessionId,
        winnerVariantId: 'v1',
        projectPath: 'C:/workspace/projects/p2',
        permissionMode: 'execution',
        writer: { writeWinner: async () => {} },
      }),
    ).rejects.toMatchObject({ code: 'project-mismatch' });
    await expect(
      drawSched.commitWinner({
        drawSessionId: drawSess.drawSessionId,
        winnerVariantId: 'v1',
        projectPath: 'C:/workspace/projects/p1',
        permissionMode: 'execution',
        writer: {
          readCurrentContent: async () => undefined,
          writeWinner: async () => {},
        },
      }),
    ).rejects.toMatchObject({ code: 'cas-hash-mismatch' });

    // 4. TurnReverseUndo: missing beforeSnapshot NEVER deletes existing file; A->B->C manually edited back to B skips BOTH seq 2 & seq 1; all_skipped status; projectPath guard
    const j2 = new TurnWriteJournal();
    j2.recordWrite({
      sessionId: 's-r1',
      turnId: 't-missing-snap',
      projectPath: 'C:/workspace/p1',
      toolId: 'write',
      targetPath: 'chapters/keep.md',
      existedBefore: true,
      beforeSnapshot: null,
      afterContent: 'AFTER',
    });
    let removed = false;
    const missingSnapReport = await j2.undoTurn(
      's-r1',
      't-missing-snap',
      {
        read: async () => 'AFTER',
        write: async () => {},
        remove: async () => {
          removed = true;
        },
      },
      { projectPath: 'C:/workspace/p1' },
    );
    expect(removed).toBe(false);
    expect(missingSnapReport.status).toBe('failed');
    expect(missingSnapReport.failed[0]?.error).toBe('missing-before-snapshot');

    await expect(
      j2.undoTurn(
        's-r1',
        't-missing-snap',
        { read: async () => 'AFTER', write: async () => {}, remove: async () => {} },
        { projectPath: 'C:/workspace/other-proj' },
      ),
    ).rejects.toThrow('project-mismatch');

    const j3 = new TurnWriteJournal();
    j3.recordWrite({
      sessionId: 's-r1',
      turnId: 't-abc',
      projectPath: 'C:/workspace/p1',
      toolId: 'w',
      targetPath: 'chapters/x.md',
      existedBefore: true,
      beforeSnapshot: 'A',
      afterContent: 'B',
    });
    j3.recordWrite({
      sessionId: 's-r1',
      turnId: 't-abc',
      projectPath: 'C:/workspace/p1',
      toolId: 'w',
      targetPath: 'chapters/x.md',
      existedBefore: true,
      beforeSnapshot: 'B',
      afterContent: 'C',
    });
    let diskX = 'B'; // Author manually edited C back to B!
    const abcReport = await j3.undoTurn(
      's-r1',
      't-abc',
      {
        read: async () => diskX,
        write: async (_p, c) => {
          diskX = c;
        },
        remove: async () => {},
      },
      { projectPath: 'C:/workspace/p1' },
    );
    expect(abcReport.status).toBe('all_skipped');
    expect(abcReport.skipped).toHaveLength(2);
    expect(diskX).toBe('B'); // NEVER clobbered back to A!

    // 5. ProposalOverlay: disjoint lineRanges on same target STILL conflict; deselecting recovers from conflict_blocked; deleted file triggers CAS drift
    const ov = createProposalOverlayManager();
    const o1 = ov.stageProposal('turn-r1', {
      projectPath: 'C:/workspace/p1',
      toolId: 'edit',
      targetPath: 'chapters/1.md',
      targetKind: 'chapter',
      summary: 'top',
      beforeContent: 'OLD',
      afterContent: 'NEW1',
      lineRange: { startLine: 1, endLine: 2 },
    });
    const o2 = ov.stageProposal('turn-r1', {
      projectPath: 'C:/workspace/p1',
      toolId: 'edit',
      targetPath: 'chapters/1.md',
      targetKind: 'chapter',
      summary: 'bottom',
      beforeContent: 'OLD',
      afterContent: 'NEW2',
      lineRange: { startLine: 10, endLine: 12 },
    });
    let disk1: string | undefined = 'OLD';
    const blockedCommit = await ov.commitSelected(
      'turn-r1',
      {
        readCurrentContent: async () => disk1,
        writeContent: async (_p, c) => {
          disk1 = c;
        },
      },
      { projectPath: 'C:/workspace/p1' },
    );
    expect(blockedCommit.ok).toBe(false);
    expect(blockedCommit.conflicts[0]?.kind).toBe('same-target-overlap');
    // Uncheck o2 -> conflict_blocked recovers cleanly and o1 commits!
    ov.setProposalSelection('turn-r1', o2.proposalId, false, 'C:/workspace/p1');
    const recoveredCommit = await ov.commitSelected(
      'turn-r1',
      {
        readCurrentContent: async () => disk1,
        writeContent: async (_p, c) => {
          disk1 = c;
        },
      },
      { projectPath: 'C:/workspace/p1' },
    );
    expect(recoveredCommit.ok).toBe(true);
    expect(recoveredCommit.appliedIds).toEqual([o1.proposalId]);
    expect(disk1).toBe('NEW1');

    // Deleted pre-existing file triggers CAS drift
    ov.stageProposal('turn-r1-del', {
      projectPath: 'C:/workspace/p1',
      toolId: 'edit',
      targetPath: 'chapters/gone.md',
      targetKind: 'chapter',
      summary: 'edit',
      beforeContent: 'EXISTED',
      afterContent: 'NEW',
    });
    const delCommit = await ov.commitSelected(
      'turn-r1-del',
      {
        readCurrentContent: async () => undefined,
        writeContent: async () => {},
      },
      { projectPath: 'C:/workspace/p1' },
    );
    expect(delCommit.ok).toBe(false);
    expect(delCommit.conflicts[0]?.kind).toBe('cas-hash-drift');
  });

  it('R2 P0 regressions: FinalContextInspector Fail-Closed project isolation, zero first-read-claims-ownership, evictProject & remoteToolProxy registration', () => {
    const insp = new FinalContextInspector(5);
    const projA = 'C:/workspace/projects/proj-alpha';
    const projB = 'C:/workspace/projects/proj-beta';
    const projC = 'C:/workspace/projects/proj-gamma';

    // 1. Zero first-read-claims-ownership: reading/clearing an unseen session with projB MUST NOT bind it to projB
    expect(insp.listSlots('fresh-sess', projB)).toEqual([]);
    expect(insp.getLatestSlot('fresh-sess', projB)).toBeUndefined();
    insp.clearSession('fresh-sess', projB);

    // projA can now record into 'fresh-sess' and claim ownership cleanly
    const recorded = insp.record({
      sessionId: 'fresh-sess',
      projectPath: projA,
      turnId: 'turn-a1',
      compactionEpoch: 0,
      contextWindowTokens: 100_000,
      tiers: [{ tier: 'tier1_system_rules', tokens: 500, itemCount: 1, labels: ['sys'] }],
      rawPayloadPreview: 'alpha payload',
    });
    expect(recorded.turnId).toBe('turn-a1');
    expect(insp.listSlots('fresh-sess', projA)).toHaveLength(1);

    // 2. Cross-project Fail-Closed isolation: projB rejected on listSlots / getLatestSlot / clearSession / record
    expect(() => insp.listSlots('fresh-sess', projB)).toThrow(
      'cocreation-kernel: inspector-project-mismatch',
    );
    expect(() => insp.getLatestSlot('fresh-sess', projB)).toThrow(
      'cocreation-kernel: inspector-project-mismatch',
    );
    expect(() => insp.clearSession('fresh-sess', projB)).toThrow(
      'cocreation-kernel: inspector-project-mismatch',
    );
    expect(() =>
      insp.record({
        sessionId: 'fresh-sess',
        projectPath: projB,
        turnId: 'turn-b1',
        compactionEpoch: 0,
        contextWindowTokens: 100_000,
        tiers: [{ tier: 'tier1_system_rules', tokens: 100, itemCount: 1, labels: ['sys'] }],
        rawPayloadPreview: 'beta hijack',
      }),
    ).toThrow('cocreation-kernel: inspector-project-mismatch');
    // Slots remain intact after rejected clearSession
    expect(insp.listSlots('fresh-sess', projA)).toHaveLength(1);

    // 3. evictProject removes all sessions for projA and returns count without affecting projC
    insp.record({
      sessionId: 'alpha-sess-2',
      projectPath: `${projA}/`, // trailing slash normalizes identically
      turnId: 'turn-a2',
      compactionEpoch: 0,
      contextWindowTokens: 100_000,
      tiers: [{ tier: 'tier1_system_rules', tokens: 200, itemCount: 1, labels: ['sys'] }],
      rawPayloadPreview: 'alpha 2',
    });
    insp.record({
      sessionId: 'gamma-sess-1',
      projectPath: projC,
      turnId: 'turn-c1',
      compactionEpoch: 0,
      contextWindowTokens: 100_000,
      tiers: [{ tier: 'tier1_system_rules', tokens: 300, itemCount: 1, labels: ['sys'] }],
      rawPayloadPreview: 'gamma 1',
    });
    expect(insp.evictProject(projA)).toBe(2);
    expect(insp.listSlots('fresh-sess', projA)).toEqual([]);
    expect(insp.listSlots('alpha-sess-2', projA)).toEqual([]);
    expect(insp.listSlots('gamma-sess-1', projC)).toHaveLength(1);
    expect(insp.evictProject(projA)).toBe(0);

    // 4. draw_variants and safe_entity_rename are registered as remoteToolProxy (routed to Shell cocreationToolHandlers)
    registry.__clearForTest();
    registerBuiltinTools();
    const drawDef = registry.get('draw_variants');
    const renameDef = registry.get('safe_entity_rename');
    expect(drawDef).toBeDefined();
    expect(renameDef).toBeDefined();
    expect(isRemoteProxyTool(drawDef!)).toBe(true);
    expect(isRemoteProxyTool(renameDef!)).toBe(true);
    expect(getLocalToolDefinition('draw_variants')).toBeUndefined();
    expect(getLocalToolDefinition('safe_entity_rename')).toBeUndefined();
  });

  it('P1-3: undoEntityRename fails-closed with zero partial rollback, aliases protect & block collisions, and settings/*.md preserves YAML frontmatter', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-p1m2-rename-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings'), { recursive: true });

    // 1. Alias collision blocks newName matching another card's alias & protects longer aliases containing oldName
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'asset_cards:',
        '  - id: c-lin',
        '    type: character',
        '    name: 林',
        '  - id: c-peer',
        '    type: character',
        '    name: 沈渊',
        '    aliases:',
        '      - 林师兄',
        '      - 断剑客',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(path.join(dir, 'chapters', 'ch-001.md'), '林向林师兄行礼。', 'utf8');
    writeFileSync(
      path.join(dir, 'settings', 'lin-bio.md'),
      [
        '---',
        'id: 林',
        'type: character',
        'linked_entities: [c-lin]',
        'rating_scope: adult_only',
        '---',
        '# 林的生平',
        '林与林师兄共同习剑。',
      ].join('\n'),
      'utf8',
    );

    // Colliding with another card's alias (`断剑客`) MUST produce a blocker
    const collisionPreview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'c-lin' },
      requestedName: '断剑客',
    });
    expect(collisionPreview.blockers).toContain('entity_rename.blocker.new_name_collision');

    // Valid rename (`林` -> `陆`): alias `林师兄` MUST be protected, and settings/*.md frontmatter `id: 林` MUST be untouched!
    const okPreview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'c-lin' },
      requestedName: '陆',
      allowAdult: true,
    });
    expect(okPreview.blockers).toEqual([]);
    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'c-lin' },
      newName: '陆',
      expectedBaselineHash: okPreview.baselineHash,
      permissionMode: 'execution',
      allowAdult: true,
    });
    expect(readFileSync(path.join(dir, 'chapters', 'ch-001.md'), 'utf8')).toBe('陆向林师兄行礼。');
    const updatedSetting = readFileSync(path.join(dir, 'settings', 'lin-bio.md'), 'utf8');
    expect(updatedSetting).toContain('id: 林\n');
    expect(updatedSetting).toContain('rating_scope: adult_only\n');
    expect(updatedSetting).toContain('# 陆的生平\n陆与林师兄共同习剑。');

    // 2. Half-rollback split-brain prevention: mutate ONE affected file (ch-001.md) -> undo MUST fail-closed and NOT revert settings/lin-bio.md or project.yaml!
    const settingAfterRename = updatedSetting;
    const yamlAfterRename = readFileSync(path.join(dir, 'project.yaml'), 'utf8');
    writeFileSync(
      path.join(dir, 'chapters', 'ch-001.md'),
      '陆向林师兄行礼。（作者手工续写）',
      'utf8',
    );

    const blockedUndo = await undoEntityRename({
      patch: execRes.undoPatch,
      permissionMode: 'execution',
      allowAdult: true,
    });
    expect(blockedUndo.ok).toBe(false);
    expect(blockedUndo.restoredFiles).toEqual([]);
    expect(blockedUndo.skippedFiles).toHaveLength(1);
    expect(blockedUndo.skippedFiles[0]?.filePath).toBe('chapters/ch-001.md');
    expect(readFileSync(path.join(dir, 'settings', 'lin-bio.md'), 'utf8')).toBe(settingAfterRename);
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(yamlAfterRename);
  });
});
