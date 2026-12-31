import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { ModelRef, WorkbenchScope } from '@closure/shared-contracts';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA! },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected provider');
  },
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeManualChapterAction } from '../main/runtime/piDurable/nativeManualChapterAction';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { episodeOutlinesSchema } from '@closure/shared-contracts';
const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  setTaskSlotResolver(undefined);
  closeDb();
});
it.each([
  'accepted',
  'unanswered',
  'source-drift',
  'cancelled',
  'explicit-reader',
  'auto-create',
  'forged-auto-create',
] as const)(
  'manual native read question: %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'read-context-manual-'));
    allowPath(root);
    const doc = createEmptyProjectDocument('Read manual');
    doc.episode_outlines = episodeOutlinesSchema.parse([
      { id: 'ep-a', index: 0, title: 'Before' },
      { id: 'ep-b', index: 1, title: 'Target' },
    ]);
    if (scenario.endsWith('auto-create'))
      doc.episode_outlines = episodeOutlinesSchema.parse([
        { id: 'ep-b', index: 0, title: 'Target' },
      ]);
    doc.novel = {
      chapters: scenario.endsWith('auto-create')
        ? []
        : [
            { id: 'first', title: 'Before', sort_order: 0, sections: [] },
            { id: 'target', title: 'Target', sort_order: 1, sections: [] },
          ],
    };
    saveProject(root, doc);
    mkdirSync(path.join(root, 'chapters'));
    if (!scenario.endsWith('auto-create'))
      writeFileSync(path.join(root, 'chapters/first.md'), 'Before.');
    ensureProject({
      name: 'Read manual',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('manual read proof must never call model');
      },
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    const request = {
      projectPath: root,
      actionId: 'manual-read',
      episodeId: 'ep-b',
      ...(scenario.endsWith('auto-create') ? {} : { chapterId: 'target' }),
      ...(scenario === 'explicit-reader'
        ? {
            readContext: {
              version: 1 as const,
              hBoundary: 'target-chapter' as const,
              pov: 'reader' as const,
              storyTime: 7,
            },
          }
        : {}),
    };
    const capture = captureNativeOperation(
      {
        projectPath: root,
        roles: {
          'chain-mutation': {
            slot: 'writer-draft',
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 1,
          },
        },
        runPlan: { planId: 'owned' },
      },
      () => ({ ceilingTokens: 1000000 }),
    );
    await captureNativeManualChapterAction(request, capture);
    const view = await host.ports.prepareNativeManualChapter!({ request, capture });
    const author = view.author;
    const operation = author.operation;
    const read = () =>
      host.ports.readNativeReadContext!({
        projectPath: root,
        sessionId: operation.sessionId,
        source: 'manual',
        episodeId: 'ep-b',
        author,
      });
    expect(await read()).toMatchObject({ status: 'unavailable' });
    const scope: WorkbenchScope = {
      taskId: operation.originalRequestId,
      goal: 'Prepare the named chapter',
      targets: [{ domain: 'chapter', id: view.chapterId }],
      toolIds: ['accept_chapter_candidate'],
      termination: { kind: 'task', taskId: operation.originalRequestId },
    };
    const state = await host.ports.requestNativeWorkbenchExecution!({
      projectPath: root,
      sessionId: operation.sessionId,
      id: 'manual-final',
      text: 'Write this chapter',
      scope,
      expectedRevision: 0,
    });
    const expectedChapterLabel = scenario.endsWith('auto-create')
      ? '第 1 章《Target》'
      : '第 2 章《Target》';
    expect(state.question?.readContextQuestion?.candidates[0].detail).toContain(
      expectedChapterLabel,
    );
    expect(await read()).toMatchObject({ status: 'unavailable' });
    const answer = () =>
      host.ports.answerNativeWorkbenchExecution!({
        projectPath: root,
        sessionId: operation.sessionId,
        id: 'manual-allow',
        questionId: 'manual-final',
        text: 'Allow this precise scope',
        allow: true,
        scope,
        expectedRevision: state.revision,
      });
    if (scenario === 'source-drift') {
      const file = path.join(root, 'project.yaml');
      writeFileSync(file, readFileSync(file, 'utf8').replace('index: 0', 'index: 4'));
      await expect(answer()).rejects.toThrow();
      expect(await read()).toMatchObject({ status: 'unavailable' });
      return;
    }
    if (scenario === 'cancelled') {
      await host.ports.cancelNativeOperation!({ operation, reason: 'Actual author stopped' });
      await expect(answer()).rejects.toThrow();
      expect(await read()).toMatchObject({ status: 'unavailable' });
      return;
    }
    if (scenario === 'unanswered') return;
    await answer();
    const result = await read();
    expect(result, JSON.stringify(result)).toMatchObject({
      status: 'qualified',
      context: {
        target: { episodeId: 'ep-b', chapterId: view.chapterId },
        pov: { kind: scenario === 'explicit-reader' ? 'reader' : 'author' },
        provenance: { source: 'native-question' },
      },
    });
    if (result.status === 'qualified') {
      expect(result.context.h).toMatchObject({
        includeTargetPreEdit: scenario !== 'explicit-reader',
      });
      expect(result.context.t).toEqual(
        scenario === 'explicit-reader'
          ? { kind: 'ordinal-bound', ceiling: 7 }
          : { kind: 'unknown', reason: 'author-story-time-unspecified' },
      );
      expect(result.context.binding?.question).toEqual(state.question?.readContextQuestion?.ref);
    }
    if (scenario === 'forged-auto-create') {
      // Even the exact displayed target shape is not a confirmed native mutation.
      doc.novel = {
        chapters: [{ id: view.chapterId, title: 'Forged target', sort_order: 0, sections: [] }],
      };
      saveProject(root, doc);
      expect(await read()).toMatchObject({ status: 'unavailable' });
      return;
    }
    // Durable re-open retains the exact frozen proposal and answer; no new permissive context.
    await host.close();
    hosts.pop();
    const reopened = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(reopened);
    expect(
      await reopened.ports.readNativeReadContext!({
        projectPath: root,
        sessionId: operation.sessionId,
        source: 'manual',
        episodeId: 'ep-b',
        author,
      }),
    ).toEqual(result);
  },
  30000,
);
