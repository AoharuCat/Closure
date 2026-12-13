import { expect, it, vi } from 'vitest';
import { sceneGraphSchema, type WorldPatchAxis } from '@closure/shared-contracts';
import {
  createWorldExtractorNode,
  worldExtractionPromptVariables,
  worldEventWriteRequest,
} from '../src/nodes/world-extractor-node';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { renderTemplate } from '../src/prompt/template';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';

it.each(['physical', 'cognitive', 'emotional', 'relational', 'factional'] as WorldPatchAxis[])(
  'actual production node uses the same captured prompt projection: %s',
  async (axis) => {
    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 'selected',
          episodeId: 'ep',
          storyTime: 3,
          storyTimeLabel: 'dawn',
          presentationOrder: { chapter: 0, pos: 0 },
        },
        {
          id: 'foreign',
          episodeId: 'other',
          storyTime: 7,
          presentationOrder: { chapter: 1, pos: 0 },
        },
      ],
    });
    const generate = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({ storyTime: 3, title: 'Exact output', patches: [], subjects: [] }),
      finishReason: 'stop',
    }));
    const run: RunSnapshot = {
      runId: 'prompt-equivalence',
      status: 'running',
      currentNodeId: null,
      projectPath: '/offline',
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        'draft.initial': { text: 'Exact saved prose' },
        scene_graph: graph,
        chapter_brief_input: { episodeId: 'ep' },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    await createWorldExtractorNode(axis, { generate }).run({ run, requirement: '' });
    const prompt = await loadAgentPrompt(`event-extractor-${axis}`),
      variables = worldExtractionPromptVariables('Exact saved prose', 'ep', graph);
    expect(variables.episodeId).toBe('ep');
    expect(variables.storyTime).toBe('dawn');
    expect(variables.sceneGraph).toContain('selected');
    expect(variables.sceneGraph).not.toContain('foreign');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0][0].content).toBe(
      renderTemplate(prompt.userTemplate, variables),
    );
    expect(generate.mock.calls[0][1]).toBe(prompt.system);
  },
);
it('preserves absent episode/time behavior and maps non-empty publication through the existing production request helper', () => {
  expect(worldExtractionPromptVariables('raw', undefined, undefined)).toMatchObject({
    draftText: 'raw',
    episodeId: '（未提供）',
    sceneGraph: '[]',
    storyTime: '（scene_graph 未提供本章场的故事时间线索）',
  });
  expect(
    worldEventWriteRequest({
      sliceId: 'ep:3',
      episodeId: 'ep',
      storyTime: 3,
      title: 'Exact',
      patches: [],
      subjects: [],
    }),
  ).toEqual({
    slice: { id: 'ep:3', episodeId: 'ep', storyTime: 3, title: 'Exact' },
    patches: [],
    subjects: [],
  });
});
