import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BG_TASK_TIMEOUT_MS, BgTaskRegistry, type BgTaskOutcome } from '../src/runtime/bgTasks';
import { closeDb } from '../src/agent/persistence';
import { defineTool } from '../src/tool/define';
import { registry as toolRegistry } from '../src/tool/registry';
import { readChaptersTool } from '../src/tool/unified-retrieval';
import { stripStructuredRestrictedBlocks } from '../src/writing-rules/dualTrackCanonIsolation';
import type { ToolContext, ToolResult } from '../src/types';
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
  toolRegistry.__clearForTest();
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

describe('Round 29 [Micro P1-2]: BgTaskRegistry watchdog timeout preserves failed status & leader resumability', () => {
  it('prevents watchdog-triggered abort from overwriting failed->aborted or double-firing onSettled, notifies failed once, and allows leader resumeBg', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r29-bg-wd-');
    const bgRegistry = new BgTaskRegistry();
    const onSettled = vi.fn(async () => {});

    let firstSignal: AbortSignal | undefined;
    const firstDeferred = deferredOutcome();

    const handle = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'researcher',
      prompt: '长耗时考据任务',
      notify: 'wake',
      start: ({ signal }) => {
        firstSignal = signal;
        // Simulate real runLoop behavior: abort signal causes outcome to resolve with status: 'aborted'
        signal.addEventListener(
          'abort',
          () => {
            firstDeferred.resolve({ status: 'aborted' });
          },
          { once: true },
        );
        return { childSessionId: 'child-wd-1', outcome: firstDeferred.promise };
      },
      onSettled,
    });

    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    // Drain microtasks triggered by abort listener resolving firstDeferred
    await vi.advanceTimersByTimeAsync(0);

    expect(firstSignal?.aborted).toBe(true);
    const recAfterTimeout = bgRegistry.get(handle.taskId);
    expect(recAfterTimeout?.status).toBe('failed');
    expect(recAfterTimeout?.error).toContain('看门狗强制结算');
    // Round 31 [Micro P1-1]: watchdog fires onSettled once with status: 'failed'; self-abort must not fire a second time
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        taskId: handle.taskId,
        childSessionId: 'child-wd-1',
        outcome: {
          status: 'failed',
          error: expect.stringContaining('看门狗强制结算'),
        },
      }),
    );

    // Leader MUST be able to auto-resume the watchdog-failed task (NOT blocked by aborted-by-author)
    const secondDeferred = deferredOutcome();
    const resumed = bgRegistry.resumeBg({
      taskId: handle.taskId,
      projectPath: projectDir,
      initiatedBy: 'leader',
      start: () => ({ childSessionId: 'child-wd-1', outcome: secondDeferred.promise }),
      onSettled,
    });

    expect(resumed.ok).toBe(true);
    expect(bgRegistry.get(handle.taskId)?.status).toBe('running');
    expect(bgRegistry.get(handle.taskId)?.autoResumeCount).toBe(1);

    secondDeferred.resolve({ status: 'completed', content: '续跑成功结果' });
    await vi.advanceTimersByTimeAsync(0);

    const recFinal = bgRegistry.get(handle.taskId);
    expect(recFinal?.status).toBe('completed');
    expect(recFinal?.result?.content).toBe('续跑成功结果');
    expect(recFinal?.error).toBeUndefined();
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(onSettled).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskId: handle.taskId,
        outcome: { status: 'completed', content: '续跑成功结果' },
      }),
    );
    bgRegistry.__clearForTest();
  });

  it('clears stale watchdog error when genuine late completion settles before resume, and ignores stale completion after resume', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r29-bg-late-');
    const bgRegistry = new BgTaskRegistry();

    // Case A: genuine late completed before resume -> clears stale watchdog error
    const lateComplete = deferredOutcome();
    const h1 = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'worker',
      prompt: 'late-complete',
      notify: 'silent',
      start: () => ({ childSessionId: 'c1', outcome: lateComplete.promise }),
    });
    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    expect(bgRegistry.get(h1.taskId)?.status).toBe('failed');
    expect(bgRegistry.get(h1.taskId)?.error).toContain('看门狗强制结算');

    lateComplete.resolve({ status: 'completed', content: '最终成果' });
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h1.taskId)?.status).toBe('completed');
    expect(bgRegistry.get(h1.taskId)?.result?.content).toBe('最终成果');
    expect(bgRegistry.get(h1.taskId)?.error).toBeUndefined();

    // Case B: watchdog fires -> leader resumes -> old attempt resolves completed -> MUST NOT clobber resumed run
    const staleOld = deferredOutcome();
    const h2 = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'worker',
      prompt: 'resumed-before-late',
      notify: 'silent',
      start: () => ({ childSessionId: 'c2', outcome: staleOld.promise }),
    });
    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    expect(bgRegistry.get(h2.taskId)?.status).toBe('failed');

    const freshRun = deferredOutcome();
    const resumeRes = bgRegistry.resumeBg({
      taskId: h2.taskId,
      projectPath: projectDir,
      initiatedBy: 'leader',
      start: () => ({ childSessionId: 'c2', outcome: freshRun.promise }),
    });
    expect(resumeRes.ok).toBe(true);

    // Old attempt finishes late: must be ignored!
    staleOld.resolve({ status: 'completed', content: '陈旧成果' });
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h2.taskId)?.status).toBe('running');
    expect(bgRegistry.get(h2.taskId)?.result).toBeUndefined();

    freshRun.resolve({ status: 'completed', content: '新轮成果' });
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h2.taskId)?.status).toBe('completed');
    expect(bgRegistry.get(h2.taskId)?.result?.content).toBe('新轮成果');
    bgRegistry.__clearForTest();
  });
});

describe('Round 29 [Micro P2-1]: read_chapters(mode="full_text") batch does not slice failed/source-changed entries', () => {
  it('slices only ok chapters and preserves full error & source-changed/ask_author guidance for failed entries', async () => {
    const chapterResponses: Record<string, ToolResult> = {
      'ch-ok': {
        title: 'ch-ok',
        output: '零一二三四五六七八九十甲乙丙丁',
        metadata: { ok: true },
      },
      'ch-missing': {
        title: 'ch-missing',
        output:
          '章节 ch-missing 不存在或超出阅读边界，请先调 read_chapters(mode="list") 核对章节清单。',
        metadata: { ok: false, reason: 'chapter-not-found' },
      },
      'ch-drift': {
        title: 'ch-drift',
        output: '阅读范围失效：read-context-unavailable:source-changed',
        metadata: {
          ok: false,
          reason: 'read-context-unavailable:source-changed',
          readContextStatus: 'unavailable',
        },
      },
      'ch-err-prefix': {
        title: 'ch-err-prefix',
        output: 'Error: 底层章节读取权限被拒，必须完整透传原始错误信息绝不可被截断。',
      },
    };

    toolRegistry.register(
      defineTool({
        id: 'chapter_read',
        description: 'mock chapter_read',
        parameters: { parse: (v: unknown) => v as { chapterId: string } } as never,
        async execute(params: { chapterId: string }) {
          return (
            chapterResponses[params.chapterId] ?? {
              title: 'unknown',
              output: 'Error: unknown',
              metadata: { ok: false },
            }
          );
        },
      }),
    );

    const ctx: ToolContext = {
      sessionId: 'sess-r29-batch',
      projectPath: createTempDir('closure-r29-read-'),
      abort: new AbortController().signal,
      permissionMode: 'readonly',
    };

    const res = await readChaptersTool.execute(
      {
        mode: 'full_text',
        chapterIds: ['ch-ok', 'ch-missing', 'ch-drift', 'ch-err-prefix'],
        offsetChar: 2,
        limitChar: 4,
      },
      ctx,
    );

    expect(res.metadata?.ok).toBe(false);
    expect(res.metadata?.sourceChanged).toBe(true);
    expect(res.metadata?.reason).toBe('read-context-unavailable:source-changed');

    // ch-ok is sliced at [2..6]
    expect(res.output).toContain('## 章节 ch-ok\n二三四五');
    // ch-missing preserves full unsliced error output
    expect(res.output).toContain('## 章节 ch-missing（读取失败）');
    expect(res.output).toContain(
      '章节 ch-missing 不存在或超出阅读边界，请先调 read_chapters(mode="list") 核对章节清单。',
    );
    // ch-drift preserves unsliced source-changed + ask_author recovery guidance
    expect(res.output).toContain('## 章节 ch-drift（读取失败）');
    expect(res.output).toContain('read-context-unavailable:source-changed');
    expect(res.output).toContain('ask_author');
    expect(res.output).toContain('readContextChoices');
    // ch-err-prefix preserves full Error: text without slicing
    expect(res.output).toContain('## 章节 ch-err-prefix（读取失败）');
    expect(res.output).toContain(
      'Error: 底层章节读取权限被拒，必须完整透传原始错误信息绝不可被截断。',
    );

    const slices = res.metadata?.chapterSlices as Array<{
      chapterId: string;
      ok: boolean;
      sliced: boolean;
    }>;
    expect(slices).toHaveLength(4);
    expect(slices[0]).toMatchObject({ chapterId: 'ch-ok', ok: true, sliced: true });
    expect(slices[1]).toEqual({ chapterId: 'ch-missing', ok: false, sliced: false });
    expect(slices[2]).toEqual({ chapterId: 'ch-drift', ok: false, sliced: false });
    expect(slices[3]).toEqual({ chapterId: 'ch-err-prefix', ok: false, sliced: false });
  });
});

describe('Round 29 [Micro P2-2 Agent]: isRestrictedJsonRecord parity with frontmatter restrictions', () => {
  it('strips restricted adult JSON records across all aligned fields without harming legitimate public JSON records', () => {
    const payload = {
      publicHeader: '普通公开总览',
      items: [
        {
          id: 'pub-1',
          title: '公开正常记录',
          r18: false,
          content_rating: 'general',
          track: 'all_ages',
          tags: ['日常', '推理'],
          visibility: 'public',
        },
        {
          id: 'pub-2',
          title: '公开嵌套分级',
          content_rating: { r18: false, sex: 'S1', rating: 'all_ages' },
          tags: ['悬疑'],
        },
        { id: 'bad-r18-bool', r18: true, secret: 'LEAK_R18_BOOL' },
        { id: 'bad-r18-str', r18: 'true', secret: 'LEAK_R18_STR' },
        { id: 'bad-cr-r18', content_rating: 'r18', secret: 'LEAK_CR_R18' },
        { id: 'bad-cr-camel', contentRating: 'adult_only', secret: 'LEAK_CR_ADULT' },
        { id: 'bad-cr-obj-r18', content_rating: { r18: true }, secret: 'LEAK_CR_OBJ_R18' },
        { id: 'bad-cr-obj-s3', contentRating: { sex: 'S3' }, secret: 'LEAK_CR_S3' },
        { id: 'bad-cr-obj-s4', content_rating: { sex: 'S4' }, secret: 'LEAK_CR_S4' },
        { id: 'bad-track-adult', track: 'adult_only', secret: 'LEAK_TRACK_ADULT' },
        {
          id: 'bad-track-dual-track-adult',
          track: 'dual_track_adult',
          secret: 'LEAK_TRACK_DUAL_TRACK_ADULT',
        },
        { id: 'bad-rtrack-r18', rating_track: 'r18', secret: 'LEAK_RTRACK_R18' },
        {
          id: 'bad-rtrack-dual-track-adult',
          rating_track: 'dual_track_adult',
          secret: 'LEAK_RTRACK_DUAL_TRACK_ADULT',
        },
        {
          id: 'bad-rtrack-camel',
          ratingTrack: 'internal_unlocked',
          secret: 'LEAK_RTRACK_UNLOCKED',
        },
        { id: 'bad-exp-snake', explicit_adult: true, secret: 'LEAK_EXP_SNAKE' },
        { id: 'bad-exp-camel', explicitAdult: true, secret: 'LEAK_EXP_CAMEL' },
        { id: 'bad-tag-r18', tags: ['都市', 'R18'], secret: 'LEAK_TAG_R18' },
        { id: 'bad-tag-nsfw', tags: ['NSFW'], secret: 'LEAK_TAG_NSFW' },
        { id: 'bad-tag-adult', tags: ['adult_only'], secret: 'LEAK_TAG_ADULT' },
        { id: 'author-snake', author_only: true, note: 'AUTHOR_NOTE_SNAKE' },
        { id: 'author-camel', authorOnly: true, note: 'AUTHOR_NOTE_CAMEL' },
        { id: 'author-vis', visibility: 'author_only', note: 'AUTHOR_NOTE_VIS' },
      ],
    };

    const rawJson = JSON.stringify(payload, null, 2);

    // 1. stripAdultOnly: true, stripAuthorOnly: false -> removes all adult items, preserves public + author_only items
    const adultStripped = JSON.parse(
      stripStructuredRestrictedBlocks(rawJson, { stripAuthorOnly: false, stripAdultOnly: true }),
    ) as { publicHeader: string; items: Array<{ id: string }> };

    expect(adultStripped.publicHeader).toBe('普通公开总览');
    expect(adultStripped.items.map((x) => x.id)).toEqual([
      'pub-1',
      'pub-2',
      'author-snake',
      'author-camel',
      'author-vis',
    ]);

    // 2. stripAdultOnly: true, stripAuthorOnly: true -> removes adult AND author_only items, keeps only public items
    const bothStrippedText = stripStructuredRestrictedBlocks(rawJson, {
      stripAuthorOnly: true,
      stripAdultOnly: true,
    });
    const bothStripped = JSON.parse(bothStrippedText) as {
      publicHeader: string;
      items: Array<{ id: string }>;
    };
    expect(bothStripped.items.map((x) => x.id)).toEqual(['pub-1', 'pub-2']);
    expect(bothStrippedText).not.toContain('LEAK_');
    expect(bothStrippedText).not.toContain('AUTHOR_NOTE_');

    // 3. stripAdultOnly: false, stripAuthorOnly: true -> strips only author_only items, keeps adult items
    const authorOnlyStripped = JSON.parse(
      stripStructuredRestrictedBlocks(rawJson, { stripAuthorOnly: true, stripAdultOnly: false }),
    ) as { items: Array<{ id: string }> };
    expect(authorOnlyStripped.items.some((x) => x.id === 'author-snake')).toBe(false);
    expect(authorOnlyStripped.items.some((x) => x.id === 'author-camel')).toBe(false);
    expect(authorOnlyStripped.items.some((x) => x.id === 'author-vis')).toBe(false);
    expect(authorOnlyStripped.items.some((x) => x.id === 'bad-r18-bool')).toBe(true);

    // 4. Root-level restricted JSON object collapses to '{}'
    expect(
      stripStructuredRestrictedBlocks(JSON.stringify({ r18: true, body: 'secret' }), {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }),
    ).toBe('{}');
    expect(
      stripStructuredRestrictedBlocks(JSON.stringify({ tags: ['NSFW'], body: 'secret' }), {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }),
    ).toBe('{}');
    expect(
      stripStructuredRestrictedBlocks(JSON.stringify({ authorOnly: 'true', body: 'author' }), {
        stripAuthorOnly: true,
        stripAdultOnly: false,
      }),
    ).toBe('{}');
    expect(
      stripStructuredRestrictedBlocks(
        JSON.stringify({ track: 'dual_track_adult', body: 'secret' }),
        { stripAuthorOnly: false, stripAdultOnly: true },
      ),
    ).toBe('{}');
    expect(
      stripStructuredRestrictedBlocks(
        JSON.stringify({ rating_track: 'dual_track_adult', body: 'secret' }),
        { stripAuthorOnly: false, stripAdultOnly: true },
      ),
    ).toBe('{}');
  });

  it('suppresses dual_track_adult frontmatter documents (both valid YAML and malformed YAML fallback)', () => {
    const docs = [
      '---\ntrack: dual_track_adult\n---\n双轨成人正文绝不能泄漏',
      '---\nrating_track: dual_track_adult\n---\n双轨成人正文二',
      '---\nratingTrack: dual_track_adult\n---\n双轨成人正文三',
      '---\ntrack: dual_track_adult\n  broken: [unclosed\n---\n畸形 YAML 回退双轨成人正文',
      '---\nrating_track: "dual_track_adult"\n  broken: [unclosed\n---\n畸形 YAML 引号双轨成人正文',
    ];
    for (const doc of docs) {
      expect(
        stripStructuredRestrictedBlocks(doc, { stripAuthorOnly: false, stripAdultOnly: true }),
      ).toBe('');
      expect(
        stripStructuredRestrictedBlocks(doc, { stripAuthorOnly: false, stripAdultOnly: false }),
      ).toBe(doc);
    }
  });
});
