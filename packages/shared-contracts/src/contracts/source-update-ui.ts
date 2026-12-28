import { z } from 'zod';
import {
  workbenchSourceUpdateFindResultSchema,
  workbenchSourceUpdateViewSchema,
  workbenchSourceUpdateReadInputSchema,
  type WorkbenchSourceUpdatePrepareInput,
  type WorkbenchSourceUpdateReadInput,
  type WorkbenchSourceUpdateActionInput,
  type WorkbenchSourceUpdateFindInput,
} from './workbench-source-update';
import { sourceUpdateAxisUsageDiagnosticSchema } from './source-update-axis-usage';
import type { PiNativeOperationUsage } from './piDialoguePorts';

type UsageGroup = PiNativeOperationUsage['byCallKey'][number];
type UsageAttempt = UsageGroup['attempts'][number];

const isSafeNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function isRetiredCliObservedAttempt(a: UsageAttempt): boolean {
  return (
    a.budgetMode === 'cli-observed' &&
    a.cliObservedRetired === true &&
    a.status === 'unknown' &&
    isSafeNonNegInt(a.observedTokens) &&
    a.heldTokens === 0 &&
    a.violation === undefined
  );
}

function isRetiredUsageAttempt(a: UsageAttempt): boolean {
  return (
    a.heldTokens === 0 &&
    a.violation === undefined &&
    ((a.status === 'settled' && isSafeNonNegInt(a.tokens)) || isRetiredCliObservedAttempt(a))
  );
}

function isUsageGroupSettled(group: UsageGroup): boolean {
  return (
    !group.hasViolation &&
    group.heldTokens === 0 &&
    group.attempts.length > 0 &&
    group.attempts.every(isRetiredUsageAttempt) &&
    (!group.hasUnknown || group.attempts.some(isRetiredCliObservedAttempt))
  );
}

function hasUnretiredUnknownUsage(usage: PiNativeOperationUsage | undefined): boolean {
  return (
    Boolean(usage?.hasUnknown) &&
    (!usage?.byCallKey.length ||
      usage.byCallKey.some((group) => !isUsageGroupSettled(group)) ||
      !usage.byCallKey.some((group) => group.attempts.some(isRetiredCliObservedAttempt)))
  );
}

/** Existing diagnostic read, bounded to one original packet chapter. The
 * selector never authorizes a project, source, operation or additional work. */
export const sourceUpdateReadInputSchema = workbenchSourceUpdateReadInputSchema.extend({
  axisChapterId: z.string().min(1).max(256).optional(),
});
export type SourceUpdateReadInput = import('zod').infer<typeof sourceUpdateReadInputSchema>;
export const sourceUpdateReadViewSchema = workbenchSourceUpdateViewSchema.safeExtend({
  axisUsage: sourceUpdateAxisUsageDiagnosticSchema.optional(),
});
export type SourceUpdateReadView = import('zod').infer<typeof sourceUpdateReadViewSchema>;

export const SOURCE_UPDATE_PAGE_MAX_BYTES = 4 * 1024 * 1024;

function checkPageSize(value: unknown): void {
  const serialized = JSON.stringify(value);
  if (
    serialized === undefined ||
    new TextEncoder().encode(serialized).byteLength > SOURCE_UPDATE_PAGE_MAX_BYTES
  ) {
    throw new Error('source-update:response-too-large');
  }
}

/** One response contract for main and renderer. This never grants or retries. */
export function parseSourceUpdateView(
  input:
    | WorkbenchSourceUpdatePrepareInput
    | WorkbenchSourceUpdateReadInput
    | SourceUpdateReadInput
    | WorkbenchSourceUpdateActionInput,
  raw: unknown,
) {
  checkPageSize(raw);
  const result = sourceUpdateReadViewSchema.parse(raw);
  const projectPath = 'operation' in input ? input.operation.projectPath : input.projectPath;
  if (result.operation.projectPath !== projectPath || result.packet.projectPath !== projectPath) {
    throw new Error('source-update:response-project-mismatch');
  }
  if ('operation' in input) {
    if (
      result.operation.sessionId !== input.operation.sessionId ||
      result.operation.originalRequestId !== input.operation.originalRequestId ||
      ('expectedPacketHash' in input && result.packetHash !== input.expectedPacketHash)
    ) {
      throw new Error('source-update:response-operation-mismatch');
    }
  } else if (
    result.packet.actionId !== input.actionId ||
    result.packet.selections.length !== input.chapterIds.length ||
    result.packet.selections.some((item) => !input.chapterIds.includes(item.chapterId)) ||
    result.packet.stages.length !== input.stages.length ||
    result.packet.stages.some((stage) => !input.stages.includes(stage))
  ) {
    throw new Error('source-update:response-selection-mismatch');
  }
  if (
    result.axisUsage &&
    (result.axisUsage.operation.projectPath !== result.operation.projectPath ||
      result.axisUsage.operation.sessionId !== result.operation.sessionId ||
      result.axisUsage.operation.originalRequestId !== result.operation.originalRequestId ||
      (result.axisUsage.packetHash !== undefined &&
        result.axisUsage.packetHash !== result.packetHash) ||
      !result.packet.selections.some((item) => item.chapterId === result.axisUsage!.chapterId) ||
      ('axisChapterId' in input &&
        input.axisChapterId !== undefined &&
        input.axisChapterId !== result.axisUsage.chapterId))
  ) {
    throw new Error('source-update:response-axis-mismatch');
  }
  const diagnostic = result.axisUsage;
  if (diagnostic) {
    const usage = diagnostic.nativeUsage;
    if (
      usage &&
      (usage.operations.length !== 1 ||
        usage.operations.some(
          (owner) =>
            owner.projectPath !== result.operation.projectPath ||
            owner.sessionId !== result.operation.sessionId ||
            owner.originalRequestId !== result.operation.originalRequestId,
        ))
    ) {
      throw new Error('source-update:response-axis-usage-owner-mismatch');
    }
    const steps = result.packet.steps.filter((step) => step.chapterId === diagnostic.chapterId);
    const usageHasUnretiredUnknown = hasUnretiredUnknownUsage(usage);
    const distinctRows =
      new Set(diagnostic.rows.map((row) => row.stepId)).size === diagnostic.rows.length;
    if (
      !distinctRows ||
      diagnostic.rows.some((row) => {
        const step = steps.find((item) => item.id === row.stepId);
        const answer = row.completedAnswer;
        if (!step) return true;
        const belongs = (callKey: string) => {
          const prefix = `${step.invocationKey}:author-attempt:`,
            suffix = callKey.slice(prefix.length);
          return (
            callKey === step.invocationKey ||
            (callKey.startsWith(prefix) &&
              /^[1-9][0-9]*$/.test(suffix) &&
              Number.isSafeInteger(Number(suffix)) &&
              Number(suffix) > 1)
          );
        };
        const originalCalls = usage?.byCallKey.filter((group) => belongs(group.callKey)) ?? [];
        const settled = row.nativeCalls.length > 0 && row.nativeCalls.every(isUsageGroupSettled);
        return (
          row.chapterId !== step.chapterId ||
          row.episodeId !== step.episodeId ||
          row.axis !== step.axis ||
          row.invocationKey !== step.invocationKey ||
          (answer !== undefined &&
            (answer.stepId !== step.id ||
              answer.invocationKey !== step.invocationKey ||
              answer.inputSha256 !== step.inputSha256 ||
              answer.systemSha256 !== step.systemSha256 ||
              !row.nativeCalls.some((group) =>
                group.attempts.some((attempt) => attempt.conversationId === answer.conversationId),
              ))) ||
          new Set(row.nativeCalls.map((group) => group.callKey)).size !== row.nativeCalls.length ||
          row.nativeCalls.length !== originalCalls.length ||
          row.nativeCalls.some((group) => {
            const original = originalCalls.find((item) => item.callKey === group.callKey);
            return !original || JSON.stringify(group) !== JSON.stringify(original);
          }) ||
          (row.accounting === 'settled' && !settled) ||
          (row.qualification === 'current' &&
            (answer === undefined ||
              row.accounting !== 'settled' ||
              !settled ||
              row.gaps.length !== 0 ||
              result.state !== 'completed' ||
              result.latestResume?.state === 'unfinished' ||
              diagnostic.packetHash !== result.packetHash ||
              diagnostic.gaps.length !== 0 ||
              diagnostic.unattributedCallKeys.length !== 0 ||
              !usage ||
              usageHasUnretiredUnknown ||
              usage.hasViolation ||
              usage.heldTokens !== 0))
        );
      })
    )
      throw new Error('source-update:response-axis-row-mismatch');
    if (
      (diagnostic.coverage === 'no-axis-steps' &&
        (steps.length !== 0 || diagnostic.rows.length !== 0)) ||
      (diagnostic.coverage === 'qualified' &&
        (diagnostic.packetHash !== result.packetHash ||
          result.state !== 'completed' ||
          result.latestResume?.state === 'unfinished' ||
          steps.length === 0 ||
          diagnostic.rows.length !== steps.length ||
          diagnostic.rows.some((row) => row.qualification !== 'current') ||
          diagnostic.gaps.length !== 0 ||
          diagnostic.unattributedCallKeys.length !== 0 ||
          !usage ||
          usageHasUnretiredUnknown ||
          usage.hasViolation ||
          usage.heldTokens !== 0))
    ) {
      throw new Error('source-update:response-axis-coverage-mismatch');
    }
  }
  return result;
}

export function parseSourceUpdateFindResult(input: WorkbenchSourceUpdateFindInput, raw: unknown) {
  checkPageSize(raw);
  const result = workbenchSourceUpdateFindResultSchema.parse(raw);
  if (
    result.items.some(
      (item) =>
        item.operation.projectPath !== input.projectPath ||
        item.packet.projectPath !== input.projectPath ||
        (input.actionId !== undefined && item.packet.actionId !== input.actionId) ||
        (input.chapterIds !== undefined &&
          !item.packet.selections.some((selection) =>
            input.chapterIds!.includes(selection.chapterId),
          )),
    )
  ) {
    throw new Error('source-update:response-find-mismatch');
  }
  return result;
}
