import { describe, expect, it } from 'vitest';
import type { AgentMessage, AgentSessionMeta } from '../src/shared/api/agent';
import {
  childInspectorTree,
  childMessageEntries,
  mergeChildEntries,
  nativeChildEntries,
} from '../src/features/agent-panel/childInspectorData';

const project = '/child-tree';
const meta = (
  id: string,
  parentId?: string,
  extra: Partial<AgentSessionMeta> = {},
): AgentSessionMeta => ({
  id,
  parentId,
  title: id,
  projectPath: project,
  createdAt: 1,
  updatedAt: 2,
  messageCount: 0,
  sessionRole: 'child',
  ...extra,
});
const message = (id: string, content: string, extra: Partial<AgentMessage> = {}): AgentMessage => ({
  id,
  content,
  role: 'assistant',
  createdAt: 1,
  ...extra,
});

describe('actual child tree projection', () => {
  it('follows real descendants and recorded older child edges, excluding forks, foreign scope and contradictory parents', () => {
    const tree = childInspectorTree(
      project,
      'root',
      [
        meta('root', undefined, { sessionRole: 'primary', children: ['recorded', 'wrong-edge'] }),
        meta('child', 'root'),
        meta('grandchild', 'child'),
        meta('recorded'),
        meta('wrong-edge', 'foreign-parent'),
        meta('fork', 'root', { sessionRole: 'fork', children: ['fork-child'] }),
        meta('fork-child', 'fork'),
        meta('foreign', 'root', { projectPath: '/foreign' }),
      ],
      [],
      [],
    );
    expect(tree.map((node) => node.id).sort()).toEqual(['child', 'recorded']);
    expect(tree.find((node) => node.id === 'child')?.children.map((node) => node.id)).toEqual([
      'grandchild',
    ]);
    expect(tree.find((node) => node.id === 'recorded')?.parentId).toBe('root');
  });

  it('guards cycles and refuses contradictory unregistered live ownership without guessing from depth or labels', () => {
    const live = (id: string, parentSessionId: string) =>
      message(id, 'same role', {
        childSource: { childSessionId: 'ambiguous', parentSessionId, role: 'researcher', depth: 1 },
      });
    const tree = childInspectorTree(
      project,
      'root',
      [meta('a', 'root', { children: ['b'] }), meta('b', 'a', { children: ['a', 'root'] })],
      [],
      [
        live('m1', 'root'),
        live('m2', 'a'),
        message('tag-only', '[subagent:researcher] not registered'),
      ],
    );
    expect(tree.map((node) => node.id)).toEqual(['a']);
    expect(tree[0].children.map((node) => node.id)).toEqual(['b']);
    expect(tree[0].children[0].children).toEqual([]);
  });
});

describe('original history and live presentation', () => {
  it('deduplicates exact committed anchors and message IDs while preserving unrelated identical text and native model records', () => {
    const native = nativeChildEntries([
      {
        entryId: '42',
        raw: {
          model: [
            {
              role: 'assistant',
              provider: 'recorded-provider',
              model: 'physical-model',
              content: 'same text',
            },
          ],
        },
      },
    ]);
    const saved = childMessageEntries([
      message('saved-copy', 'copy', { nativeEntryId: '42' }),
      message('different', 'same text'),
      message('pending', 'partial'),
    ]);
    const live = childMessageEntries([
      message('live-copy', 'copy', { nativeEntryId: '42' }),
      message('pending', 'latest', {
        generatedBy: {
          keyId: 'slot',
          modelId: 'admitted-route',
          reportedModelIds: ['provider-claim'],
          fallbackFrom: [{ keyId: 'old-slot', modelId: 'old-route', reason: 'timeout' }],
        },
      }),
    ]);
    const merged = mergeChildEntries(native, saved, live);
    expect(merged.map((entry) => entry.text)).toEqual(['same text', 'same text', 'latest']);
    expect(merged[0].nativeModel).toEqual({
      provider: 'recorded-provider',
      model: 'physical-model',
    });
    expect(merged[2].generatedBy?.fallbackFrom?.[0].reason).toBe('timeout');
    expect(saved[2].text).toBe('partial');
  });
});
