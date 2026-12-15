import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb } from '../src/agent/persistence';
import { createSession, updateSessionPermissionMode } from '../src/agent/session';
import { clearActiveBatchStamp, loadBatchRuns } from '../src/tool/batch-state';
import { batchStatusTool, startBatchTool } from '../src/tool/batch-tools';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeDb(root);
    clearActiveBatchStamp(root);
    rmBestEffort(root);
  }
});

function project(generatedAt: string) {
  const projectPath = mkdtempSync(join(tmpdir(), 'batch-yaml-timestamp-'));
  roots.push(projectPath);
  writeFileSync(
    join(projectPath, 'project.yaml'),
    `
scene_graph:
  nodes:
    - { id: s1, lineTags: [main], episodeId: ep0, storyTime: 1, presentationOrder: { chapter: 0, pos: 0 }, role: core-anchor }
  edges: []
  lines: [{ id: main, name: Main, is_main_thread: false, weight: { value: 0.5 }, story_time_span: { start: 0, end: 1 } }]
  version: 0
  updatedBy: user
episode_outlines:
  - { id: ep0, index: 0, title: First }
novel:
  chapters:
    - id: ch-0
      title: Existing
      sort_order: 0
      generated_at: ${generatedAt}
      sections: [{ id: sec0, sort_order: 0, content_file: chapters/ch-0.md }]
`,
  );
  mkdirSync(join(projectPath, 'chapters'));
  writeFileSync(join(projectPath, 'chapters/ch-0.md'), 'Existing accepted prose.');
  const session = createSession({ agentName: 'writer', projectPath, permissionMode: 'execution' });
  updateSessionPermissionMode(session.id, 'execution');
  return {
    projectPath,
    context: { sessionId: session.id, projectPath, abort: new AbortController().signal },
  };
}

describe('batch project YAML scalar compatibility', () => {
  it('keeps an unquoted generated timestamp and typed boolean/numeric fields usable for real batch reconciliation', async () => {
    const { projectPath, context } = project('2026-10-17T04:51:34.782Z');
    const started = await startBatchTool.execute({ lineTag: 'main' }, context);
    expect(started.output).toContain('批量已启动');
    // A string boolean or string numeric value rejects the whole scene graph instead of starting this batch.
    expect(started.output).toContain('1 场 / 1 章');
    expect(loadBatchRuns(projectPath)![0].chapterMap).toEqual({ s1: 'ch-0' });
    const status = await batchStatusTool.execute({}, context);
    expect(status.output).toContain('1/1 场已完成');
    expect(loadBatchRuns(projectPath)![0].doneSceneIds).toEqual(['s1']);
  });

  it.each(['not-a-datetime', '42'])(
    'still refuses an invalid generated_at value %s instead of weakening the chapter schema',
    async (generatedAt) => {
      const { projectPath, context } = project(generatedAt);
      const result = await startBatchTool.execute({ lineTag: 'main' }, context);
      expect(result.output).toContain('未指派承载章');
      expect(loadBatchRuns(projectPath)).toEqual([]);
    },
  );
});
