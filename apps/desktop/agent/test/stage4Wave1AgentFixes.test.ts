import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeWorkbenchTargets } from '../src/tool/workbench';
import {
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
} from '../src/tool/dispatch-planners';
import type { SkillExecutorRef } from '../src/tool/types';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-s4w1-agent-'));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, 'project.yaml'), 'title: 魔法少女米浴\n', 'utf8');
  return dir;
}

function mockExecutor(content: string): SkillExecutorRef {
  return {
    executeSkill: vi.fn(),
    runAgent: vi.fn(),
    runAgentWithExplicitSystem: vi.fn(async () => ({ content })),
  };
}

describe('Stage 4 Wave 1 agent fixes (#S4-10a, #S4-6a)', () => {
  it('#S4-10a: normalizeWorkbenchTargets maps tool-named field aliases to canonical workbenchEffects field IDs without duplicates', () => {
    const normalized = normalizeWorkbenchTargets([
      { domain: 'field', id: 'genre_contract' },
      { domain: 'field', id: 'creative_brief' },
      { domain: 'field', id: 'promise_ledger' },
      { domain: 'field', id: 'arc_ledger_update' },
      { domain: 'field', id: 'scene_graph_update' },
      { domain: 'chapter', id: 'ch-01' },
      { domain: 'file', id: 'maps/atlas.json' },
    ]);

    expect(normalized).toEqual([
      { domain: 'field', id: 'creative_brief' },
      { domain: 'field', id: 'world_setting' },
      { domain: 'field', id: 'promise_registry' },
      { domain: 'field', id: 'arc_registry' },
      { domain: 'field', id: 'scene_graph' },
      { domain: 'chapter', id: 'ch-01' },
      { domain: 'file', id: 'maps/atlas.json' },
    ]);
  });

  it('#S4-6a: strips trailing DeepSeek DSML markup when valid planner draft precedes it', async () => {
    const projectPath = createTempProject();
    const res = await dispatchStoryPlannerTool.execute(
      { intent: '四卷八十章总纲规划' },
      {
        sessionId: 'sess-1',
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: mockExecutor(
          '## 第一卷：黑刺玫瑰\n完整分卷规划正文\n<｜DSML｜function_calls><｜DSML｜invoke name="read_file">',
        ),
      },
    );

    expect(res.metadata).toEqual({ ok: true });
    expect(res.output).toBe('## 第一卷：黑刺玫瑰\n完整分卷规划正文');
    expect(res.output).not.toContain('DSML');
  });

  it('#S4-6a: returns graceful malformed-dsml-output fallback when model emits pure DSML tool call', async () => {
    const projectPath = createTempProject();
    const res = await dispatchEpisodePlannerTool.execute(
      { intent: '前六章集纲' },
      {
        sessionId: 'sess-1',
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: mockExecutor(
          '<｜DSML｜function_calls><｜DSML｜invoke name="read_file"></｜DSML｜function_calls>',
        ),
      },
    );

    expect(res.metadata).toEqual({ ok: false, reason: 'malformed-dsml-output' });
    expect(res.output).not.toContain('<｜DSML｜');
    expect(res.output).toContain('episode_outlines_update');
  });
});
