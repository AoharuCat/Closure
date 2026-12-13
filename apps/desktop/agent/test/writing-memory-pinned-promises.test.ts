import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  episodeOutlineSchema,
  promiseRegistrySchema,
  sceneNodeSchema,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { extractPinnedCardIdsSync, extractPinnedPromiseIdsSync } from '../src/nodes/writing-memory';
import type { RunSnapshot } from '../src/contracts/run';

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_pinned_promises',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('P1-9 pinnedPromiseIds -> chapterBrief.promiseTasks', () => {
  it('extracts pinnedCardIds & pinnedPromiseIds deterministically from settings/chapter-rule-overrides.json keyed by chapterId', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'closure-pinned-promises-'));
    try {
      mkdirSync(path.join(tempDir, 'settings'), { recursive: true });
      writeFileSync(
        path.join(tempDir, 'settings', 'chapter-rule-overrides.json'),
        JSON.stringify({
          'ch-2': {
            povMode: 'third_limited',
            pinnedCardIds: ['card-lin'],
            pinnedPromiseIds: ['prom-secret-blade'],
          },
          'ch-3': {
            pinnedPromiseIds: ['prom-other-chapter'],
          },
        }),
        'utf-8',
      );

      const episodes = [
        episodeOutlineSchema.parse({ id: 'ep-1', index: 0, title: '第一章' }),
        episodeOutlineSchema.parse({ id: 'ep-2', index: 1, title: '第二章' }),
      ];
      const sceneGraph: SceneGraph = {
        nodes: [
          sceneNodeSchema.parse({
            id: 'scene-2a',
            episodeId: 'ep-2',
            storyTime: 10,
            presentationOrder: { chapter: 1, pos: 0 },
          }),
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 0,
        updatedBy: 'agent',
      };
      const promiseRegistry: PromiseRegistry = promiseRegistrySchema.parse({
        version: 1,
        promises: [
          {
            id: 'prom-secret-blade',
            title: '袖中残剑未验',
            summary: '第1章雨夜遗留的缺口断剑尚未鉴明出处',
            status: 'open',
            category: 'setup_payoff',
            payoffExpectation: '引发追查线索',
          },
          {
            id: 'prom-other-chapter',
            title: '他章伏笔',
            summary: '只钉在第3章',
            status: 'open',
          },
          {
            id: 'prom-abandoned',
            title: '废弃伏笔',
            summary: '已废弃线',
            status: 'abandoned',
          },
        ],
        beats: [
          {
            id: 'beat-1',
            promiseId: 'prom-secret-blade',
            kind: 'plant',
            episodeId: 'ep-1',
            sceneRef: 'scene-1a',
          },
        ],
      });

      const artifacts = {
        chapter_brief_input: { episodeId: 'ep-2', chapterId: 'ch-2', brief: {} },
        scene_graph: sceneGraph,
        episode_outlines: episodes,
        promise_registry: promiseRegistry,
      };

      expect(extractPinnedCardIdsSync(tempDir, artifacts, 'ch-2', 'ep-2')).toEqual(['card-lin']);
      expect(extractPinnedPromiseIdsSync(tempDir, artifacts, 'ch-2', 'ep-2')).toEqual([
        'prom-secret-blade',
      ]);

      const node = createBriefCompilerNode();
      const result = await node.run({
        run: makeRun(tempDir, artifacts),
        requirement: '',
      });
      const brief = result.artifact as {
        promiseTasks?: Array<{ promiseId: string; title: string; beatKind: string }>;
      };
      expect(brief.promiseTasks).toBeDefined();
      expect(brief.promiseTasks?.map((t) => t.promiseId)).toEqual(['prom-secret-blade']);
      expect(brief.promiseTasks?.[0]).toMatchObject({
        promiseId: 'prom-secret-blade',
        title: '袖中残剑未验',
        beatKind: 'plant',
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
