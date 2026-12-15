import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAbortedError, type RunSnapshot } from '../src/contracts/run';
import { createPermissionService } from '../src/runtime/permission';
import { RunStateStore } from '../src/runtime/runState';
import { isAbortError, throwIfAborted } from '../src/runtime/workflow/eventsAndGuards';
import {
  loadDualTrackChapterRecordsSync,
  resolveCrossChapterCanonContext,
} from '../src/writing-rules/dualTrackCanonIsolation';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function makeTempProjectDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.doUnmock('../src/lint/fictionRulesetLoader');
  const { closeDb } = await import('../src/agent/persistence');
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeDb(dir);
    rmBestEffort(dir);
  }
  vi.resetModules();
});

// ════════════════════════════════════════════════════════════════════════════
// 1. Micro P0-1 — session.ts: 有界 LRU 扫描 + accessOrder 同步防主进程冻死
// ════════════════════════════════════════════════════════════════════════════

describe('Micro P0-1: session.ts bounded eviction & accessOrder synchronization', () => {
  it('completes in milliseconds without infinite rotation when 25 running sessions exist', async () => {
    const projectPath = makeTempProjectDir('closure-r23-session-running-');
    const sessionMod = await import('../src/agent/session');

    const runningIds: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const s = sessionMod.createSession({ agentName: 'writer', projectPath });
      sessionMod.updateStatus(s.id, 'running');
      runningIds.push(s.id);
    }

    const startedAt = Date.now();
    // Touching existing running sessions & creating a new idle session must never hang
    for (const id of runningIds.slice(0, 5)) {
      expect(sessionMod.getSession(id)?.status).toBe('running');
    }
    const extraIdle = sessionMod.createSession({ agentName: 'writer', projectPath });
    expect(sessionMod.getSession(extraIdle.id)?.id).toBe(extraIdle.id);
    expect(Date.now() - startedAt).toBeLessThan(2_000);

    // All 25 running sessions remain intact in memory
    for (const id of runningIds) {
      expect(sessionMod.getSession(id)).toBeDefined();
    }
  });

  it('keeps accessOrder in sync on createSession/registerNativeEphemeralSession and evicts idle sessions while preserving running ones', async () => {
    const projectPath = makeTempProjectDir('closure-r23-session-lru-');
    const sessionMod = await import('../src/agent/session');

    const runningA = sessionMod.createSession({ agentName: 'writer', projectPath });
    const runningB = sessionMod.createSession({ agentName: 'writer', projectPath });
    sessionMod.updateStatus(runningA.id, 'running');
    sessionMod.updateStatus(runningB.id, 'running');

    // Create 22 idle sessions -> LRU cap (20) must evict the earliest idle sessions
    // without touching runningA / runningB or spinning infinitely
    const idleIds: string[] = [];
    const startedAt = Date.now();
    for (let i = 0; i < 22; i += 1) {
      const s = sessionMod.createSession({ agentName: 'writer', projectPath });
      idleIds.push(s.id);
    }

    // Touch both running sessions repeatedly: previously caused [a, b] -> [b, a] infinite loop
    expect(sessionMod.getSession(runningA.id)?.id).toBe(runningA.id);
    expect(sessionMod.getSession(runningB.id)?.id).toBe(runningB.id);
    expect(Date.now() - startedAt).toBeLessThan(2_000);

    // Earliest idle sessions evicted; newest idle sessions retained
    expect(sessionMod.getSession(idleIds[0]!)).toBeUndefined();
    expect(sessionMod.getSession(idleIds[1]!)).toBeUndefined();
    expect(sessionMod.getSession(idleIds[idleIds.length - 1]!)).toBeDefined();

    // Register 22 running native ephemeral children: must sync accessOrder & never freeze
    const ephemerals = [];
    for (let i = 0; i < 22; i += 1) {
      ephemerals.push(
        sessionMod.registerNativeEphemeralSession({
          id: `ephemeral-child-${i}`,
          parentId: runningA.id,
          agentName: 'researcher',
        }),
      );
    }
    expect(sessionMod.getSession(runningA.id)?.id).toBe(runningA.id);
    expect(sessionMod.getSession('ephemeral-child-0')?.status).toBe('running');
    expect(sessionMod.getSession('ephemeral-child-21')?.status).toBe('running');

    // Release ephemeral children cleanly
    for (const ep of ephemerals) {
      sessionMod.releaseNativeEphemeralSession(ep);
    }
    expect(sessionMod.getSession('ephemeral-child-0')).toBeUndefined();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. Micro P1-1 — eventsAndGuards.ts & subagent.ts: 统一识别 Error(name='AbortError')
// ════════════════════════════════════════════════════════════════════════════

describe('Micro P1-1: unified isAbortError across eventsAndGuards and subagent', () => {
  it('recognizes DOMException(AbortError) and Error subclasses with name === "AbortError"', () => {
    class FakeCodexCancellationError extends Error {
      readonly name = 'AbortError';
      constructor() {
        super('codex turn cancelled');
      }
    }

    const cliAbortErr = new Error('antigravity-cli generation aborted');
    cliAbortErr.name = 'AbortError';

    const dummySnapshot: RunSnapshot = {
      runId: 'run-abort-test',
      status: 'aborted',
      currentNodeId: 'writer',
      projectPath: '/tmp/fake',
      completedNodes: [],
      pendingNodes: [],
      artifacts: {},
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };

    const controller = new AbortController();
    controller.abort(cliAbortErr);
    let thrownFromHelper: unknown;
    try {
      throwIfAborted(controller.signal);
    } catch (err) {
      thrownFromHelper = err;
    }

    expect(isAbortError(new DOMException('Aborted', 'AbortError'))).toBe(true);
    expect(isAbortError(new FakeCodexCancellationError())).toBe(true);
    expect(isAbortError(cliAbortErr)).toBe(true);
    expect(isAbortError(new ChainAbortedError(dummySnapshot))).toBe(true);
    expect(isAbortError(thrownFromHelper)).toBe(true);

    // Non-abort errors remain false
    expect(isAbortError(new Error('network timeout'))).toBe(false);
    expect(isAbortError(new TypeError('bad input'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });

  it('settles background/resumed subagents as aborted and does not pollute retainedSyncReceipts on Error-subclass AbortError', async () => {
    const projectPath = makeTempProjectDir('closure-r23-subagent-abort-');
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSubagentRuntime } = await import('../src/runtime/subagent');
    const { addMessage } = await import('../src/agent/session');

    const permission = createPermissionService({
      rules: [{ action: 'allow', class: 'read', pattern: /^read_/ }],
    });
    const runState = new RunStateStore();
    const runtime = createWorkflowRuntime({ permission });
    const parent = runtime.createSession({ agentName: 'leader', projectPath });
    const subagents = createSubagentRuntime({
      runtime,
      narrowPermission: () => permission,
      runState,
    });

    class CodexLikeAbortError extends Error {
      readonly name = 'AbortError';
    }

    // 1. Sync dispatch aborted by Error subclass must NOT retain prior receipts
    await expect(
      subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'Investigate lore',
        complete: async ({ session }) => {
          addMessage(session.id, {
            id: 'tool-msg-1',
            role: 'tool',
            content: '',
            createdAt: Date.now(),
            toolResults: [
              { toolCallId: 'c1', toolName: 'recall_story', output: 'aborted partial receipt' },
            ],
          });
          throw new CodexLikeAbortError('cancelled by author');
        },
      }),
    ).rejects.toThrow('cancelled by author');

    let secondPrompt = '';
    await subagents.dispatch({
      parentSessionId: parent.id,
      role: 'researcher',
      prompt: 'Fresh task after cancel',
      complete: async ({ prompt }) => {
        secondPrompt = prompt;
        return { content: 'clean' };
      },
    });
    expect(secondPrompt).toBe('Fresh task after cancel');
    expect(secondPrompt).not.toContain('recovered_prior_tool_receipts');

    // Control: non-abort error DOES retain receipts
    await expect(
      subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'Network flaky task',
        complete: async ({ session }) => {
          addMessage(session.id, {
            id: 'tool-msg-2',
            role: 'tool',
            content: '',
            createdAt: Date.now(),
            toolResults: [
              { toolCallId: 'c2', toolName: 'recall_story', output: 'recoverable receipt' },
            ],
          });
          throw new Error('ECONNRESET');
        },
      }),
    ).rejects.toThrow('ECONNRESET');

    // Unrelated prompt does NOT inherit receipts from a different failed task (retry-key isolation)
    let unrelatedPrompt = '';
    await subagents.dispatch({
      parentSessionId: parent.id,
      role: 'researcher',
      prompt: 'Retry after network error',
      complete: async ({ prompt }) => {
        unrelatedPrompt = prompt;
        return { content: 'isolated' };
      },
    });
    expect(unrelatedPrompt).toBe('Retry after network error');
    expect(unrelatedPrompt).not.toContain('<recovered_prior_tool_receipts');

    // Retrying the SAME failed prompt DOES recover retained prior tool receipts
    let retryPrompt = '';
    await subagents.dispatch({
      parentSessionId: parent.id,
      role: 'researcher',
      prompt: 'Network flaky task',
      complete: async ({ prompt }) => {
        retryPrompt = prompt;
        return { content: 'recovered' };
      },
    });
    expect(retryPrompt).toContain('<recovered_prior_tool_receipts');
    expect(retryPrompt).toContain('recoverable receipt');

    // 2. Background dispatch aborted by plain Error(name='AbortError') settles as 'aborted'
    const bgAbort = new AbortController();
    const bgHandle = subagents.dispatchBackground({
      parentSessionId: parent.id,
      role: 'researcher',
      prompt: 'Background research',
      signal: bgAbort.signal,
      complete: async () => {
        const cliAbort = new Error('cli cancelled');
        cliAbort.name = 'AbortError';
        throw cliAbort;
      },
    });
    const bgOutcome = await bgHandle.outcome;
    expect(bgOutcome).toEqual({ status: 'aborted' });
    expect(bgHandle.session.status).toBe('aborted');
    expect(runState.getSnapshot(bgHandle.childSessionId)?.status).toBe('aborted');

    // 3. Resume background aborted by Error(name='AbortError') also settles as 'aborted'
    const resumeHandle = subagents.resumeBackground({
      childSession: bgHandle.session,
      parentSession: parent,
      role: 'researcher',
      prompt: 'Resume background research',
      signal: new AbortController().signal,
      complete: async () => {
        throw new CodexLikeAbortError('resumed run cancelled');
      },
    });
    const resumeOutcome = await resumeHandle.outcome;
    expect(resumeOutcome).toEqual({ status: 'aborted' });
    expect(resumeHandle.session.status).toBe('aborted');
    expect(runState.getSnapshot(resumeHandle.childSessionId)?.status).toBe('aborted');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. Micro P1-2 — dualTrackCanonIsolation.ts: BOM + 闭合行尾空白 frontmatter 解析
// ════════════════════════════════════════════════════════════════════════════

describe('Micro P1-2: dualTrackCanonIsolation BOM & trailing-whitespace frontmatter parsing', () => {
  it('parses UTF-8 BOM & trailing-whitespace frontmatter and blocks restricted chapter leakage into previousChapterTail', () => {
    const projectDir = makeTempProjectDir('closure-r23-dual-bom-');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

    // project.yaml deliberately omits distribution_mode / canon_memory_policy so frontmatter is authoritative
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'meta:',
        '  id: proj-bom-test',
        '  title: BOM双轨测试',
        'novel:',
        '  chapters:',
        '    - id: ch_12',
        '      title: 第12章',
        '      sort_order: 0',
        '    - id: ch_12_5',
        '      title: 第12.5章',
        '      sort_order: 1',
        '    - id: ch_12_6',
        '      title: 平行番外',
        '      sort_order: 2',
        '    - id: ch_12_7',
        '      title: 空正文BOM章',
        '      sort_order: 3',
        '    - id: ch_13',
        '      title: 第13章',
        '      sort_order: 4',
      ].join('\n'),
      'utf-8',
    );

    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_12.md'),
      '---\nchapter_kind: mainline\ndistribution_mode: public_platform\n---\n第12章公开安全尾段原文。',
      'utf-8',
    );

    // UTF-8 BOM + trailing spaces/tabs on both opening & closing --- with CRLF
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_12_5.md'),
      '\uFEFF---  \r\nchapter_kind: interlude_bonus\r\ndistribution_mode: internal_unlocked\r\ncanon_memory_policy: facts_only_sanitized\r\nsanitized_fact_summary: 两人于画舫夜谈后达成同盟\r\n--- \t \r\n【绝密12.5带BOM内部高尺度原文】绝对禁止泄漏进第13章！',
      'utf-8',
    );

    // UTF-8 BOM + trailing spaces on closing --- for isolated_if_branch
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_12_6.md'),
      '\uFEFF---\nchapter_kind: side_story\ncanon_memory_policy: isolated_if_branch\n---   \n【绝密IF平行番外带BOM原文】绝对不可见！',
      'utf-8',
    );

    // Frontmatter-only BOM chapter with closing --- + trailing spaces at EOF (no trailing newline)
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_12_7.md'),
      '\uFEFF---\ndistribution_mode: internal_unlocked\n---  ',
      'utf-8',
    );

    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_13.md'),
      '---\nchapter_kind: mainline\ndistribution_mode: public_platform\n---\n',
      'utf-8',
    );

    const records = loadDualTrackChapterRecordsSync(projectDir, undefined, { includeBodies: true });
    const rec125 = records.find((r) => r.id === 'ch_12_5');
    const rec126 = records.find((r) => r.id === 'ch_12_6');
    const rec127 = records.find((r) => r.id === 'ch_12_7');

    expect(rec125?.distributionMode).toBe('internal_unlocked');
    expect(rec125?.canonMemoryPolicy).toBe('facts_only_sanitized');
    expect(rec125?.sanitizedFactSummary).toBe('两人于画舫夜谈后达成同盟');
    expect(rec125?.bodyText).toBe('【绝密12.5带BOM内部高尺度原文】绝对禁止泄漏进第13章！');

    expect(rec126?.canonMemoryPolicy).toBe('isolated_if_branch');
    expect(rec127?.distributionMode).toBe('internal_unlocked');
    expect(rec127?.bodyText).toBe('');

    const ctx = resolveCrossChapterCanonContext({
      chapters: records,
      targetChapterId: 'ch_13',
      bookDistributionProfile: 'dual_track_hybrid',
    });

    expect(ctx.tailSourceChapterId).toBe('ch_12');
    expect(ctx.previousChapterTail).toBe('第12章公开安全尾段原文。');
    expect(ctx.previousChapterTail).not.toContain('绝密12.5');
    expect(ctx.previousChapterTail).not.toContain('绝密IF');
    expect(ctx.isolatedRawChapterIds).toContain('ch_12_5');
    expect(ctx.isolatedRawChapterIds).toContain('ch_12_6');
    expect(ctx.isolatedRawChapterIds).toContain('ch_12_7');
    expect(ctx.sanitizedBridgeFacts).toEqual(['两人于画舫夜谈后达成同盟']);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. Micro P2-1 — auditRescue.ts: vipWordCountFloor 透传 + 正则标志集合去重
// ════════════════════════════════════════════════════════════════════════════

describe('Micro P2-1: auditRescue vipWordCountFloor forwarding & deduplicated regex flags', () => {
  it('forwards deps.vipWordCountFloor into runAuditRescue single-patch guard validation', async () => {
    const projectDir = makeTempProjectDir('closure-r23-audit-floor-');
    const { runAuditRescue } = await import('../src/writing-rules/auditRescue');

    const safePrefix = '夜雨敲打着旧宅青瓦，长廊尽头灯火微晃。';
    const redlineSentence = '两人在榻间赤身裸体呻吟喘息久久不散。';
    const safeSuffix = '破晓时分雨势渐歇，马车已在门外备妥。';
    const originalText = `${safePrefix}${redlineSentence}${safeSuffix}`;
    const originalTotalChars = Array.from(originalText).length;

    // Candidate is slightly shorter (~90% of anchor: passes [0.85, 1.15] ratio),
    // but pushes total chapter chars below vipWordCountFloor === originalTotalChars
    const shorterCleanCandidate = '窗外骤雨轻敲琉璃灯影摇曳微光。'; // 15 chars vs 17 chars (~0.88)
    const rejectedRes = await runAuditRescue(
      {
        projectPath: projectDir,
        chapterId: 'ch_floor',
        platformHitKeywords: [],
        manualRanges: [],
        preserveWordCount: true,
        strictnessLevel: 'standard_platform',
        preferredStrategy: 'imagery_metaphor',
      },
      {
        chapterText: originalText,
        vipWordCountFloor: originalTotalChars,
        saveSnapshot: false,
        generateCandidate: async () => shorterCleanCandidate,
      },
    );

    expect(rejectedRes.anchors).toHaveLength(1);
    expect(rejectedRes.candidates).toHaveLength(0);
    expect(rejectedRes.manualInterventionRequired).toBe(true);

    // Control: candidate maintaining >= vipWordCountFloor passes
    const floorSafeCandidate = '窗外骤雨轻敲琉璃，案前烛火轻颤微晃不息。'; // 19 chars vs 17 chars (~1.12)
    const acceptedRes = await runAuditRescue(
      {
        projectPath: projectDir,
        chapterId: 'ch_floor',
        platformHitKeywords: [],
        manualRanges: [],
        preserveWordCount: true,
        strictnessLevel: 'standard_platform',
        preferredStrategy: 'imagery_metaphor',
      },
      {
        chapterText: originalText,
        vipWordCountFloor: originalTotalChars,
        saveSnapshot: false,
        generateCandidate: async () => floorSafeCandidate,
      },
    );

    expect(acceptedRes.candidates.length).toBeGreaterThan(0);
    expect(acceptedRes.manualInterventionRequired).toBeUndefined();
  });

  it('deduplicates custom pack regex flags containing "u" (e.g. "iu") instead of producing invalid "iugu"', async () => {
    vi.resetModules();
    vi.doMock('../src/lint/fictionRulesetLoader', () => ({
      loadClosureFictionCatalog: async () => ({
        packs: {
          'platform-audit-redline': {
            packId: 'platform-audit-redline',
            fromDisk: false,
            filePath: null,
            rules: [],
            densityRules: [],
            cooccurrenceRules: [],
            regexRules: [
              {
                id: 'custom-iu-flag-rule',
                namespace: 'platform-audit-redline',
                ruleset: 'platform-audit-redline',
                title: '自定义 iu 标志测试规则',
                level: 'high',
                review: 'auto',
                fixability: 'manual',
                scope: { include: ['prose'], exclude: [] },
                detector: {
                  type: 'regex',
                  targets: ['ForbiddenCustomToken'],
                  flags: 'iu',
                },
                action: { type: 'suggest', message: 'replace' },
              },
              {
                id: 'custom-g-only-flag-rule',
                namespace: 'platform-audit-redline',
                ruleset: 'platform-audit-redline',
                title: '自定义 g 标志测试规则',
                level: 'medium',
                review: 'auto',
                fixability: 'manual',
                scope: { include: ['prose'], exclude: [] },
                detector: {
                  type: 'regex',
                  targets: ['UnicodeFlagProbe'],
                  flags: 'g',
                },
                action: { type: 'suggest', message: 'replace' },
              },
            ],
          },
        },
      }),
    }));

    const { scanPlatformAuditRedlines } = await import('../src/writing-rules/auditRescue');
    const hits = await scanPlatformAuditRedlines(
      '前文平静无事。这段出现了 forbiddencustomtoken 需要命中。中间穿插一段安全过渡句。后段还有 UnicodeFlagProbe 也需命中。',
    );

    expect(hits).toHaveLength(2);
    expect(hits[0]?.matchedTerms).toContain('forbiddencustomtoken');
    expect(hits[0]?.riskLevel).toBe('high_redline');
    expect(hits[1]?.matchedTerms).toContain('UnicodeFlagProbe');
    expect(hits[1]?.riskLevel).toBe('medium_review_risk');
  });

  it('skips UTF-8 BOM & trailing-whitespace frontmatter in scanPlatformAuditRedlines without false positives', async () => {
    const { scanPlatformAuditRedlines } = await import('../src/writing-rules/auditRescue');

    // Redline words only appear inside BOM + trailing-whitespace frontmatter; body is completely clean
    const bomFrontmatterCleanBody =
      '\uFEFF---  \r\ntitle: 赤身裸体与呻吟喘息元数据\r\ndistribution_mode: public_platform\r\n--- \t \r\n夜雨敲打着旧宅青瓦，长廊尽头灯火微晃。';
    const cleanHits = await scanPlatformAuditRedlines(bomFrontmatterCleanBody);
    expect(cleanHits).toHaveLength(0);

    // Frontmatter-only BOM document closed at EOF without trailing newline
    const bomFrontmatterOnlyEof = '\uFEFF---\ntitle: 赤身裸体\n---  ';
    expect(await scanPlatformAuditRedlines(bomFrontmatterOnlyEof)).toHaveLength(0);

    // Body redline after BOM + trailing-whitespace frontmatter is still accurately flagged (excluding frontmatter)
    const bomFrontmatterWithBodyHit =
      '\uFEFF---  \r\ntitle: 赤身裸体元数据\r\n---  \r\n前文正常。两人肉体交缠直至天明。后文正常。';
    const bodyHits = await scanPlatformAuditRedlines(bomFrontmatterWithBodyHit);
    expect(bodyHits).toHaveLength(1);
    expect(bodyHits[0]?.originalText).toBe('两人肉体交缠直至天明。');
    expect(bodyHits[0]?.matchedTerms).toContain('肉体交缠');
  });
});
