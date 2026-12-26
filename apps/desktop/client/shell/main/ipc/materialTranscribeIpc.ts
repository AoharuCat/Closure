import path from 'node:path';
import {
  transcribeMediaIpcInputSchema,
  type TranscribeMediaIpcInput,
  type TranscribeMediaIpcResult,
} from '@closure/shared-contracts';
import { resolveAuthoritativeProjectId } from '@closure/storage-engine/db/projectDatabase';
import { sendMaterialChanged } from '@closure/shell-core/core/materialNotify';
import {
  executeMediaTranscribeCore,
  type ExecuteMediaTranscribeCoreOptions,
} from '../research/media/mediaToolHandlers';
import {
  defineDomainAction,
  type DefineDomainActionOptions,
  type DomainActionContext,
} from '../security/domainAction';

export interface MaterialTranscribeIpcDeps {
  readonly transcribeCore?: (
    options: ExecuteMediaTranscribeCoreOptions,
  ) => ReturnType<typeof executeMediaTranscribeCore>;
  readonly notify?: typeof sendMaterialChanged;
  readonly ipc?: DefineDomainActionOptions['ipc'];
}

export async function executeMaterialTranscribeIpc(
  ctx: Pick<DomainActionContext, 'projectId' | 'projectPath' | 'allowAdult' | 'isShowcaseSandbox'>,
  input: TranscribeMediaIpcInput,
  deps: MaterialTranscribeIpcDeps = {},
): Promise<TranscribeMediaIpcResult> {
  const projectPath = path.resolve(ctx.projectPath ?? input.projectPath);
  const projectId = ctx.projectId || resolveAuthoritativeProjectId(projectPath);
  const allowAdult = ctx.allowAdult === true && !ctx.isShowcaseSandbox;
  const controller = new AbortController();
  const runCore = deps.transcribeCore ?? executeMediaTranscribeCore;

  const asr = await runCore({
    input: {
      ...(input.materialId ? { materialId: input.materialId } : {}),
      ...(input.filePath ? { filePath: input.filePath } : {}),
      ...(input.range ? { range: input.range } : {}),
      ...(input.language ? { language: input.language } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.maxCues !== undefined ? { maxCues: input.maxCues } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    },
    projectPath,
    projectId,
    allowAdult,
    signal: controller.signal,
  });

  if (input.materialId) {
    (deps.notify ?? sendMaterialChanged)({
      scope: 'project',
      projectId,
      materialId: input.materialId,
      reason: 'reindexed',
    });
  }

  return {
    ok: true,
    ...(input.materialId ? { materialId: input.materialId } : {}),
    modeUsed: asr.modeUsed,
    providerLabel: asr.providerLabel,
    srtRelativePath: asr.srtRelativePath,
    cueCount: asr.cueCount,
    cues: asr.cues,
    plainText: asr.cues
      .map((c) => c.text.trim())
      .filter(Boolean)
      .join('\n'),
    truncated: asr.truncated,
    rangeTranscribed: asr.rangeTranscribed,
    limitations: asr.limitations,
  };
}

export function registerMaterialTranscribeIpc(deps: MaterialTranscribeIpcDeps = {}): () => void {
  return defineDomainAction<[TranscribeMediaIpcInput], TranscribeMediaIpcResult>({
    channel: 'materials:transcribe-media',
    schema: transcribeMediaIpcInputSchema,
    auth: 'project-bound',
    sandboxWrite: 'billing',
    pathScope: 'write',
    dualTrack: 'resolve',
    syncPrecheck: true,
    ...(deps.ipc ? { ipc: deps.ipc } : {}),
    handler: (ctx, input) => executeMaterialTranscribeIpc(ctx, input, deps),
  });
}
