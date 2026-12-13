import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadDualTrackChapterRecordsSync,
  stripStructuredRestrictedBlocks,
} from '../src/writing-rules/dualTrackCanonIsolation';
import {
  BG_TASK_TIMEOUT_MS,
  BgTaskRegistry,
  MAX_BG_PER_PROJECT,
  saveBgTaskRecords,
  type BgTaskOutcome,
} from '../src/runtime/bgTasks';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferredOutcome(): {
  promise: Promise<BgTaskOutcome>;
  resolve: (v: BgTaskOutcome) => void;
} {
  let resolve!: (v: BgTaskOutcome) => void;
  const promise = new Promise<BgTaskOutcome>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      closeDb(dir);
    } catch {
      /* ignore */
    }
    rmBestEffort(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Round 27 [Micro P0-1]: stripStructuredRestrictedBlocks aligned with Shell restrictedBlockSanitizer', () => {
  it('suppresses entire document when YAML frontmatter is adult-restricted (BOM, CRLF, trailing spaces, all keys)', () => {
    const adultDocs = [
      '\uFEFF---  \t\r\nrating_scope: adult_only\r\n--- \t\r\n公开外观段落绝不能泄漏',
      '---\nadult_only: true\n---\n整篇受限正文一\n\n整篇受限正文二',
      '---\nexplicitAdult: true\n---\n敏感正文内容',
      '---\ndistribution_mode: internal_unlocked\n---\n内部解限章全文',
      '---\ncontent_rating: r18\n---\nR18 正文',
      '---\ntags:\n  - 都市\n  - R18\n---\n带 R18 标签正文',
      '---\ncontent_rating:\n  sex: S4\n---\n对象形态 S4 正文',
      '---\ncanon_memory_policy: facts_only_sanitized\n---\n12.5 间章原文',
      '---\nrating_scope: adult_only\n  broken: [unclosed\n---\n畸形 YAML 回退正文',
    ];
    for (const doc of adultDocs) {
      expect(
        stripStructuredRestrictedBlocks(doc, { stripAuthorOnly: false, stripAdultOnly: true }),
      ).toBe('');
      expect(
        stripStructuredRestrictedBlocks(doc, { stripAuthorOnly: false, stripAdultOnly: false }),
      ).toBe(doc);
    }
  });

  it('suppresses entire document when YAML frontmatter is author_only and stripAuthorOnly is true', () => {
    const authorDocs = [
      '\uFEFF---\r\nvisibility: author_only\r\n---\r\n作者私密大纲',
      '---\nauthor_only: true\n---\n绝不给角色看的伏笔',
      '---\nauthorOnly: true\n---\n作者限定秘密',
    ];
    for (const doc of authorDocs) {
      expect(
        stripStructuredRestrictedBlocks(doc, { stripAuthorOnly: true, stripAdultOnly: false }),
      ).toBe('');
      expect(
        stripStructuredRestrictedBlocks(doc, { stripAuthorOnly: false, stripAdultOnly: true }),
      ).toContain('---');
    }
  });

  it('handles empty frontmatter without swallowing body up to a later horizontal rule', () => {
    const doc = '\uFEFF--- \t\r\n--- \t\r\n公开正文第一段。\r\n\r\n---\r\n公开正文第二段。';
    const out = stripStructuredRestrictedBlocks(doc, {
      stripAuthorOnly: true,
      stripAdultOnly: true,
    });
    expect(out).toContain('公开正文第一段。');
    expect(out).toContain('公开正文第二段。');

    const safeFm = '---\ntitle: 普通公开章节\ntags: [日常]\n---\n正常公开正文。';
    expect(
      stripStructuredRestrictedBlocks(safeFm, { stripAuthorOnly: true, stripAdultOnly: true }),
    ).toContain('正常公开正文。');
  });

  it('strips closed and unclosed XML <adult_only> / <author_only> spans (unclosed Fail-Closed to EOF)', () => {
    const closedXml = [
      '公开开场。',
      '<adult_only scope="r18">',
      '秘密第一段。',
      '',
      '秘密第二段。',
      '</adult_only>',
      '公开收尾。',
    ].join('\n');
    const resClosed = stripStructuredRestrictedBlocks(closedXml, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(resClosed).toContain('公开开场。');
    expect(resClosed).toContain('公开收尾。');
    expect(resClosed).not.toContain('秘密第一段');
    expect(resClosed).not.toContain('秘密第二段');

    const unclosedXml = '公开开场。\n<adult_only level="max">\n未闭合秘密段一\n\n未闭合秘密段二';
    const resUnclosed = stripStructuredRestrictedBlocks(unclosedXml, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(resUnclosed).toBe('公开开场。');

    const closedAuthorXml =
      '公开前文。\n<author_only note="hint">作者秘密</author_only>\n公开后文。';
    const resAuthor = stripStructuredRestrictedBlocks(closedAuthorXml, {
      stripAuthorOnly: true,
      stripAdultOnly: false,
    });
    expect(resAuthor).toContain('公开前文。');
    expect(resAuthor).toContain('公开后文。');
    expect(resAuthor).not.toContain('作者秘密');

    const unclosedAuthorXml = '公开前文。\n<author_only>\n未闭合作者秘密\n\n后续不可放行';
    expect(
      stripStructuredRestrictedBlocks(unclosedAuthorXml, {
        stripAuthorOnly: true,
        stripAdultOnly: false,
      }),
    ).toBe('公开前文。');
  });

  it('strips closed and unclosed HTML comment spans for adult_only and author_only', () => {
    const closedHtml =
      '公开前文。\n<!-- adult_only -->\n隐藏段1\n\n隐藏段2\n<!-- /adult_only -->\n公开后文。';
    const outClosed = stripStructuredRestrictedBlocks(closedHtml, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(outClosed).toContain('公开前文。');
    expect(outClosed).toContain('公开后文。');
    expect(outClosed).not.toContain('隐藏段1');
    expect(outClosed).not.toContain('隐藏段2');

    const unclosedHtml = '公开前文。\n<!-- adult_only -->\n未闭合隐藏段1\n\n未闭合隐藏段2';
    expect(
      stripStructuredRestrictedBlocks(unclosedHtml, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }),
    ).toBe('公开前文。');

    const unclosedAuthorHtml = '公开前文。\n<!-- author_only -->\n未闭合作者私密\n\n尾巴';
    expect(
      stripStructuredRestrictedBlocks(unclosedAuthorHtml, {
        stripAuthorOnly: true,
        stripAdultOnly: false,
      }),
    ).toBe('公开前文。');
  });

  it('strips paired multi-paragraph bracket fences and standalone unclosed bracket blocks while preserving heading/paragraph semantics', () => {
    const pairedBracket = [
      '公开前段。',
      '[adult_only]',
      '多段秘密一。',
      '',
      '多段秘密二。',
      '[/adult_only]',
      '',
      '公开后段。',
    ].join('\n');
    const outPaired = stripStructuredRestrictedBlocks(pairedBracket, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(outPaired).toContain('公开前段。');
    expect(outPaired).toContain('公开后段。');
    expect(outPaired).not.toContain('多段秘密一');
    expect(outPaired).not.toContain('多段秘密二');

    const pairedAuthorBracket = '公开A\n[author_only]\n作者一\n\n作者二\n[/author_only]\n公开B';
    const outAuthorPaired = stripStructuredRestrictedBlocks(pairedAuthorBracket, {
      stripAuthorOnly: true,
      stripAdultOnly: false,
    });
    expect(outAuthorPaired).toContain('公开A');
    expect(outAuthorPaired).toContain('公开B');
    expect(outAuthorPaired).not.toContain('作者一');
    expect(outAuthorPaired).not.toContain('作者二');

    // Standalone-line unclosed bracket block truncates Fail-Closed to EOF (even with leading BOM)
    const unclosedStandalone =
      '\uFEFF公开开头。\r\n[ADULT_ONLY]  \r\n未闭合第一段\r\n\r\n未闭合第二段';
    expect(
      stripStructuredRestrictedBlocks(unclosedStandalone, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }),
    ).toBe('公开开头。');

    const unclosedStandaloneAuthor = '公开开头。\n  [AUTHOR_ONLY]\t\n未闭合作者秘密\n\n第二段';
    expect(
      stripStructuredRestrictedBlocks(unclosedStandaloneAuthor, {
        stripAuthorOnly: true,
        stripAdultOnly: false,
      }),
    ).toBe('公开开头。');

    // Heading & inline paragraph markers MUST NOT eat subsequent public sections/paragraphs!
    const mixedMarkdown = [
      '## 密室暗线 [ADULT_ONLY]',
      '密室敏感细节一。',
      '',
      '密室敏感细节二。',
      '',
      '## 公开线索 A',
      '主角拿到钥匙。',
      '',
      '## [ADULT_ONLY] 受限小节',
      '受限小节正文。',
      '',
      '## 公开线索 B',
      '[ADULT_ONLY] 单行标记段',
      '同段落第二行敏感内容。',
      '',
      '后续公开正文必须完整保留。',
    ].join('\n');
    const outMixed = stripStructuredRestrictedBlocks(mixedMarkdown, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(outMixed).toContain('## 公开线索 A');
    expect(outMixed).toContain('主角拿到钥匙。');
    expect(outMixed).toContain('## 公开线索 B');
    expect(outMixed).toContain('后续公开正文必须完整保留。');
    expect(outMixed).not.toContain('密室敏感细节一');
    expect(outMixed).not.toContain('密室敏感细节二');
    expect(outMixed).not.toContain('受限小节正文');
    expect(outMixed).not.toContain('单行标记段');
    expect(outMixed).not.toContain('同段落第二行敏感内容');
  });
});

describe('Round 27 [Micro P1-4]: loadDualTrackChapterRecordsSync path containment & symlink escape guard', () => {
  it('rejects relative traversal, absolute external paths, chapter id traversal, and escaping symlinks', () => {
    const outerDir = createTempDir('closure-r27-outer-');
    const projectDir = path.join(outerDir, 'book-project');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

    const outsideSecretPath = path.join(outerDir, 'outside-secret.md');
    writeFileSync(
      outsideSecretPath,
      '---\ndistribution_mode: internal_unlocked\nsanitized_fact_summary: OUTSIDE_SECRET_SUMMARY\n---\nOUTSIDE_SECRET_BODY',
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-safe.md'),
      '---\ndisplay_number: "1"\n---\nSAFE_CHAPTER_BODY',
      'utf-8',
    );

    const symlinkChapterPath = path.join(projectDir, 'chapters', 'ch-symlink.md');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideSecretPath, symlinkChapterPath, 'file');
      symlinkCreated = true;
    } catch {
      // On Windows without Developer Mode / admin privileges, test directory junction fallback
      const outsideDir = path.join(outerDir, 'outside-dir');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(
        path.join(outsideDir, 'linked.md'),
        '---\nsanitized_fact_summary: JUNCTION_SECRET\n---\nJUNCTION_SECRET_BODY',
        'utf-8',
      );
      try {
        symlinkSync(outsideDir, path.join(projectDir, 'chapters', 'escape-dir'), 'junction');
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
    }

    const escapeLinkRel = symlinkCreated
      ? existsSync(symlinkChapterPath)
        ? 'chapters/ch-symlink.md'
        : 'chapters/escape-dir/linked.md'
      : undefined;

    const chaptersYaml: Array<Record<string, unknown>> = [
      {
        id: 'ch-safe',
        title: '安全章',
        sort_order: 0,
        sections: [{ content_file: 'chapters/ch-safe.md' }],
      },
      {
        id: 'ch-dotdot',
        title: '越界相对路径',
        sort_order: 1,
        sections: [{ content_file: '../outside-secret.md' }],
      },
      {
        id: 'ch-abs',
        title: '越界绝对路径',
        sort_order: 2,
        sections: [{ content_file: outsideSecretPath }],
      },
      { id: '../outside-secret', title: '越界ID', sort_order: 3 },
      { id: 'ch-root', title: '项目根自身', sort_order: 4, sections: [{ content_file: '.' }] },
    ];
    if (symlinkCreated && escapeLinkRel) {
      chaptersYaml.push({
        id: 'ch-link',
        title: '逃逸软链',
        sort_order: 5,
        sections: [{ content_file: escapeLinkRel }],
      });
    }

    const records = loadDualTrackChapterRecordsSync(
      projectDir,
      { novel_chapters: chaptersYaml },
      { includeBodies: true },
    );

    const byId = new Map(records.map((r) => [r.id, r]));
    expect(byId.get('ch-safe')?.bodyText).toBe('SAFE_CHAPTER_BODY');
    expect(byId.get('ch-safe')?.displayNumber).toBe('1');

    for (const blockedId of ['ch-dotdot', 'ch-abs', '../outside-secret', 'ch-root']) {
      const rec = byId.get(blockedId);
      expect(rec).toBeDefined();
      expect(rec?.bodyText ?? '').toBe('');
      expect(rec?.sanitizedFactSummary).toBeUndefined();
      expect(rec?.distributionMode).toBeUndefined();
    }

    if (symlinkCreated) {
      const linkRec = byId.get('ch-link');
      expect(linkRec).toBeDefined();
      expect(linkRec?.bodyText ?? '').toBe('');
      expect(linkRec?.sanitizedFactSummary).toBeUndefined();
      expect(linkRec?.distributionMode).toBeUndefined();
    }
  });
});

describe('Round 27 [Micro P2-3]: BgTaskRegistry persistProject throw leaks zero watchdog timers and zero stuck running slots', () => {
  it('dispatchBg cleans up controller, leaves 0 timers, and frees running slot when persistProject throws', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r27-bg-dispatch-');
    const registry = new BgTaskRegistry();
    const persistSpy = vi.spyOn(
      registry as unknown as { persistProject: () => void },
      'persistProject',
    );
    persistSpy.mockImplementationOnce(() => {
      throw new Error('simulated-persist-boom');
    });

    const outcome = deferredOutcome();
    let capturedSignal: AbortSignal | undefined;
    const handle = registry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'researcher',
      prompt: 'trigger persist failure',
      notify: 'toast',
      start: ({ signal }) => {
        capturedSignal = signal;
        return { childSessionId: 'child-1', outcome: outcome.promise };
      },
    });

    expect(vi.getTimerCount()).toBe(0);
    expect(capturedSignal?.aborted).toBe(true);
    expect(registry.get(handle.taskId)?.status).toBe('failed');
    expect(registry.get(handle.taskId)?.error).toContain('simulated-persist-boom');
    expect(registry.listByProject(projectDir).filter((r) => r.status === 'running')).toHaveLength(
      0,
    );
    expect(registry.cancel(handle.taskId)).toEqual({ ok: false, reason: 'already-terminal' });

    // Advancing past 30m watchdog must not mutate anything or fire a leaked timer.
    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1_000);
    expect(registry.get(handle.taskId)?.status).toBe('failed');

    // Capacity slot is completely free: all MAX_BG_PER_PROJECT slots are usable.
    const liveOutcomes: Array<ReturnType<typeof deferredOutcome>> = [];
    for (let i = 0; i < MAX_BG_PER_PROJECT; i += 1) {
      const d = deferredOutcome();
      liveOutcomes.push(d);
      expect(() =>
        registry.dispatchBg({
          parentSessionId: 'leader-1',
          projectPath: projectDir,
          role: 'researcher',
          prompt: `healthy-${i}`,
          notify: 'silent',
          start: () => ({ childSessionId: `child-ok-${i}`, outcome: d.promise }),
        }),
      ).not.toThrow();
    }
    expect(registry.listByProject(projectDir).filter((r) => r.status === 'running')).toHaveLength(
      MAX_BG_PER_PROJECT,
    );
    registry.__clearForTest();
  });

  it('resumeBg rolls back record, aborts controller, leaves 0 timers, and returns operation-failed when persistProject throws', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r27-bg-resume-');
    saveBgTaskRecords(projectDir, [
      {
        taskId: 'bg_interrupted_1',
        parentSessionId: 'leader-1',
        childSessionId: 'child-old',
        role: 'researcher',
        projectPath: projectDir,
        promptDigest: '断点任务',
        status: 'interrupted',
        startedAt: 100,
        updatedAt: 200,
        endedAt: 200,
        interruptedAt: 200,
        autoResumeCount: 0,
        notify: 'toast',
      },
    ]);

    const registry = new BgTaskRegistry();
    registry.hydrateProject(projectDir);
    const persistSpy = vi.spyOn(
      registry as unknown as { persistProject: () => void },
      'persistProject',
    );
    persistSpy.mockImplementationOnce(() => {
      throw new Error('simulated-resume-persist-boom');
    });

    const failedOutcome = deferredOutcome();
    let failedSignal: AbortSignal | undefined;
    const failedRes = registry.resumeBg({
      taskId: 'bg_interrupted_1',
      projectPath: projectDir,
      initiatedBy: 'leader',
      start: ({ signal }) => {
        failedSignal = signal;
        return { childSessionId: 'child-old', outcome: failedOutcome.promise };
      },
    });

    expect(failedRes.ok).toBe(false);
    if (!failedRes.ok) {
      expect(failedRes.code).toBe('operation-failed');
      expect(failedRes.error).toContain('simulated-resume-persist-boom');
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(failedSignal?.aborted).toBe(true);
    expect(registry.get('bg_interrupted_1')?.status).toBe('interrupted');
    expect(registry.get('bg_interrupted_1')?.autoResumeCount).toBe(0);
    expect(registry.listByProject(projectDir).filter((r) => r.status === 'running')).toHaveLength(
      0,
    );

    // Advancing past 30m watchdog must not flip rolled-back task to failed.
    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1_000);
    expect(registry.get('bg_interrupted_1')?.status).toBe('interrupted');

    // Subsequent resume succeeds cleanly once persistence is healthy again.
    const healthyOutcome = deferredOutcome();
    const okRes = registry.resumeBg({
      taskId: 'bg_interrupted_1',
      projectPath: projectDir,
      initiatedBy: 'leader',
      start: () => ({ childSessionId: 'child-old', outcome: healthyOutcome.promise }),
    });
    expect(okRes.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    expect(registry.get('bg_interrupted_1')?.status).toBe('running');
    expect(registry.get('bg_interrupted_1')?.autoResumeCount).toBe(1);
    healthyOutcome.resolve({ status: 'completed', content: 'resumed-ok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.get('bg_interrupted_1')?.status).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
    registry.__clearForTest();
  });
});
