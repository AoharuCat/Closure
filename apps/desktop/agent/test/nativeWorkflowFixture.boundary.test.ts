import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { createFiniteChapterWorkflowFixture } from './finiteChapterWorkflowFixture';
import { unitChapterAuthorAction } from './chapterToolFixture';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [];
const project = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'finite-native-boundary-'));
  roots.push(root);
  writeFileSync(path.join(root, 'project.yaml'), '{}');
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmBestEffort(root);
});
describe('finite agent fixtures do not fabricate original/source/author grants', () => {
  it('rejects a fabricated live reference before the model or operation capture', async () => {
    const generate = vi.fn();
    const runtime = createWorkflowRuntime({ generate });
    const projectPath = project();
    const session = runtime.createSession({ projectPath, agentName: 'writer' });
    await expect(
      runtime.prepareChapterOperation(
        session.id,
        {},
        {
          original: {
            sessionId: session.id,
            originalRequestId: 'not-a-live-request',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'foreign',
              callId: 'foreign',
              callIndex: 0,
              toolName: 'write_chapter',
            },
          },
        },
      ),
    ).rejects.toThrow('finite-chapter:live-original-required');
    expect(generate).not.toHaveBeenCalled();
  });
  it('retains exact finite source checks and rejects a foreign project without a model call', async () => {
    const projectPath = project();
    const generate = vi.fn();
    const fixture = createFiniteChapterWorkflowFixture({ projectPath, generate });
    try {
      const owner = fixture.runtime.createSession({ projectPath, agentName: 'writer' });
      await fixture.admit(owner.id, {});
      const basis = {
        version: 1 as const,
        project: {},
        style: { state: 'absent' as const },
        world: { state: 'absent' as const },
        priorChapters: [],
      };
      const source = await fixture.ports.createNativeChapterSourceValidator!({
        projectPath,
        basis,
      });
      await source.validateSource();
      await expect(
        fixture.ports.createNativeChapterSourceValidator!({ projectPath: project(), basis }),
      ).rejects.toThrow('finite-chapter:source-project-conflict');
      writeFileSync(fixture.sourceFile, JSON.stringify({ ...basis, project: { changed: true } }));
      await expect(source.validateSource()).rejects.toThrow('finite-chapter:source-changed');
      expect(generate).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });
  it('an explicit author unit callback refuses a foreign session, stale file and cancellation before execution', async () => {
    const projectPath = project();
    const controller = new AbortController();
    const execute = vi.fn();
    const action = unitChapterAuthorAction(
      { projectPath, sessionId: 'owner', abort: controller.signal },
      (params) => {
        if (params.runId !== 'observed-run') throw new Error('foreign-run');
      },
    );
    const params = {
      chapterId: 'chapter',
      runId: 'observed-run',
      candidate: { content: 'observed candidate' },
    };
    await expect(action('foreign', params, execute)).rejects.toThrow('foreign-author');
    await expect(action('owner', { ...params, runId: 'foreign' }, execute)).rejects.toThrow(
      'foreign-run',
    );
    writeFileSync(path.join(projectPath, 'project.yaml'), '{"changed":true}');
    await expect(action('owner', params, execute)).rejects.toThrow('stale-author-action');
    writeFileSync(path.join(projectPath, 'project.yaml'), '{}');
    controller.abort();
    await expect(action('owner', params, execute)).rejects.toThrow('stale-author-action');
    expect(execute).not.toHaveBeenCalled();
  });
});
