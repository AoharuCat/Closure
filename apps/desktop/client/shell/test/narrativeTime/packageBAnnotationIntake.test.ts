import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
} from '../fixtures/nativeAxisCompletionFixture';
import { preparePackageBWorldUpdate } from '../fixtures/packageBCaptureReadFixture';
import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { loadAgentPrompt, renderTemplate } from '@closure/desktop-agent';
import { upsertWorldSubject } from '../../main/db/worldStateRepository';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeSourceUpdateAction,
  parseNativeSourceUpdateArtifact,
  readNativeSourceUpdateInTx,
  sourceUpdatePromptVariables,
} from '../../main/runtime/piDurable/sourceUpdateActions';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';

afterEach(async () => {
  await disposeNativeAxisCompletionFixtures();
});

it('freezes real world identity metadata in the native original and exact expanded input without a model call', async () => {
  const f = await createNativeAxisCompletionFixture();
  const read = (operation: typeof f.operation) =>
    withNativeReadonlySnapshot(f.root, (tx) =>
      readNativeSourceUpdateInTx(tx, { operation, actor: DEFAULT_NATIVE_DIALOGUE_ACTOR }),
    );
  expect(read(f.operation).artifact.annotationIdentities?.subjects).toEqual([]);
  await f.ports.cancelNativeSourceUpdate!(f.action);
  upsertWorldSubject(f.projectId, {
    id: 'item:opaque-key-29',
    type: 'item',
    name: 'bronze key',
    firstSeenStoryTime: 0,
  });
  const action = await preparePackageBWorldUpdate(
    f.host,
    f.root,
    [f.chapterId],
    'identity-input-TEST',
  );
  const original = read(action.operation),
    artifact = original.artifact;
  expect(original.packetHash).toBe(action.expectedPacketHash);
  expect(nativeSourceHash(artifact)).toBe(original.packetHash);
  expect(artifact.annotationIdentities?.subjects).toEqual([
    { id: 'item:opaque-key-29', type: 'item', name: 'bronze key' },
  ]);
  expect(artifact.basis.world).toMatchObject({
    state: 'present',
    valueSha256: artifact.annotationIdentities!.worldSourceSha256,
  });
  const variables = sourceUpdatePromptVariables(
    'Saved exact chapter prose.',
    'episode-1',
    artifact.basis,
    artifact.annotationIdentities,
  );
  expect(JSON.parse(variables.sourceAnnotationContext).worldSubjects).toEqual(
    artifact.annotationIdentities!.subjects,
  );
  const step = artifact.packet.steps.find((row) => row.axis === 'cognitive')!;
  const prompt = await loadAgentPrompt('event-extractor-cognitive');
  expect(
    createHash('sha256').update(renderTemplate(prompt.userTemplate!, variables)).digest('hex'),
  ).toBe(step.inputSha256);
  expect(variables.draftText).not.toContain('item:opaque-key-29');
  expect(parseNativeSourceUpdateArtifact(artifact)).toEqual(artifact);
  expect(() =>
    parseNativeSourceUpdateArtifact({
      ...artifact,
      annotationIdentities: { ...artifact.annotationIdentities, worldSourceSha256: '0'.repeat(64) },
    }),
  ).toThrow();
  expect(() =>
    parseNativeSourceUpdateArtifact({
      ...artifact,
      annotationIdentities: {
        ...artifact.annotationIdentities,
        subjects: [
          ...artifact.annotationIdentities!.subjects,
          ...artifact.annotationIdentities!.subjects,
        ],
      },
    }),
  ).toThrow();
  expect(() =>
    parseNativeSourceUpdateArtifact({
      ...artifact,
      annotationIdentities: {
        ...artifact.annotationIdentities,
        subjects: [{ ...artifact.annotationIdentities!.subjects[0], firstSeenStoryTime: 99 }],
      },
    }),
  ).toThrow();
  const { annotationIdentities: _omitted, ...historical } = artifact;
  expect(parseNativeSourceUpdateArtifact(historical)).not.toHaveProperty('annotationIdentities');
  const legacy = sourceUpdatePromptVariables(
    'Saved exact chapter prose.',
    'episode-1',
    artifact.basis,
  );
  expect(
    sourceUpdatePromptVariables(
      'Saved exact chapter prose.',
      'episode-1',
      artifact.basis,
      undefined,
    ),
  ).toEqual(legacy);
  expect(JSON.parse(legacy.sourceAnnotationContext)).not.toHaveProperty('worldSubjects');
  expect(f.calls).toBe(0);
});

it('rejects a real world source mutation during annotation intake before any new original or extraction is accepted', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.ports.cancelNativeSourceUpdate!(f.action);
  const input = {
    projectPath: f.root,
    actionId: 'identity-drift-TEST',
    chapterIds: [f.chapterId],
    stages: ['world' as const],
  };
  await expect(
    captureNativeSourceUpdateAction(input, () => {
      upsertWorldSubject(f.projectId, {
        id: 'item:concurrent-key',
        type: 'item',
        name: 'changed after captured snapshot',
        firstSeenStoryTime: 0,
      });
      return captureNativeOperation(
        {
          projectPath: f.root,
          runPlan: { planId: 'identity-drift-TEST' },
          roles: {
            'source-update-world': {
              slot: 'extraction',
              permissionMode: 'readonly',
              toolCandidates: [],
              maxRounds: 1,
              generation: { responseMode: 'json' },
            },
          },
        },
        () => ({ ceilingTokens: 1000000 }),
      );
    }),
  ).rejects.toThrow('native-source-update-source-drift');
  expect(f.calls).toBe(0);
  expect(
    f.withNativeDb((db) =>
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
        )
        .get(),
    ),
  ).toEqual({ n: 1 });
});
