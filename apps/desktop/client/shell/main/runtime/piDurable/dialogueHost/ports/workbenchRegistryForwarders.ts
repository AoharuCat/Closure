import type { ClosureDialogueHost } from '../types/publicContracts';

type WorkbenchPortMethod = keyof ClosureDialogueHost['ports'];

export function createWorkbenchRegistryPortForwarders(deps: {
  readonly guardProjectPath: (projectPath: string) => void;
  readonly isShowcaseSandbox: (projectPath: string) => boolean;
  readonly assertNotShowcaseSandboxWrite: (projectPath: string) => void;
  readonly callWorkbenchPort: <K extends WorkbenchPortMethod>(
    projectPath: string,
    method: K,
    input: Parameters<NonNullable<ClosureDialogueHost['ports'][K]>>[0],
  ) => Promise<Awaited<ReturnType<NonNullable<ClosureDialogueHost['ports'][K]>>>>;
  readonly readWbPort: <K extends WorkbenchPortMethod, F>(
    projectPath: string,
    method: K,
    input: Parameters<NonNullable<ClosureDialogueHost['ports'][K]>>[0],
    fallback: F,
  ) => Promise<Awaited<ReturnType<NonNullable<ClosureDialogueHost['ports'][K]>>> | F>;
  readonly callOpenHostPort: <T>(
    projectPath: string,
    fallback: T,
    invoke: (host: ClosureDialogueHost) => Promise<T>,
  ) => Promise<T>;
}) {
  const {
    guardProjectPath,
    isShowcaseSandbox,
    assertNotShowcaseSandboxWrite,
    callWorkbenchPort,
    readWbPort,
    callOpenHostPort,
  } = deps;
  return {
    prepareNativeWorkbenchEffect: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['prepareNativeWorkbenchEffect']>>[0],
    ) => callWorkbenchPort(i.projectPath, 'prepareNativeWorkbenchEffect', i),
    finishNativeChapterResumeCheckpoint: (
      i: Parameters<
        NonNullable<ClosureDialogueHost['ports']['finishNativeChapterResumeCheckpoint']>
      >[0],
    ) =>
      callOpenHostPort(
        i.projectPath,
        undefined,
        (host) => host.ports.finishNativeChapterResumeCheckpoint?.(i) ?? Promise.resolve(),
      ),
    migrateNativeWorkbenchHistory: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['migrateNativeWorkbenchHistory']>>[0],
    ) => callWorkbenchPort(i.projectPath, 'migrateNativeWorkbenchHistory', i),
    readNativeWorkbenchTaskView: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchTaskView']>>[0],
    ) =>
      readWbPort(i.projectPath, 'readNativeWorkbenchTaskView', i, {
        status: 'unavailable' as const,
        reason: 'showcase-sandbox-readonly' as const,
      }),
    readNativeWorkbenchTarget: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchTarget']>>[0],
    ) => readWbPort(i.projectPath, 'readNativeWorkbenchTarget', i, undefined),
    readNativeWorkbenchPolicy: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchPolicy']>>[0],
    ) => readWbPort(i.projectPath, 'readNativeWorkbenchPolicy', i, 'discussion' as const),
    readNativeWorkbench: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbench']>>[0],
    ) => readWbPort(i.projectPath, 'readNativeWorkbench', i, undefined),
    requestNativeWorkbenchExecution: (
      i: Parameters<
        NonNullable<ClosureDialogueHost['ports']['requestNativeWorkbenchExecution']>
      >[0],
    ) => callWorkbenchPort(i.projectPath, 'requestNativeWorkbenchExecution', i),
    answerNativeWorkbenchExecution: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['answerNativeWorkbenchExecution']>>[0],
    ) => callWorkbenchPort(i.projectPath, 'answerNativeWorkbenchExecution', i),
    revokeNativeWorkbenchExecution: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['revokeNativeWorkbenchExecution']>>[0],
    ) => callWorkbenchPort(i.projectPath, 'revokeNativeWorkbenchExecution', i),
    setNativeWorkbenchMode: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['setNativeWorkbenchMode']>>[0],
    ) => callWorkbenchPort(i.projectPath, 'setNativeWorkbenchMode', i),
    archiveNativeWorkbenchLegacyReview: (
      i: Parameters<
        NonNullable<ClosureDialogueHost['ports']['archiveNativeWorkbenchLegacyReview']>
      >[0],
    ) => callWorkbenchPort(i.projectPath, 'archiveNativeWorkbenchLegacyReview', i),
    writeNativeWorkbenchDraft: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['writeNativeWorkbenchDraft']>>[0],
    ) => callWorkbenchPort(i.projectPath, 'writeNativeWorkbenchDraft', i),
    readNativeWorkbenchCheckpointHistory: (
      i: Parameters<
        NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchCheckpointHistory']>
      >[0],
    ) => readWbPort(i.projectPath, 'readNativeWorkbenchCheckpointHistory', i, ''),
    readNativeWorkbenchDiscussion: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchDiscussion']>>[0],
    ) => readWbPort(i.projectPath, 'readNativeWorkbenchDiscussion', i, ''),
    readNativeWorkbenchDraft: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchDraft']>>[0],
    ) => readWbPort(i.projectPath, 'readNativeWorkbenchDraft', i, undefined),
    browseNativeWorkbenchDrafts: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['browseNativeWorkbenchDrafts']>>[0],
    ) => readWbPort(i.projectPath, 'browseNativeWorkbenchDrafts', i, { drafts: [] }),
    discoverNativeWorkbenchDrafts: (
      i: Parameters<NonNullable<ClosureDialogueHost['ports']['discoverNativeWorkbenchDrafts']>>[0],
    ) => readWbPort(i.projectPath, 'discoverNativeWorkbenchDrafts', i, { drafts: [] }),
    async sendNativeWorkbenchMessage(
      input: Parameters<NonNullable<ClosureDialogueHost['ports']['sendNativeWorkbenchMessage']>>[0],
    ) {
      return callWorkbenchPort(
        input.target.operation.projectPath,
        'sendNativeWorkbenchMessage',
        input,
      );
    },
    async listNativeWorkbenchMessages(
      input: Parameters<
        NonNullable<ClosureDialogueHost['ports']['listNativeWorkbenchMessages']>
      >[0],
    ) {
      guardProjectPath(input.projectPath);
      if (isShowcaseSandbox(input.projectPath)) return { messages: [] };
      return callWorkbenchPort(input.projectPath, 'listNativeWorkbenchMessages', input);
    },
    async readNativeWorkbenchMessage(
      input: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchMessage']>>[0],
    ) {
      guardProjectPath(input.target.operation.projectPath);
      if (isShowcaseSandbox(input.target.operation.projectPath)) {
        throw new Error('workbench-session-not-found');
      }
      return callWorkbenchPort(
        input.target.operation.projectPath,
        'readNativeWorkbenchMessage',
        input,
      );
    },
    async cancelNativeWorkbenchMessage(
      input: Parameters<
        NonNullable<ClosureDialogueHost['ports']['cancelNativeWorkbenchMessage']>
      >[0],
    ) {
      guardProjectPath(input.projectPath);
      assertNotShowcaseSandboxWrite(input.projectPath);
      return callWorkbenchPort(input.projectPath, 'cancelNativeWorkbenchMessage', input);
    },
    async controlNativeWorkbenchTask(
      input: Parameters<NonNullable<ClosureDialogueHost['ports']['controlNativeWorkbenchTask']>>[0],
    ) {
      return callWorkbenchPort(
        input.target.operation.projectPath,
        'controlNativeWorkbenchTask',
        input,
      );
    },
    async assertNativeWorkbenchEffect(
      input: Parameters<
        NonNullable<ClosureDialogueHost['ports']['assertNativeWorkbenchEffect']>
      >[0],
    ) {
      return callWorkbenchPort(input.projectPath, 'assertNativeWorkbenchEffect', input);
    },
  };
}

export const normalizeCandidateTitles = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? [
        ...new Set(
          raw
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ]
    : [];

export async function persistCandidateTitlesForChapterFile(input: {
  readonly projectPath: string;
  readonly chapterId: string | undefined;
  readonly candidateTitles: readonly string[] | undefined;
  readonly withLock: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>;
  readonly loadSyncModule: () => Promise<{
    loadProject: (projectPath: string) => unknown;
    saveProject: (projectPath: string, doc: never) => void;
  }>;
  readonly logWarn: (meta: Record<string, unknown>, message: string) => void;
}): Promise<void> {
  const cleanId = typeof input.chapterId === 'string' ? input.chapterId.trim() : '';
  const cleanCandidates = normalizeCandidateTitles(input.candidateTitles);
  if (!cleanId || cleanCandidates.length === 0) return;
  try {
    await input.withLock(input.projectPath, async () => {
      const { loadProject, saveProject } = await input.loadSyncModule();
      const doc = loadProject(input.projectPath) as Record<string, unknown> | null;
      const novel = doc?.novel as Record<string, unknown> | undefined;
      const matched = Array.isArray(novel?.chapters)
        ? (novel.chapters.find(
            (ch) => ch && typeof ch === 'object' && (ch as Record<string, unknown>).id === cleanId,
          ) as Record<string, unknown> | undefined)
        : undefined;
      if (!doc || !matched) return;
      matched.candidate_titles = cleanCandidates;
      const meta = (
        doc.meta && typeof doc.meta === 'object' && !Array.isArray(doc.meta)
          ? doc.meta
          : (doc.meta = {})
      ) as Record<string, unknown>;
      meta.version =
        (typeof meta.version === 'number' && Number.isFinite(meta.version) ? meta.version : 0) + 1;
      meta.updated_at = new Date().toISOString();
      saveProject(input.projectPath, doc as never);
    });
  } catch (err) {
    input.logWarn(
      {
        err: err instanceof Error ? err.message : String(err),
        projectPath: input.projectPath,
        chapterId: cleanId,
      },
      '[closureChainIpc] best-effort candidate_titles sync skipped',
    );
  }
}
