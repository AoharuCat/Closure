import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { BRIDGE_TOOL_FACE } from '../src/agent/bridgeExecutor';
import { WORKBENCH_DISCUSSION_READ_TOOLS } from '@closure/shared-contracts';

afterEach(() => {
  registry.__clearForTest();
  setExecuteToolFn(undefined);
});
describe('application help is an actual readonly registered tool', () => {
  it('is reachable in readonly policy, the bridge face and the existing discussion read list', async () => {
    registerBuiltinTools();
    const tool = registry.get('query_app_help')!;
    expect(tool).toBeDefined();
    expect(classifyTool(tool.id)).toBe('read');
    expect(filterToolsForPolicy({ tools: [tool], sessionMode: 'readonly' })).toEqual([tool]);
    expect(BRIDGE_TOOL_FACE).toContain(tool.id);
    expect(WORKBENCH_DISCUSSION_READ_TOOLS).toContain(tool.id);
    const execute = vi.fn(async () => ({
      title: 'Application help',
      output: '{"kind":"application-help","entries":[]}',
    }));
    setExecuteToolFn(execute);
    const params = { sectionId: 'resources', query: 'MinerU', limit: 2 };
    const result = await tool.execute(params, {
      projectPath: '',
      sessionId: 'help-session',
      abort: new AbortController().signal,
    });
    expect(execute).toHaveBeenCalledWith(
      'query_app_help',
      params,
      expect.objectContaining({ sessionId: 'help-session' }),
    );
    expect(result.effectEvidence).toBeUndefined();
  });
});
