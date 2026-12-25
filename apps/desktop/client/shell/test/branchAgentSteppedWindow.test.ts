import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerationMessage } from '@closure/shared-contracts';

vi.mock('@closure/creative-domains/runtime/deepInquiry/branchGitPlumbing', () => ({
  hasShadowTreeChangesSinceCommit: vi.fn(async () => false),
  commitShadowTreeToProjectBranch: vi.fn(),
  computeGitBlobOid: vi.fn(() => '0'.repeat(40)),
  readCommitFileMap: vi.fn(async () => new Map()),
  readWorkingTreeTrackedFileMap: vi.fn(async () => new Map()),
}));

import { runDeepInquiryBranchWriter } from '../main/runtime/deepInquiry/branchAgentRunner';
import type { BranchKnowledgeParitySnapshot } from '@closure/creative-domains/runtime/deepInquiry/branchKnowledgeParity';
import { foldBranchMessagesSteppedInPlace } from '@closure/creative-domains/runtime/deepInquiryKvHelpers';

function hashMessages(msgs: readonly GenerationMessage[]): string {
  return createHash('sha256').update(JSON.stringify(msgs)).digest('hex');
}

describe('DeepInquiry branchAgentRunner stepped sliding window folding (P1-12B)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('folds oldest oversized tool outputs on K=4 stepped boundaries inside multi-turn runDeepInquiryBranchWriter while keeping subsequent prefixes byte-identical and preserving signatures & toolCallId pairs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-branch-stepped-'));
    tempDirs.push(tmpDir);

    const observedTurns: Array<{ turnIndex: number; messages: GenerationMessage[] }> = [];
    const mockKnowledge: BranchKnowledgeParitySnapshot = {
      assembledSystemContextMarkdown: '## Branch Knowledge Baseline\nStay faithful to canon.',
      skillCatalog: {
        byName: new Map(),
        all: [],
        blockedSkills: [],
      },
      pinnedCraftGuideIds: [],
      pinnedCraftReminderMarkdown: '',
      hindsightSummaryMarkdown: '',
      writingRulesSummaryMarkdown: '',
      liveStoryContextMarkdown: '',
      materialsSummaryMarkdown: '',
    } as unknown as BranchKnowledgeParitySnapshot;

    const totalPlannedTurns = 10;
    const result = await runDeepInquiryBranchWriter({
      runId: 'run-stepped-kv-01',
      mainProjectPath: tmpDir,
      shadowWorkspacePath: tmpDir,
      branchName: 'di/run-stepped-kv-01',
      baseCommitOid: 'a'.repeat(40),
      effectiveRatingTrack: 'all_ages',
      goal: '验证 24 轮写手循环阶梯滑窗折叠保前缀稳定',
      synthesizedFindingsMarkdown: '请连续核查章节与设定后收束。',
      maxTurns: totalPlannedTurns,
      softContextTokenThreshold: 3_600,
      knowledgeOverride: mockKnowledge,
      modelTurnDriver: async ({ messages, turnIndex }) => {
        // Snapshot exact message array handed to the model at each turn
        observedTurns.push({
          turnIndex,
          messages: messages.map((m) => ({ ...m })),
        });
        if (turnIndex < totalPlannedTurns) {
          return {
            text: `核查第 ${turnIndex} 轮线索`,
            ...(turnIndex === 1
              ? { reasoning: '关键推理链', reasoningSignature: 'sig-branch-turn-1' }
              : {}),
            toolCalls: [
              {
                id: `tc-branch-${turnIndex}`,
                name: 'recall_story',
                arguments: { query: `clue-${turnIndex}` },
              },
            ],
          };
        }
        return { text: '全部核查完毕，无需文件变更。' };
      },
      toolExecutor: async ({ args }) => {
        const q = String((args as { query?: string }).query ?? '');
        const idx = Number(q.replace('clue-', '')) || 1;
        // Turns 1-4 return oversized outputs so turn 5 crosses softContextTokenThreshold with 2+ eligible older tool outputs; turns 5-9 stay compact
        const payloadSize = idx <= 4 ? 2_900 : 100;
        return {
          ok: true,
          output: `TOOL_HEAD_${idx} ${'文'.repeat(payloadSize)} TOOL_TAIL_${idx}`,
        };
      },
    });

    expect(result.status).toBe('empty');
    expect(observedTurns).toHaveLength(totalPlannedTurns);

    const firstFoldedTurnIdx = observedTurns.findIndex((snap) =>
      snap.messages.some((m) => m.role === 'tool' && m.content.includes('[branch-stepped-fold:')),
    );
    expect(firstFoldedTurnIdx).toBeGreaterThanOrEqual(2);
    expect(firstFoldedTurnIdx + 2).toBeLessThan(observedTurns.length);

    const foldedSnap = observedTurns[firstFoldedTurnIdx]!;
    const stablePrefixLen = foldedSnap.messages.length;
    const stablePrefixHash = hashMessages(foldedSnap.messages.slice(0, stablePrefixLen));

    // Following turns keep the already-folded prefix 100% byte-identical so cacheControl: true stays hot!
    for (let offset = 1; offset <= 2; offset += 1) {
      const nextSnap = observedTurns[firstFoldedTurnIdx + offset]!;
      expect(hashMessages(nextSnap.messages.slice(0, stablePrefixLen))).toBe(stablePrefixHash);
    }

    // Invariants: system & initial user prompt intact, reasoningSignature untouched, toolCallId preserved
    const finalMessages = observedTurns[observedTurns.length - 1]!.messages;
    expect(finalMessages[0]?.role).toBe('system');
    expect(finalMessages[1]?.role).toBe('user');
    const signedMsg = finalMessages.find(
      (m) => m.role === 'assistant' && m.reasoningSignature === 'sig-branch-turn-1',
    );
    expect(signedMsg).toBeDefined();
    const foldedToolMsgs = finalMessages.filter(
      (m): m is Extract<GenerationMessage, { role: 'tool' }> =>
        m.role === 'tool' && m.content.includes('[branch-stepped-fold:'),
    );
    expect(foldedToolMsgs.length).toBeGreaterThanOrEqual(1);
    for (const tm of foldedToolMsgs) {
      expect(tm.toolCallId).toMatch(/^tc-branch-\d+$/);
    }
  });

  it('foldBranchMessagesSteppedInPlace is a no-op under softTokenThreshold and protects tail messages', () => {
    const msgs: GenerationMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'brief' },
      { role: 'tool', toolCallId: 't1', content: 'x'.repeat(2_000) },
    ];
    const res = foldBranchMessagesSteppedInPlace(msgs, { softTokenThreshold: 50_000 });
    expect(res.foldedCount).toBe(0);
    expect(msgs[2]?.content).not.toContain('[branch-stepped-fold:');
  });
});
