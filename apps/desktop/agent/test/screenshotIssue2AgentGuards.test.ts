import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyAuthorScopeGateHold } from '../src/runtime/workflow/nativeDialogueGateHelpers';
import { deepInquiryReadParamsSchema, deepInquiryReadTool } from '../src/tool/deep-inquiry-tools';
import { setExecuteToolFn } from '../src/tool/remote';

afterEach(() => {
  setExecuteToolFn(undefined);
});

describe('Screenshot Issue 2 Agent Guards', () => {
  it('does NOT trigger read-context gate hold when metadata.coldStartNoChapters is true, while preserving normal unavailable gate hold', () => {
    expect(
      classifyAuthorScopeGateHold(
        'Error: read-context-unavailable 本项目暂无已写章节',
        {
          ok: false,
          type: 'read-context-unavailable',
          readContextStatus: 'unavailable',
          actionRequired: 'ask_author_read_context',
          reason: 'read-context-unavailable',
          coldStartNoChapters: true,
        },
        true,
      ),
    ).toBeNull();

    // Execution grant still applies if explicitly required
    expect(
      classifyAuthorScopeGateHold(
        '请先调用 workbench_request_execution',
        {
          coldStartNoChapters: true,
          actionRequired: 'workbench_request_execution',
        },
        true,
      ),
    ).toBe('execution-grant');

    // Non-cold-start project still triggers read-context gate hold
    expect(
      classifyAuthorScopeGateHold(
        'Error: 本次阅读范围尚未确定',
        {
          ok: false,
          readContextStatus: 'unavailable',
        },
        true,
      ),
    ).toBe('read-context');
  });

  it('deep_inquiry_read exposes and forwards section, offsetChar, maxChars, and branchId to host executor', async () => {
    const parsed = deepInquiryReadParamsSchema.parse({
      runId: 'di-run-1',
      section: 'narrative',
      offsetChar: 4000,
      maxChars: 8000,
      branchId: 'br-2',
    });
    expect(parsed).toEqual({
      runId: 'di-run-1',
      section: 'narrative',
      offsetChar: 4000,
      maxChars: 8000,
      branchId: 'br-2',
    });

    const spy = vi.fn(async () => ({
      title: 'deep_inquiry_read',
      output: 'chunk-ok',
      metadata: { ok: true },
    }));
    setExecuteToolFn(spy);

    const ac = new AbortController();
    const res = await deepInquiryReadTool.execute(parsed, {
      projectPath: '/tmp/proj',
      sessionId: 'sess-1',
      abort: ac.signal,
    });
    expect(res.output).toBe('chunk-ok');
    expect(spy).toHaveBeenCalledWith(
      'deep_inquiry_read',
      {
        runId: 'di-run-1',
        section: 'narrative',
        offsetChar: 4000,
        maxChars: 8000,
        branchId: 'br-2',
      },
      expect.objectContaining({
        projectDir: '/tmp/proj',
        sessionId: 'sess-1',
      }),
    );
  });
});
