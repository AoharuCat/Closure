import { afterEach, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmBestEffort } from './rmBestEffort';
import {
  createWorkflowRuntime as createRuntime,
  _setAuthorProfilePathForTest as setProfilePath,
} from '../src/runtime/workflow';
import { scriptedNativePorts, currentScriptedNativeOriginal } from './scriptedNativeFixtures';
import {
  createFiniteChapterWorkflowFixture,
  type FiniteChapterWorkflowFixture,
} from './finiteChapterWorkflowFixture';
import type {
  NativeDialoguePorts,
  PiNativeChildInput,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
export * from '../src/runtime/workflow';

const privateProfileRoots: string[] = [];
const chapterFixtures: FiniteChapterWorkflowFixture[] = [];
let explicitProfile: string | null | undefined;
export function _setAuthorProfilePathForTest(value: string | null) {
  explicitProfile = value;
  setProfilePath(value);
}
afterEach(() => {
  for (const fixture of chapterFixtures.splice(0)) fixture.dispose();
  while (privateProfileRoots.length) rmBestEffort(privateProfileRoots.pop()!);
  explicitProfile = undefined;
  setProfilePath(null);
});
export let lastNativeFixtureInput: PiNativeChildInput | PiNativeTurnInput | undefined;

export function createWorkflowRuntime(options: Parameters<typeof createRuntime>[0] = {}) {
  if (explicitProfile === undefined) {
    const privateProfileRoot = mkdtempSync(join(tmpdir(), 'closure-native-fixture-profile-'));
    privateProfileRoots.push(privateProfileRoot);
    setProfilePath(join(privateProfileRoot, 'author-profile.md'));
  }
  const generate =
    options.generate ??
    vi.fn(async () => {
      throw new Error('native fixture model script missing');
    });
  const nativeDialogue = options.nativeDialogue ?? scriptedNativePorts(generate);
  const finite = new Map<string, FiniteChapterWorkflowFixture>();
  const pendingIntakes = new Set<string>();
  const project = (projectPath: string) => {
    let fixture = finite.get(projectPath);
    if (!fixture) {
      fixture = createFiniteChapterWorkflowFixture({
        projectPath,
        generate,
        runtime: { ...runtime, prepareChapterOperation: originalPrepare },
        currentAuthorOriginal: currentScriptedNativeOriginal,
      });
      finite.set(projectPath, fixture);
      chapterFixtures.push(fixture);
    }
    return fixture;
  };
  const ports: NativeDialoguePorts = {
    ...nativeDialogue,
    ...(!options.nativeDialogue
      ? ({
          captureNativeAuthorOperation: (input) =>
            project(input.projectPath).ports.captureNativeAuthorOperation!(input),
          createNativeChapterSourceValidator: (input) =>
            project(input.projectPath).ports.createNativeChapterSourceValidator!(input),
          readNativeChapterCheckpoint: (input) =>
            project(input.projectPath).ports.readNativeChapterCheckpoint!(input),
          persistNativeChapterCheckpoint: (input) =>
            project(input.projectPath).ports.persistNativeChapterCheckpoint!(input),
          consumeNativeChapterCheckpoint: (input) =>
            project(input.checkpoint.projectPath).ports.consumeNativeChapterCheckpoint!(input),
          runNativeOperationRoot: (input) =>
            project(input.projectPath).ports.runNativeOperationRoot!(input),
          runNativeOperationOneShot: (input) =>
            project(input.operation.projectPath).ports.runNativeOperationOneShot!(input),
          readNativeOperationRoleToolCandidates: (input) =>
            project(input.operation.projectPath).ports.readNativeOperationRoleToolCandidates!(
              input,
            ),
          readNativeOperation: (input) =>
            project(input.projectPath).ports.readNativeOperation!(input),
          readNativeReadContext: (input) =>
            project(input.projectPath).ports.readNativeReadContext!(input),
          observeNativeChapterWorldSource: (input) =>
            project(input.operation.projectPath).ports.observeNativeChapterWorldSource!(input),
          cancelNativeOperation: (input) =>
            project(input.operation.projectPath).ports.cancelNativeOperation!(input),
          runNativeOperationTool: (input, execute) =>
            project(input.operation.projectPath).ports.runNativeOperationTool!(input, execute),
        } satisfies Partial<NativeDialoguePorts>)
      : {}),
    runNativeTurn: (input, execute) => {
      lastNativeFixtureInput = input;
      return nativeDialogue.runNativeTurn(input, execute);
    },
    runNativeChild: (input, execute) => {
      lastNativeFixtureInput = input;
      return input.operation?.source === 'chapter-chain' && !options.nativeDialogue
        ? project(input.projectPath).ports.runNativeChild(input, execute)
        : nativeDialogue.runNativeChild(input, execute);
    },
  };
  const runtime = createRuntime({ ...options, generate, nativeDialogue: ports });
  if (options.nativeDialogue) return runtime;
  const originalPrepare = runtime.prepareChapterOperation.bind(runtime);
  const originalChain = runtime.runChapterChain.bind(runtime);
  runtime.prepareChapterOperation = async (sessionId, artifacts, control) => {
    const owner = runtime.getSession(sessionId);
    if (!owner) throw new Error('finite-chapter:owner-unavailable');
    if (
      control.original &&
      JSON.stringify(control.original) !== JSON.stringify(currentScriptedNativeOriginal())
    )
      throw new Error('finite-chapter:live-original-required');
    await project(owner.projectPath).admit(
      sessionId,
      artifacts,
      control.basis,
      true,
      control.original,
    );
    pendingIntakes.add(sessionId);
  };
  runtime.runChapterChain = async (sessionId, artifacts, runOptions) => {
    const owner = runtime.getSession(sessionId);
    if (!owner) throw new Error('finite-chapter:owner-unavailable');
    if (!runOptions?.resume?.fromSnapshot && !pendingIntakes.has(sessionId)) {
      await project(owner.projectPath).admit(sessionId, artifacts, undefined, true);
      pendingIntakes.add(sessionId);
    }
    const result = await originalChain(sessionId, artifacts, runOptions);
    if (!result.errors.some((error) => error.startsWith('chain_run_active|')))
      pendingIntakes.delete(sessionId);
    return result;
  };
  return runtime;
}
