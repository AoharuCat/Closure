import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadAgentPrompt } from '@closure/desktop-agent';
import {
  sameWorkIdentity,
  worldPatchAxisSchema,
  type NativeDialoguePorts,
  type PiNativeOperationRef,
  type PiNativeOperationUsage,
  type SourceWorkIdentity,
  type SourceQualification,
  type SourceUpdateAxisUsageGap,
  type SourceUpdateAxisUsageDiagnostic,
  type SourceUpdateAxisUsageRow,
} from '@closure/shared-contracts';
import {
  workbenchSourceUpdateReadInputSchema,
  workbenchSourceUpdateViewSchema,
  type WorkbenchSourceUpdatePacket,
  type WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';
import {
  assertQualifiedSourceReadsCurrent,
  qualifySource,
  resolveProjectWorkIdentity,
} from '../fs/sourceObserver';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { requireNativeDialoguePort } from '@closure/shell-core/core/nativeDialoguePorts';
import { readChapterSourceChecked, resolveEpisodeMetaForChapter } from './chapterChunkIndexer';
import {
  isRetiredCliObservedAttempt,
  isUsageGroupUnsettled,
  stripBudgetUnitsFromUsage,
} from './derivedAxisUsageHelpers';
/** Read-side native seam, never an IPC/model proof parameter. */
export interface DerivedAxisUsageNativeCompletions {
  operation: PiNativeOperationRef;
  packetHash: string;
  chapterId: string;
  accountedProjectDocumentSha256?: string;
  steps: {
    stepId: string;
    invocationKey: string;
    conversationId: string;
    nativeEntryId: string;
    inputSha256: string;
    systemSha256: string;
    outputSha256: string;
  }[];
}

export type DerivedAxisUsageNativePorts = Pick<
  NativeDialoguePorts,
  'readNativeSourceUpdate' | 'readNativeOperationUsage'
> & {
  readNativeSourceUpdateAxisCompletions?: (
    input: {
      operation: PiNativeOperationRef;
      expectedPacketHash: string;
      chapterId: string;
    },
    captureFinalRead?: (assertCurrent: () => void, usage: PiNativeOperationUsage) => void,
  ) => Promise<DerivedAxisUsageNativeCompletions>;
};

export type DerivedAxisUsageGap = SourceUpdateAxisUsageGap;
export type DerivedAxisUsageRow = SourceUpdateAxisUsageRow;
export type DerivedAxisUsageDiagnostic = SourceUpdateAxisUsageDiagnostic;

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const same = (left: unknown, right: unknown) => nativeSourceHash(left) === nativeSourceHash(right);
const unique = <T>(values: T[]): T[] => [...new Set(values)];

function stepForCall(packet: WorkbenchSourceUpdatePacket, callKey: string) {
  return packet.steps.find((step) => {
    if (callKey === step.invocationKey) return true;
    const prefix = `${step.invocationKey}:author-attempt:`;
    if (!callKey.startsWith(prefix)) return false;
    const suffix = callKey.slice(prefix.length);
    return (
      /^[1-9][0-9]*$/.test(suffix) && Number.isSafeInteger(Number(suffix)) && Number(suffix) > 1
    );
  });
}

/** Only the effective recipe actually used by the existing producer. The prompt
 * loader owns its process-lifetime resource cache; no alternative recipe clock. */
async function recipeMatches(packet: WorkbenchSourceUpdatePacket): Promise<boolean> {
  const recipes: Record<string, { system: string; userTemplate: string }> = {};
  for (const axis of worldPatchAxisSchema.options) {
    const prompt = await loadAgentPrompt(`event-extractor-${axis}`);
    if (!prompt.system || !prompt.userTemplate) throw new Error('axis-recipe-unavailable');
    recipes[axis] = prompt;
  }
  return nativeSourceHash(recipes) === packet.recipe.sha256;
}

function viewWitness(view: WorkbenchSourceUpdateView) {
  const { facts: _facts, nextCursor: _cursor, ...head } = view;
  return head;
}

/** Bounded diagnostic for one selected chapter of an existing native source-update action. */
export async function readDerivedAxisUsage(
  input: {
    projectId: string;
    operation: PiNativeOperationRef;
    chapterId: string;
    signal?: AbortSignal;
    /** Internal caller restrictions, never accepted from an IPC/model payload. */
    expectedWork?: SourceWorkIdentity;
    assertReadScope?: () => void;
    expectedNativeView?: WorkbenchSourceUpdateView;
  },
  suppliedPorts?: DerivedAxisUsageNativePorts,
  captureFinalRead?: (finalize: () => DerivedAxisUsageDiagnostic) => void,
): Promise<DerivedAxisUsageDiagnostic> {
  const assertRead = () => {
    input.assertReadScope?.();
    input.signal?.throwIfAborted();
  };
  assertRead();
  const { operation } = workbenchSourceUpdateReadInputSchema.parse({ operation: input.operation });
  const chapterId = input.chapterId;
  if (
    !chapterId ||
    chapterId.length > 256 ||
    chapterId === '.' ||
    chapterId === '..' ||
    /[/\\]/.test(chapterId)
  )
    throw new Error('axis-usage-invalid-chapter');
  assertSafePath(operation.projectPath);
  assertRead();
  const identity = resolveProjectWorkIdentity(operation.projectPath);
  if (
    !identity.ok ||
    identity.identity.registryId !== input.projectId ||
    (input.expectedWork && !sameWorkIdentity(input.expectedWork, identity.identity))
  )
    throw new Error('axis-usage-work-mismatch');
  const ports =
    suppliedPorts ??
    (requireNativeDialoguePort('readNativeDialoguePorts')(
      operation.projectPath,
    ) as DerivedAxisUsageNativePorts);
  const diagnostic: DerivedAxisUsageDiagnostic = {
    projection: 'native-axis-usage',
    operation,
    chapterId,
    coverage: 'incomplete',
    sourceQualifications: [],
    rows: [],
    unattributedCallKeys: [],
    gaps: [],
  };
  const assertExpectedWork = () => {
    assertRead();
    if (input.expectedWork) {
      const fresh = resolveProjectWorkIdentity(operation.projectPath);
      if (!fresh.ok || !sameWorkIdentity(input.expectedWork, fresh.identity))
        throw new Error('axis-usage-work-mismatch');
    }
  };
  let checkSources = assertExpectedWork;
  let projectRows = () => {};
  let assertNativeCurrent: (() => void) | undefined;
  const finalize = () => {
    checkSources();
    if (!diagnostic.gaps.includes('source-not-current')) assertNativeCurrent?.();
    projectRows();
    diagnostic.gaps = unique(diagnostic.gaps);
    return diagnostic;
  };
  const finish = () => {
    const result = finalize();
    captureFinalRead?.(finalize);
    return result;
  };
  if (!ports.readNativeSourceUpdate) {
    diagnostic.gaps.push('native-read-unavailable');
    return finish();
  }
  let view: WorkbenchSourceUpdateView;
  try {
    view = workbenchSourceUpdateViewSchema.parse(
      await ports.readNativeSourceUpdate({ operation, limit: 1 }),
    );
  } catch {
    assertRead();
    diagnostic.gaps.push('native-read-unavailable');
    return finish();
  }
  assertRead();
  if (!same(view.operation, operation) || !sameWorkIdentity(view.packet.work, identity.identity))
    throw new Error('axis-usage-native-work-mismatch');
  if (input.expectedNativeView && !same(viewWitness(input.expectedNativeView), viewWitness(view)))
    throw new Error('axis-usage-native-head-mismatch');
  const selected = view.packet.selections.find((item) => item.chapterId === chapterId);
  if (!selected) throw new Error('axis-usage-chapter-not-selected');
  diagnostic.packetHash = view.packetHash;
  const steps = view.packet.steps.filter((item) => item.chapterId === chapterId);
  if (!steps.length) {
    diagnostic.coverage = 'no-axis-steps';
    return finish();
  }

  let sourceCurrent = true;
  let projectDocRefStale = false;
  const chapterFile = path.join(operation.projectPath, 'chapters', `${chapterId}.md`);
  const projectFile = path.join(operation.projectPath, 'project.yaml');
  let chapterWitness: ReturnType<typeof readNativeConsumedFile>['source'] | undefined;
  let projectWitness: ReturnType<typeof readNativeConsumedFile>['source'] | undefined;
  let projectDocSha256: string | undefined;
  const sourceWitnesses: SourceQualification[] = [];
  const nonProjectDocWitnesses: SourceQualification[] = [];
  try {
    for (const ref of selected.sourceRefs) {
      const qualification = await qualifySource({
        projectPath: operation.projectPath,
        ref,
        signal: input.signal,
      });
      sourceWitnesses.push(qualification);
      if (ref.domain !== 'project-document') nonProjectDocWitnesses.push(qualification);
      if (qualification.status !== 'current') {
        if (ref.domain === 'project-document' && qualification.reason === 'source-changed')
          projectDocRefStale = true;
        else sourceCurrent = false;
      }
    }
    const mapping = await resolveEpisodeMetaForChapter(operation.projectPath, chapterId);
    const source = readChapterSourceChecked(
      operation.projectPath,
      chapterId,
      (bytes) => {
        sourceCurrent &&= sha(bytes) === selected.rawChapterSha256;
      },
      input.signal,
    );
    sourceCurrent &&=
      mapping.episodeId === selected.episodeId &&
      mapping.episodeIndex === selected.episodeIndex &&
      source.kind === 'text' &&
      sha(source.text) === selected.draftSha256;
    // Capture only after the existing chapter reader admitted this path/root.
    // The native reader binds the raw hash and physical generation to one fd.
    if (source.kind === 'text') {
      chapterWitness = readNativeConsumedFile(chapterFile, operation.projectPath).source;
      projectWitness = readNativeConsumedFile(projectFile, operation.projectPath).source;
      if (projectDocRefStale)
        projectDocSha256 = readNativeChapterProjectDocumentWithSha(operation.projectPath).sha256;
      sourceCurrent &&=
        chapterWitness.sha256 === selected.rawChapterSha256 && chapterWitness.fingerprint !== null;
    }
  } catch {
    assertRead();
    sourceCurrent = false;
  }
  diagnostic.sourceQualifications = sourceWitnesses;
  if (!sourceCurrent) diagnostic.gaps.push('source-not-current');
  try {
    if (!(await recipeMatches(view.packet))) diagnostic.gaps.push('recipe-not-current');
  } catch {
    assertRead();
    diagnostic.gaps.push('recipe-unavailable');
  }
  assertRead();

  if (view.state === 'stopped') diagnostic.gaps.push('operation-cancelled');
  if (view.state !== 'completed' || view.latestResume?.state === 'unfinished')
    diagnostic.gaps.push('operation-not-completed');
  if (ports.readNativeOperationUsage) {
    try {
      const usage = await ports.readNativeOperationUsage({ operation });
      if (
        usage.complete !== true ||
        usage.operations.length !== 1 ||
        !same(usage.operations[0], operation)
      )
        diagnostic.gaps.push('native-usage-owner-mismatch');
      else diagnostic.nativeUsage = stripBudgetUnitsFromUsage(structuredClone(usage));
    } catch {
      assertRead();
      diagnostic.gaps.push('native-usage-unavailable');
    }
  } else diagnostic.gaps.push('native-usage-unavailable');
  assertRead();

  const usage = diagnostic.nativeUsage;
  if (usage) {
    diagnostic.unattributedCallKeys = usage.byCallKey
      .filter((group) => !stepForCall(view.packet, group.callKey))
      .map((group) => group.callKey);
    if (diagnostic.unattributedCallKeys.length) diagnostic.gaps.push('unattributed-native-calls');
    // Native usage and action heads are read independently. A changed second
    // snapshot remains visible as historical accounting, never current proof.
    try {
      const afterUsage = await ports.readNativeOperationUsage!({ operation });
      if (!same(usage, stripBudgetUnitsFromUsage(afterUsage)))
        diagnostic.gaps.push('native-facts-changed');
    } catch {
      assertRead();
      diagnostic.gaps.push('native-facts-changed');
    }
  }
  let after: WorkbenchSourceUpdateView | undefined;
  try {
    after = workbenchSourceUpdateViewSchema.parse(
      await ports.readNativeSourceUpdate({ operation, limit: 1 }),
    );
  } catch {
    assertRead();
    diagnostic.gaps.push('native-read-unavailable');
  }
  if (after) {
    if (!same(viewWitness(view), viewWitness(after))) {
      if (input.expectedNativeView) throw new Error('axis-usage-native-head-mismatch');
      diagnostic.gaps.push('native-facts-changed');
    }
    if (after.state === 'stopped') diagnostic.gaps.push('operation-cancelled');
  }
  try {
    const mapping = await resolveEpisodeMetaForChapter(operation.projectPath, chapterId);
    if (mapping.episodeId !== selected.episodeId || mapping.episodeIndex !== selected.episodeIndex)
      diagnostic.gaps.push('source-not-current');
  } catch {
    assertRead();
    diagnostic.gaps.push('source-not-current');
  }
  try {
    if (!(await recipeMatches(view.packet))) diagnostic.gaps.push('recipe-not-current');
  } catch {
    assertRead();
    diagnostic.gaps.push('recipe-unavailable');
  }
  // Reopen the original native completion after all other awaited diagnostics.
  // Only the owner's original validators can provide this witness.
  let completions: DerivedAxisUsageNativeCompletions | undefined;
  let completionUsage: PiNativeOperationUsage | undefined;
  if (!ports.readNativeSourceUpdateAxisCompletions)
    diagnostic.gaps.push('native-completed-axis-proof-unavailable');
  else {
    try {
      completions = await ports.readNativeSourceUpdateAxisCompletions(
        { operation, expectedPacketHash: view.packetHash, chapterId },
        (read, capturedUsage) => {
          assertNativeCurrent = read;
          completionUsage = capturedUsage;
        },
      );
      if (
        !same(completions.operation, operation) ||
        completions.packetHash !== view.packetHash ||
        completions.chapterId !== chapterId ||
        completions.steps.length !== steps.length ||
        new Set(completions.steps.map((item) => item.stepId)).size !== steps.length ||
        typeof assertNativeCurrent !== 'function'
      ) {
        completions = undefined;
        diagnostic.gaps.push('native-completed-axis-proof-mismatch');
      }
    } catch {
      assertRead();
      diagnostic.gaps.push('native-completed-axis-proof-rejected');
    }
  }
  if (
    completions &&
    (!usage || !completionUsage || !same(usage, stripBudgetUnitsFromUsage(completionUsage)))
  )
    throw new Error('axis-usage-native-usage-changed');
  if (
    projectDocRefStale &&
    !(
      completions?.accountedProjectDocumentSha256 !== undefined &&
      projectDocSha256 === completions.accountedProjectDocumentSha256
    )
  ) {
    sourceCurrent = false;
    diagnostic.gaps.push('source-not-current');
  }
  if (input.expectedNativeView) {
    const finalHead = workbenchSourceUpdateViewSchema.parse(
      await ports.readNativeSourceUpdate({ operation, limit: 1 }),
    );
    assertRead();
    if (!same(viewWitness(input.expectedNativeView), viewWitness(finalHead)))
      throw new Error('axis-usage-native-head-mismatch');
  }
  checkSources = () => {
    assertExpectedWork();
    try {
      const fresh = resolveProjectWorkIdentity(operation.projectPath);
      if (!fresh.ok || !sameWorkIdentity(identity.identity, fresh.identity))
        diagnostic.gaps.push('source-not-current');
      if (sourceCurrent)
        assertQualifiedSourceReadsCurrent(
          projectDocRefStale ? nonProjectDocWitnesses : sourceWitnesses,
        );
      assertSafePath(operation.projectPath);
      if (
        !chapterWitness?.fingerprint ||
        !same(chapterWitness, readNativeConsumedFile(chapterFile, operation.projectPath).source) ||
        !projectWitness?.fingerprint ||
        !same(projectWitness, readNativeConsumedFile(projectFile, operation.projectPath).source) ||
        (projectDocRefStale &&
          readNativeChapterProjectDocumentWithSha(operation.projectPath).sha256 !==
            projectDocSha256)
      )
        diagnostic.gaps.push('source-not-current');
    } catch {
      assertRead();
      diagnostic.gaps.push('source-not-current');
    }
  };
  assertRead();
  projectRows = () => {
    const hasUnretiredUnknown =
      Boolean(usage?.hasUnknown) &&
      (!usage?.byCallKey.length ||
        usage.byCallKey.some(isUsageGroupUnsettled) ||
        !usage.byCallKey.some((group) => group.attempts.some(isRetiredCliObservedAttempt)));
    diagnostic.rows = steps.map((step) => {
      const nativeCalls =
        usage?.byCallKey.filter(
          (group) => stepForCall(view.packet, group.callKey)?.id === step.id,
        ) ?? [];
      const accounting = !usage
        ? 'unavailable'
        : !nativeCalls.length
          ? 'not-recorded'
          : nativeCalls.some(isUsageGroupUnsettled)
            ? 'unknown'
            : 'settled';
      const gaps = [...diagnostic.gaps];
      if (accounting === 'not-recorded') gaps.push('axis-usage-not-recorded');
      if (accounting === 'unknown' || hasUnretiredUnknown || usage?.hasViolation)
        gaps.push('axis-usage-unsettled');
      const proof = completions?.steps.find((item) => item.stepId === step.id);
      const proofMatches =
        proof !== undefined &&
        proof.invocationKey === step.invocationKey &&
        proof.inputSha256 === step.inputSha256 &&
        proof.systemSha256 === step.systemSha256 &&
        /^[a-f0-9]{64}$/.test(proof.outputSha256) &&
        /^[1-9][0-9]*$/.test(proof.nativeEntryId) &&
        nativeCalls.some((group) =>
          group.attempts.some((attempt) => attempt.conversationId === proof.conversationId),
        );
      if (completions && !proofMatches) gaps.push('native-completed-axis-proof-mismatch');
      const qualification = gaps.includes('operation-cancelled')
        ? 'cancelled'
        : gaps.includes('source-not-current') || gaps.includes('recipe-not-current')
          ? 'stale'
          : gaps.includes('native-facts-changed') || accounting === 'unknown'
            ? 'partial'
            : accounting === 'not-recorded'
              ? 'missing'
              : gaps.length === 0 && proofMatches && accounting === 'settled'
                ? 'current'
                : 'unverified';
      return {
        stepId: step.id,
        chapterId,
        episodeId: step.episodeId,
        axis: step.axis,
        invocationKey: step.invocationKey,
        qualification,
        accounting,
        nativeCalls,
        ...(proofMatches ? { completedAnswer: structuredClone(proof) } : {}),
        gaps: unique(gaps),
      };
    });
    diagnostic.coverage = diagnostic.rows.every((row) => row.qualification === 'current')
      ? 'qualified'
      : 'incomplete';
  };
  return finish();
}
